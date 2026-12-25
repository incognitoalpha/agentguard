/**
 * Circle's TestNet faucet rate-limits per address. When it delivers USDC to
 * SELLER instead of OWNER, this moves the amount OWNER needs from SELLER so the
 * vault can be funded. Only moves USDC between our own TestNet accounts.
 */
import algosdk from 'algosdk';
import { assetBalance, getAlgod, loadEnv, mnemonicAccount, sendSigned, writeArtifact } from './lib/chain.js';
import { updateTxIds } from './lib/io.js';

const DEFAULT_TARGET = 500_000n; // 0.5 USDC

async function main(): Promise<void> {
  loadEnv();
  const algod = getAlgod();
  const owner = mnemonicAccount('OWNER_MNEMONIC');
  const seller = mnemonicAccount('SELLER_MNEMONIC');
  const assetId = BigInt(process.env.USDC_ASA_ID || '10458941');
  const target = BigInt(process.env.OWNER_USDC_TARGET || DEFAULT_TARGET.toString());

  const ownerUsdc = await assetBalance(algod, owner.addr, assetId);
  if (ownerUsdc >= target) {
    console.log(`Owner already has ${ownerUsdc} atomic USDC (target ${target})`);
    return;
  }

  const needed = target - ownerUsdc;
  const sellerUsdc = await assetBalance(algod, seller.addr, assetId);
  if (sellerUsdc < needed) {
    throw new Error(
      `SELLER has only ${sellerUsdc} atomic USDC, needs ${needed} to top OWNER up to ${target}. Wait for the Circle faucet or fund OWNER directly.`,
    );
  }

  const params = await algod.getTransactionParams().do();
  const txn = algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
    sender: seller.addr,
    receiver: owner.addr,
    assetIndex: assetId,
    amount: needed,
    note: new TextEncoder().encode('agentguard-seller-to-owner-usdc'),
    suggestedParams: params,
  });
  const signed = algosdk.signTransaction(txn, seller.sk);
  const confirmed = await sendSigned(algod, signed.blob, signed.txID);
  console.log(
    `Sent ${needed} atomic USDC from SELLER to OWNER: tx ${signed.txID} (round ${String(confirmed.confirmedRound ?? '?')})`,
  );
  writeArtifact('seed-owner-usdc.json', {
    txId: signed.txID,
    amount: needed.toString(),
    from: seller.addr,
    to: owner.addr,
    confirmedRound: String(confirmed.confirmedRound ?? ''),
  });
  updateTxIds({ SELLER_TO_OWNER_USDC: signed.txID });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

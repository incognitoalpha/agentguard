/**
 * Tops up the PolicyApp account's ALGO balance so the owner can add more
 * allow-list recipients. Each `allow:<address>` box locks 18,100 microALGO
 * (2,500 + 400 * 39 bytes) in the app account's minimum balance; the initial
 * 0.13 ALGO funding only left room for the single SELLER box, so a second
 * add_recipient failed with "balance ... below min". Fresh deployments now
 * fund 0.25 ALGO (room for 8 boxes); this helper refills an existing app.
 *
 * Usage: pnpm app:fund [microAlgo]   (default 50000 = 0.05 ALGO)
 */
import algosdk from 'algosdk';
import { algoBalance, getAlgod, loadEnv, mnemonicAccount, sendSigned } from './lib/chain.js';

const APP_BASE_MIN = 100_000n;
const ALLOW_BOX_MBR = 18_100n; // 2,500 + 400 * (6-byte "allow:" prefix + 32-byte address + 1-byte bool)

async function main(): Promise<void> {
  loadEnv();
  const algod = getAlgod();
  const owner = mnemonicAccount('OWNER_MNEMONIC');
  const appId = BigInt(process.env.APP_ID ?? '0');
  if (appId === 0n) throw new Error('APP_ID missing from .env; deploy first (pnpm run setup)');
  const appAddr = algosdk.getApplicationAddress(appId).toString();
  const amountText = (process.argv[2] ?? '50000').trim();
  if (!/^\d+$/.test(amountText) || BigInt(amountText) <= 0n) {
    throw new Error(`Amount must be a positive whole number of microALGO (got "${amountText}")`);
  }
  const amount = BigInt(amountText);

  const before = (await algod.accountInformation(appAddr).do()) as unknown as {
    amount?: bigint | number;
    minBalance?: bigint | number;
  };
  const params = await algod.getTransactionParams().do();
  const txn = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
    sender: owner.addr,
    receiver: appAddr,
    amount,
    note: new TextEncoder().encode('agentguard-fund-app-boxes'),
    suggestedParams: params,
  });
  const signed = algosdk.signTransaction(txn, owner.sk);
  await sendSigned(algod, signed.blob, signed.txID);

  const afterInfo = (await algod.accountInformation(appAddr).do()) as unknown as {
    minBalance?: bigint | number;
  };
  const balanceAfter = await algoBalance(algod, appAddr);
  const minAfter = BigInt(afterInfo.minBalance ?? 0);
  const capacity =
    balanceAfter > APP_BASE_MIN ? Number((balanceAfter - APP_BASE_MIN) / ALLOW_BOX_MBR) : 0;
  console.log(
    `[app:fund] PolicyApp #${appId} account ${appAddr}: sent ${amount} microALGO from OWNER (tx ${signed.txID})`,
  );
  console.log(
    `[app:fund] balance ${String(before.amount ?? '?')} -> ${balanceAfter} microALGO; minBalance now ${minAfter}; ` +
      `headroom ${balanceAfter - minAfter}; room for about ${capacity} allow-list box(es) total`,
  );
}

main().catch((error) => {
  console.error('[app:fund] FAILED', error);
  process.exit(1);
});

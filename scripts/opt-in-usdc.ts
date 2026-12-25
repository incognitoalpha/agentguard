/**
 * Opts OWNER, SELLER and ATTACKER into TestNet USDC (ASA 10458941 on TestNet).
 * Each opt-in is a 0-amount asset transfer from the account to itself, paid in ALGO.
 */
import algosdk from 'algosdk';
import {
  algoBalance,
  getAlgod,
  loadEnv,
  mnemonicAccount,
  sendSigned,
  writeArtifact,
} from './lib/chain.js';

async function main(): Promise<void> {
  loadEnv();
  const algod = getAlgod();
  const assetId = BigInt(process.env.USDC_ASA_ID || '10458941');
  const txids: Record<string, unknown> = {};

  for (const role of ['OWNER', 'SELLER', 'ATTACKER']) {
    const account = mnemonicAccount(`${role}_MNEMONIC`);
    const optIn = await algod
      .accountAssetInformation(account.addr, assetId)
      .do()
      .then(() => true)
      .catch(() => false);
    const algo = await algoBalance(algod, account.addr);

    if (optIn) {
      console.log(`${role} already opted into ASA ${assetId} (${account.addr}); ALGO=${algo}`);
      continue;
    }
    if (algo < 200_000n) {
      throw new Error(`${role} ${account.addr} has only ${algo} microALGO; fund it with TestNet ALGO first`);
    }

    const params = await algod.getTransactionParams().do();
    const txn = algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
      sender: account.addr,
      receiver: account.addr,
      assetIndex: assetId,
      amount: 0n,
      note: new TextEncoder().encode(`agentguard-opt-in-${role.toLowerCase()}`),
      suggestedParams: params,
    });
    const signed = algosdk.signTransaction(txn, account.sk);
    const confirmed = await sendSigned(algod, signed.blob, signed.txID);
    txids[`${role}_OPT_IN`] = signed.txID;
    console.log(
      `${role} opted into ASA ${assetId}: tx ${signed.txID} (round ${String(confirmed.confirmedRound ?? '?')})`,
    );
  }

  if (Object.keys(txids).length > 0) {
    writeArtifact('opt-in-txids.json', txids);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

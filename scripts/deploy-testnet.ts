/**
 * Deploys the Gate 0 PolicyApp stub to Algorand TestNet, then compiles the vault
 * LogicSig with the real APP_ID and USDC_ASA_ID and derives VAULT_ADDRESS.
 * Writes APP_ID / VAULT_ADDRESS to the gitignored .env and artifacts/.
 */
import algosdk from 'algosdk';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  CONTRACT_ARTIFACTS_DIR,
  addressArg,
  algoBalance,
  compilePolicyAppIfMissing,
  compileVaultLsig,
  decodeSelector,
  getAlgod,
  loadEnv,
  mnemonicAccount,
  sendSigned,
  writeArtifact,
} from './lib/chain.js';
import { updateEnvFile, updateTxIds } from './lib/io.js';

async function appExists(algod: algosdk.Algodv2, appId: bigint): Promise<boolean> {
  try {
    await algod.getApplicationByID(appId).do();
    return true;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  loadEnv();
  const algod = getAlgod();
  const owner = mnemonicAccount('OWNER_MNEMONIC');
  const agent = mnemonicAccount('AGENT_MNEMONIC');
  const assetId = BigInt(process.env.USDC_ASA_ID || '10458941');

  if (process.env.AGENT_ADDRESS && process.env.AGENT_ADDRESS !== agent.addr) {
    throw new Error('.env AGENT_ADDRESS does not match AGENT_MNEMONIC');
  }
  if (process.env.OWNER_ADDRESS && process.env.OWNER_ADDRESS !== owner.addr) {
    throw new Error('.env OWNER_ADDRESS does not match OWNER_MNEMONIC');
  }

  const algo = await algoBalance(algod, owner.addr);
  console.log(`Owner ${owner.addr} ALGO balance: ${algo}`);
  if (algo < 1_000_000n) throw new Error('Owner needs TestNet ALGO before deployment');

  let appId: bigint;
  let appCreateTxId: string | undefined;
  if (process.env.APP_ID && (await appExists(algod, BigInt(process.env.APP_ID)))) {
    appId = BigInt(process.env.APP_ID);
    console.log(`PolicyApp already deployed at APP_ID=${appId}; reusing it`);
  } else {
    compilePolicyAppIfMissing();
    const approvalProgram = new Uint8Array(readFileSync(resolve(CONTRACT_ARTIFACTS_DIR, 'PolicyApp.approval.bin')));
    const clearProgram = new Uint8Array(readFileSync(resolve(CONTRACT_ARTIFACTS_DIR, 'PolicyApp.clear.bin')));
    const params = await algod.getTransactionParams().do();
    const txn = algosdk.makeApplicationCreateTxnFromObject({
      sender: owner.addr,
      onComplete: algosdk.OnApplicationComplete.NoOpOC,
      approvalProgram,
      clearProgram,
      numGlobalInts: 2,
      numGlobalByteSlices: 3,
      numLocalInts: 0,
      numLocalByteSlices: 0,
      appArgs: [
        decodeSelector('create(address,address,uint64)void'),
        addressArg(owner.addr),
        addressArg(agent.addr),
        algosdk.encodeUint64(assetId),
      ],
      note: new TextEncoder().encode('agentguard-policy-app-v0'),
      suggestedParams: params,
    });
    const signed = algosdk.signTransaction(txn, owner.sk);
    const confirmed = await sendSigned(algod, signed.blob, signed.txID);
    appId = BigInt((confirmed as { applicationIndex?: bigint | number }).applicationIndex ?? 0);
    if (appId === 0n) throw new Error('App creation confirmed but no applicationIndex returned');
    appCreateTxId = signed.txID;
    console.log(`PolicyApp deployed: APP_ID=${appId}, tx ${signed.txID}`);
  }

  const vaultLsig = compileVaultLsig(appId, assetId);
  const vaultAddress = vaultLsig.address().toString();
  console.log(`Vault LogicSig compiled for APP_ID=${appId}, USDC_ASA_ID=${assetId}: ${vaultAddress}`);

  updateEnvFile({ APP_ID: appId.toString(), VAULT_ADDRESS: vaultAddress });

  const record: Record<string, unknown> = {
    network: 'testnet',
    appId: appId.toString(),
    vaultAddress,
    usdcAsaId: assetId.toString(),
    owner: owner.addr,
    agent: agent.addr,
  };
  if (appCreateTxId) record.appCreateTxId = appCreateTxId;
  writeArtifact('deploy-testnet.json', record);
  if (appCreateTxId) updateTxIds({ APP_CREATE: appCreateTxId });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

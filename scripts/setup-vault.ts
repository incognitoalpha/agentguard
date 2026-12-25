/**
 * Funds the TestNet vault with ALGO, opts it into USDC through a fee-pooled group
 * (the vault pays fee 0), calls PolicyApp.set_vault(vault), and transfers a small
 * USDC balance from the owner into the vault.
 */
import algosdk from 'algosdk';
import { loadVaultLsig } from '../packages/guard/src/vault.js';
import {
  addressArg,
  addressToString,
  algoBalance,
  assetBalance,
  decodeSelector,
  getAlgod,
  isOptedIn,
  loadEnv,
  mnemonicAccount,
  readAppGlobalState,
  sendSigned,
  writeArtifact,
} from './lib/chain.js';
import { updateTxIds } from './lib/io.js';

const ZERO_ADDRESS = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5HFKQ';

async function main(): Promise<void> {
  loadEnv();
  const algod = getAlgod();
  const owner = mnemonicAccount('OWNER_MNEMONIC');
  const appId = BigInt(process.env.APP_ID || '0');
  const assetId = BigInt(process.env.USDC_ASA_ID || '10458941');
  if (appId === 0n) throw new Error('APP_ID missing; run deploy-testnet first');

  const vaultLsig = loadVaultLsig();
  const vaultAddress = vaultLsig.address().toString();
  if (process.env.VAULT_ADDRESS && process.env.VAULT_ADDRESS !== vaultAddress) {
    throw new Error(
      `.env VAULT_ADDRESS (${process.env.VAULT_ADDRESS}) does not match compiled vault bytecode (${vaultAddress}); rerun deploy-testnet`,
    );
  }

  const state = await readAppGlobalState(algod, appId);
  const stateOwner = state.owner?.bytes ? addressToString(state.owner.bytes) : undefined;
  if (stateOwner !== owner.addr) throw new Error(`APP_ID ${appId} owner mismatch: ${stateOwner}`);
  if (state.asset_id?.uint !== assetId) {
    throw new Error(`APP_ID ${appId} asset_id mismatch: ${state.asset_id?.uint}`);
  }

  const txids: Record<string, string> = {};

  // 1. Fund vault with ALGO for its min-balance and ASA opt-in.
  const vaultAlgoBefore = await algoBalance(algod, vaultAddress);
  const targetAlgo = 500_000n;
  if (vaultAlgoBefore < targetAlgo) {
    const amount = targetAlgo - vaultAlgoBefore;
    const params = await algod.getTransactionParams().do();
    const txn = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
      sender: owner.addr,
      receiver: vaultAddress,
      amount,
      note: new TextEncoder().encode('agentguard-fund-vault-algo'),
      suggestedParams: params,
    });
    const signed = algosdk.signTransaction(txn, owner.sk);
    await sendSigned(algod, signed.blob, signed.txID);
    txids.VAULT_ALGO_FUND = signed.txID;
    console.log(`Funded vault with ${amount} microALGO: ${signed.txID}`);
  } else {
    console.log(`Vault already has ${vaultAlgoBefore} microALGO`);
  }

  // 2. Opt vault into USDC with a fee-pooled group: owner pays 2000, vault fee 0.
  if (!(await isOptedIn(algod, vaultAddress, assetId))) {
    const params = await algod.getTransactionParams().do();
    const feeTxn = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
      sender: owner.addr,
      receiver: owner.addr,
      amount: 0n,
      note: new TextEncoder().encode('agentguard-vault-opt-in-fee'),
      suggestedParams: { ...params, fee: 2000n, flatFee: true },
    });
    const optInTxn = algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
      sender: vaultAddress,
      receiver: vaultAddress,
      assetIndex: assetId,
      amount: 0n,
      note: new TextEncoder().encode('agentguard-vault-opt-in'),
      suggestedParams: { ...params, fee: 0n, flatFee: true },
    });
    algosdk.assignGroupID([feeTxn, optInTxn]);
    const signedFee = algosdk.signTransaction(feeTxn, owner.sk);
    const signedOptIn = algosdk.signLogicSigTransactionObject(optInTxn, vaultLsig);
    await sendSigned(algod, [signedFee.blob, signedOptIn.blob], signedOptIn.txID);
    txids.VAULT_OPT_IN = signedOptIn.txID;
    console.log(`Vault opted into ASA ${assetId}: ${signedOptIn.txID}`);
  } else {
    console.log(`Vault already opted into ASA ${assetId}`);
  }

  // 3. Register the vault in PolicyApp once: set_vault(vault).
  const currentVault = state.vault?.bytes ? addressToString(state.vault.bytes) : '';
  if (currentVault === vaultAddress) {
    console.log('PolicyApp already has vault set');
  } else if (!currentVault || currentVault === ZERO_ADDRESS) {
    const params = await algod.getTransactionParams().do();
    const txn = algosdk.makeApplicationNoOpTxnFromObject({
      sender: owner.addr,
      appIndex: appId,
      appArgs: [decodeSelector('set_vault(address)void'), addressArg(vaultAddress)],
      note: new TextEncoder().encode('agentguard-set-vault'),
      suggestedParams: params,
    });
    const signed = algosdk.signTransaction(txn, owner.sk);
    await sendSigned(algod, signed.blob, signed.txID);
    txids.SET_VAULT = signed.txID;
    console.log(`PolicyApp.set_vault(${vaultAddress}): ${signed.txID}`);
  } else {
    throw new Error(`PolicyApp vault is already set to ${currentVault}`);
  }

  // 4. Fund the vault with USDC from the owner's wallet.
  const targetUsdc = BigInt(process.env.VAULT_USDC_FUNDING || '100000'); // 0.1 USDC (6 decimals)
  const vaultUsdc = await assetBalance(algod, vaultAddress, assetId);
  if (vaultUsdc < targetUsdc) {
    const amount = targetUsdc - vaultUsdc;
    const ownerUsdc = await assetBalance(algod, owner.addr, assetId);
    if (ownerUsdc < amount) {
      throw new Error(
        `Owner has only ${ownerUsdc} atomic USDC (${ownerUsdc / 1_000_000n} USDC); needs ${amount}. Get USDC from https://faucet.circle.com/`,
      );
    }
    const params = await algod.getTransactionParams().do();
    const txn = algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
      sender: owner.addr,
      receiver: vaultAddress,
      assetIndex: assetId,
      amount,
      note: new TextEncoder().encode('agentguard-fund-vault-usdc'),
      suggestedParams: params,
    });
    const signed = algosdk.signTransaction(txn, owner.sk);
    await sendSigned(algod, signed.blob, signed.txID);
    txids.VAULT_USDC_FUND = signed.txID;
    console.log(`Funded vault with ${amount} atomic USDC: ${signed.txID}`);
  } else {
    console.log(`Vault already holds ${vaultUsdc} atomic USDC`);
  }

  const finalState = await readAppGlobalState(algod, appId);
  const summary = {
    appId: appId.toString(),
    vaultAddress,
    vaultAlgo: (await algoBalance(algod, vaultAddress)).toString(),
    vaultUsdc: (await assetBalance(algod, vaultAddress, assetId)).toString(),
    ownerUsdc: (await assetBalance(algod, owner.addr, assetId)).toString(),
    appVault: finalState.vault?.bytes ? addressToString(finalState.vault.bytes) : undefined,
    spent: finalState.spent?.uint?.toString() ?? '0',
    txids,
  };
  writeArtifact('setup-vault.json', summary);
  updateTxIds(txids);
  console.log('Vault setup complete:', JSON.stringify(summary));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

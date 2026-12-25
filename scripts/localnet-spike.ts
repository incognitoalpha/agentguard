/**
 * LocalNet validation of the AgentGuard contracts + 3-txn payment group.
 *
 * This does NOT replace Gate 0 (which must run on TestNet through the hosted
 * GoPlausible facilitator). It de-risks the on-chain pieces on a disposable
 * LocalNet: deploys PolicyApp, compiles vault_lsig against the local app/ASA,
 * opts the vault into a test USDC ASA, funds the vault, and settles a real
 * three-transaction group (fee payer + authorize() + vault axfer).
 *
 * Usage:
 *   $env:LOCALNET_MASTER_MNEMONIC = "<localnet funded account mnemonic>"
 *   pnpm localnet:spike
 */
import algosdk from 'algosdk';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { x402Client } from '@x402/core/client';
import type { PaymentRequirements } from '@x402/core/types';
import { ALGORAND_TESTNET_CAIP2 } from '@x402/avm';
import { findRepoRoot } from '../packages/guard/src/env.js';
import { AUTHORIZE_SELECTOR, buildGuardedPaymentGroup } from '../packages/guard/src/group.js';
import { GuardedAvmScheme } from '../packages/guard/src/scheme.js';
import { compilePolicyAppIfMissing } from './lib/chain.js';

const LOCALNET_ALGOD = process.env.LOCALNET_ALGOD_SERVER || 'http://localhost:4001';
const LOCALNET_TOKEN = process.env.LOCALNET_ALGOD_TOKEN || 'a'.repeat(64);
const REPO_ROOT = findRepoRoot();
const ARTIFACTS = resolve(REPO_ROOT, 'contracts', 'artifacts');

const algod = new algosdk.Algodv2(LOCALNET_TOKEN, LOCALNET_ALGOD, 4001);

function log(step: string, detail?: unknown): void {
  console.log(`[localnet] ${step}${detail === undefined ? '' : `: ${JSON.stringify(detail)}`}`);
}

function mustEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function decodeSelector(signature: string): Uint8Array {
  return algosdk.ABIMethod.fromSignature(signature).getSelector();
}

function addressArg(addr: string): Uint8Array {
  return algosdk.decodeAddress(addr).publicKey;
}

async function confirm(algodClient: algosdk.Algodv2, txId: string): Promise<Record<string, unknown>> {
  return (await algosdk.waitForConfirmation(algodClient, txId, 8)) as unknown as Record<string, unknown>;
}

async function sendSigned(signed: Uint8Array | Uint8Array[], waitForTxId: string): Promise<Record<string, unknown>> {
  await algod.sendRawTransaction(signed).do();
  return confirm(algod, waitForTxId);
}

async function assetBalance(addr: string, assetId: bigint): Promise<bigint> {
  const info = await algod.accountAssetInformation(addr, assetId).do();
  const holding = (info as unknown as { assetHolding?: { amount?: bigint | number } }).assetHolding;
  if (!holding?.amount) return 0n;
  return BigInt(holding.amount);
}

function compileVault(appId: bigint, usdcAsaId: bigint): Uint8Array {
  // NOTE: algokit resolves --out-dir relative to the contract's directory.
  const bytecodePath = resolve(ARTIFACTS, 'local', 'vault_lsig.bin');
  mkdirSync(resolve(ARTIFACTS, 'local'), { recursive: true });
  const envPath = [
    process.env.Path || process.env.PATH || '',
    'C:\\Users\\sarth\\AppData\\Roaming\\Python\\Python312\\Scripts',
    'C:\\Users\\sarth\\.local\\bin',
  ].join(';');
  execFileSync(
    'algokit',
    [
      'compile',
      'py',
      'contracts/vault_lsig.py',
      '--out-dir',
      'artifacts/local',
      '-T',
      `APP_ID=${appId}`,
      '-T',
      `USDC_ASA_ID=${usdcAsaId}`,
      '--output-bytecode',
    ],
    { cwd: REPO_ROOT, env: { ...process.env, Path: envPath, PATH: envPath }, stdio: 'pipe' },
  );
  if (!existsSync(bytecodePath)) throw new Error(`vault bytecode missing at ${bytecodePath}`);
  return new Uint8Array(readFileSync(bytecodePath));
}

async function main(): Promise<void> {
  const master = algosdk.mnemonicToSecretKey(mustEnv('LOCALNET_MASTER_MNEMONIC'));
  const status = await algod.status().do();
  log('connected', { server: LOCALNET_ALGOD, lastRound: String(status.lastRound) });

  // Fresh role accounts on every run; LocalNet master funds them.
  const owner = algosdk.generateAccount();
  const agent = algosdk.generateAccount();
  const seller = algosdk.generateAccount();
  const attacker = algosdk.generateAccount();
  const sponsor = algosdk.generateAccount(); // stands in for the x402 facilitator fee payer
  log('accounts', {
    owner: owner.addr.toString(),
    agent: agent.addr.toString(),
    seller: seller.addr.toString(),
    attacker: attacker.addr.toString(),
    sponsor: sponsor.addr.toString(),
  });

  const params = await algod.getTransactionParams().do();

  // 1. Fund all role accounts from the LocalNet master account.
  const fundAmount = 5_000_000n;
  const recipients = [owner, agent, seller, attacker, sponsor];
  const fundTxns = recipients.map((r) =>
    algosdk.makePaymentTxnWithSuggestedParamsFromObject({
      sender: master.addr.toString(),
      receiver: r.addr.toString(),
      amount: fundAmount,
      suggestedParams: params,
    }),
  );
  algosdk.assignGroupID(fundTxns);
  const signedFundTxns = fundTxns.map((t) => algosdk.signTransaction(t, master.sk).blob);
  await algod.sendRawTransaction(signedFundTxns).do();
  await confirm(algod, fundTxns[0].txID());
  log('funded role accounts', { amountEach: fundAmount.toString() });

  // 2. Create a local 6-decimal test USDC ASA.
  const asaParams = await algod.getTransactionParams().do();
  const createAsaTxn = algosdk.makeAssetCreateTxnWithSuggestedParamsFromObject({
    sender: owner.addr.toString(),
    total: 1_000_000_000_000n,
    decimals: 6,
    defaultFrozen: false,
    manager: owner.addr.toString(),
    reserve: owner.addr.toString(),
    freeze: owner.addr.toString(),
    clawback: owner.addr.toString(),
    unitName: 'USDC',
    assetName: 'Test USDC (LocalNet)',
    suggestedParams: asaParams,
  });
  const signedAsa = algosdk.signTransaction(createAsaTxn, owner.sk);
  const asaInfo = await sendSigned(signedAsa.blob, signedAsa.txID);
  const asaId = BigInt(asaInfo.assetIndex as bigint | number);
  log('created test ASA', { asaId: asaId.toString() });

  // 3. Deploy PolicyApp with create(owner, agent, asset_id).
  compilePolicyAppIfMissing();
  const approvalProgram = new Uint8Array(readFileSync(resolve(ARTIFACTS, 'PolicyApp.approval.bin')));
  const clearProgram = new Uint8Array(readFileSync(resolve(ARTIFACTS, 'PolicyApp.clear.bin')));
  const appParams = await algod.getTransactionParams().do();
  const createAppTxn = algosdk.makeApplicationCreateTxnFromObject({
    sender: owner.addr.toString(),
    onComplete: algosdk.OnApplicationComplete.NoOpOC,
    approvalProgram,
    clearProgram,
    numGlobalInts: 2,
    numGlobalByteSlices: 3,
    numLocalInts: 0,
    numLocalByteSlices: 0,
    appArgs: [
      decodeSelector('create(address,address,uint64)void'),
      addressArg(owner.addr.toString()),
      addressArg(agent.addr.toString()),
      algosdk.encodeUint64(asaId),
    ],
    suggestedParams: appParams,
  });
  const signedCreateApp = algosdk.signTransaction(createAppTxn, owner.sk);
  const appInfo = await sendSigned(signedCreateApp.blob, signedCreateApp.txID);
  const appId = BigInt(appInfo.applicationIndex as bigint | number);
  log('deployed PolicyApp', { appId: appId.toString() });

  // 4. Compile the vault LogicSig against this app + ASA, and derive its address.
  const vaultProgram = compileVault(appId, asaId);
  const vaultLsig = new algosdk.LogicSigAccount(vaultProgram);
  const vaultAddr = vaultLsig.address().toString();
  log('compiled vault LogicSig', { vault: vaultAddr, programBytes: vaultProgram.length });

  // 5. Fund the vault with ALGO (min-balance + opt-in).
  const vaultFundParams = await algod.getTransactionParams().do();
  const vaultFundTxn = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
    sender: owner.addr.toString(),
    receiver: vaultAddr,
    amount: 1_000_000n,
    suggestedParams: vaultFundParams,
  });
  const signedVaultFund = algosdk.signTransaction(vaultFundTxn, owner.sk);
  await sendSigned(signedVaultFund.blob, signedVaultFund.txID);
  log('funded vault with ALGO', { amount: '1000000' });

  // 6. Vault opts into the ASA using a fee-pooled group: owner pays 2000, vault fee 0.
  const optParams = await algod.getTransactionParams().do();
  const optFeeTxn = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
    sender: owner.addr.toString(),
    receiver: owner.addr.toString(),
    amount: 0n,
    suggestedParams: { ...optParams, fee: 2000n, flatFee: true },
  });
  const optXferTxn = algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
    sender: vaultAddr,
    receiver: vaultAddr,
    assetIndex: asaId,
    amount: 0n,
    suggestedParams: { ...optParams, fee: 0n, flatFee: true },
  });
  algosdk.assignGroupID([optFeeTxn, optXferTxn]);
  const signedOptFee = algosdk.signTransaction(optFeeTxn, owner.sk);
  const signedOptXfer = algosdk.signLogicSigTransactionObject(optXferTxn, vaultLsig);
  await sendSigned([signedOptFee.blob, signedOptXfer.blob], signedOptXfer.txID);
  log('vault opted into ASA', { vaultAssetBalance: (await assetBalance(vaultAddr, asaId)).toString() });

  // 7. Seller opts in, owner funds the vault with 1 USDC.
  const sellerOptParams = await algod.getTransactionParams().do();
  const sellerOptTxn = algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
    sender: seller.addr.toString(),
    receiver: seller.addr.toString(),
    assetIndex: asaId,
    amount: 0n,
    suggestedParams: sellerOptParams,
  });
  const signedSellerOpt = algosdk.signTransaction(sellerOptTxn, seller.sk);
  await sendSigned(signedSellerOpt.blob, signedSellerOpt.txID);

  const vaultAssetFundParams = await algod.getTransactionParams().do();
  const vaultAssetFundTxn = algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
    sender: owner.addr.toString(),
    receiver: vaultAddr,
    assetIndex: asaId,
    amount: 1_000_000n,
    suggestedParams: vaultAssetFundParams,
  });
  const signedVaultAssetFund = algosdk.signTransaction(vaultAssetFundTxn, owner.sk);
  await sendSigned(signedVaultAssetFund.blob, signedVaultAssetFund.txID);
  log('vault funded with test USDC', { vaultAssetBalance: (await assetBalance(vaultAddr, asaId)).toString() });

  // 8. Register the vault address in PolicyApp: set_vault(address).
  const setVaultParams = await algod.getTransactionParams().do();
  const setVaultTxn = algosdk.makeApplicationNoOpTxnFromObject({
    sender: owner.addr.toString(),
    appIndex: appId,
    appArgs: [decodeSelector('set_vault(address)void'), addressArg(vaultAddr)],
    suggestedParams: { ...setVaultParams, fee: 2000n, flatFee: true },
  });
  const signedSetVault = algosdk.signTransaction(setVaultTxn, owner.sk);
  await sendSigned(signedSetVault.blob, signedSetVault.txID);
  log('registered vault in PolicyApp');

  // 9. Happy path: real 3-txn AgentGuard payment group, sponsor signs fee-payer txn
  // (on TestNet the GoPlausible facilitator performs this step).
  const paymentAmount = 5_000n; // 0.005 USDC
  const sellerBefore = await assetBalance(seller.addr.toString(), asaId);
  const vaultBefore = await assetBalance(vaultAddr, asaId);
  const group = await buildGuardedPaymentGroup({
    algod,
    agentMnemonic: algosdk.secretKeyToMnemonic(agent.sk),
    appId,
    vaultLsig,
    paymentRequirements: {
      amount: String(paymentAmount),
      asset: String(asaId),
      payTo: seller.addr.toString(),
      extra: { feePayer: sponsor.addr.toString() },
    },
  });
  if (group.totalFee !== 3000n) throw new Error(`unexpected total fee ${group.totalFee}`);
  const signedFeePayer = algosdk.signTransaction(group.feeTxn, sponsor.sk);
  const settled = await sendSigned(
    [signedFeePayer.blob, group.signedAppCall.blob, group.signedPayment.blob],
    group.signedPayment.txID,
  );
  const sellerAfter = await assetBalance(seller.addr.toString(), asaId);
  const vaultAfter = await assetBalance(vaultAddr, asaId);
  if (sellerAfter - sellerBefore !== paymentAmount) {
    throw new Error(`seller delta mismatch: ${sellerAfter - sellerBefore} != ${paymentAmount}`);
  }
  if (vaultBefore - vaultAfter !== paymentAmount) {
    throw new Error(`vault delta mismatch: ${vaultBefore - vaultAfter} != ${paymentAmount}`);
  }
  const appState = await algod.getApplicationByID(appId).do();
  const globalState = (appState as unknown as { params?: { globalState?: Array<{ key: string; value: { uint?: bigint | number } }> } }).params?.globalState ?? [];
  const spentEntry = globalState.find((entry) => Buffer.from(entry.key, 'base64').toString() === 'spent');
  const spent = BigInt(spentEntry?.value?.uint ?? 0);
  if (spent !== paymentAmount) throw new Error(`spent mismatch: ${spent} != ${paymentAmount}`);
  log('3-txn payment group confirmed', {
    confirmedRound: String(settled.confirmedRound ?? ''),
    paymentTxId: group.signedPayment.txID,
    appCallTxId: group.signedAppCall.txID,
    feePayerTxId: signedFeePayer.txID,
    sellerDelta: String(sellerAfter - sellerBefore),
    vaultDelta: String(vaultAfter - vaultBefore),
    appSpent: spent.toString(),
  });

  // 10. Negative: attacker cannot call authorize() to move vault funds.
  const negParams = await algod.getTransactionParams().do();
  const negFeeTxn = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
    sender: sponsor.addr.toString(),
    receiver: sponsor.addr.toString(),
    amount: 0n,
    suggestedParams: { ...negParams, fee: 3000n, flatFee: true },
  });
  const negAppCall = algosdk.makeApplicationNoOpTxnFromObject({
    sender: attacker.addr.toString(),
    appIndex: appId,
    appArgs: [decodeSelector('authorize()void')],
    suggestedParams: { ...negParams, fee: 0n, flatFee: true },
  });
  const negPayment = algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
    sender: vaultAddr,
    receiver: seller.addr.toString(),
    assetIndex: asaId,
    amount: 5_000n,
    suggestedParams: { ...negParams, fee: 0n, flatFee: true },
  });
  algosdk.assignGroupID([negFeeTxn, negAppCall, negPayment]);
  const negSigned = [
    algosdk.signTransaction(negFeeTxn, sponsor.sk).blob,
    algosdk.signTransaction(negAppCall, attacker.sk).blob,
    algosdk.signLogicSigTransactionObject(negPayment, vaultLsig).blob,
  ];
  let attackerRejected = false;
  let attackerError = '';
  try {
    await algod.sendRawTransaction(negSigned).do();
  } catch (error) {
    attackerRejected = true;
    attackerError = error instanceof Error ? error.message : String(error);
  }
  if (!attackerRejected) throw new Error('attacker authorize() call unexpectedly succeeded');
  log('attacker authorize() rejected as expected', { error: attackerError.slice(0, 200) });

  // 11. Negative: vault LogicSig refuses to pay unless preceded by an allowed app call.
  const neg2Params = await algod.getTransactionParams().do();
  const neg2FeeTxn = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
    sender: sponsor.addr.toString(),
    receiver: sponsor.addr.toString(),
    amount: 0n,
    suggestedParams: { ...neg2Params, fee: 2000n, flatFee: true },
  });
  const neg2Xfer = algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
    sender: vaultAddr,
    receiver: seller.addr.toString(),
    assetIndex: asaId,
    amount: 5_000n,
    suggestedParams: { ...neg2Params, fee: 0n, flatFee: true },
  });
  const neg2Filler = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
    sender: owner.addr.toString(),
    receiver: owner.addr.toString(),
    amount: 0n,
    suggestedParams: { ...neg2Params, fee: 0n, flatFee: true },
  });
  algosdk.assignGroupID([neg2FeeTxn, neg2Filler, neg2Xfer]);
  const neg2Signed = [
    algosdk.signTransaction(neg2FeeTxn, sponsor.sk).blob,
    algosdk.signTransaction(neg2Filler, owner.sk).blob,
    algosdk.signLogicSigTransactionObject(neg2Xfer, vaultLsig).blob,
  ];
  let unauthorizedRejected = false;
  let unauthorizedError = '';
  try {
    await algod.sendRawTransaction(neg2Signed).do();
  } catch (error) {
    unauthorizedRejected = true;
    unauthorizedError = error instanceof Error ? error.message : String(error);
  }
  if (!unauthorizedRejected) throw new Error('vault payment without authorize() unexpectedly succeeded');
  log('vault payment without authorize() rejected as expected', { error: unauthorizedError.slice(0, 200) });

  // 12. x402 client integration: GuardedAvmScheme through x402Client must produce
  // a v2 payload with the expected 3 transactions and paymentIndex 2. (The group
  // is built against LocalNet params here; only the payload structure is checked.)
  const requirements: PaymentRequirements = {
    scheme: 'exact',
    network: ALGORAND_TESTNET_CAIP2,
    asset: String(asaId),
    amount: '5000',
    payTo: seller.addr.toString(),
    maxTimeoutSeconds: 300,
    extra: { feePayer: sponsor.addr.toString() },
  };
  // The local test ASA is not in @x402/avm's default asset table, so spend
  // controls are disabled for this structure check only.
  const x402 = new x402Client().setSpendControls(false).register(
    ALGORAND_TESTNET_CAIP2,
    new GuardedAvmScheme({
      algod,
      agentMnemonic: algosdk.secretKeyToMnemonic(agent.sk),
      appId,
      vaultLsig,
    }),
  );
  const paymentPayload = await x402.createPaymentPayload({
    x402Version: 2,
    accepts: [requirements],
    resource: { url: 'http://127.0.0.1:4032/weather', description: 'Weather data access', mimeType: 'application/json' },
  });
  const inner = paymentPayload.payload as { paymentGroup: string[]; paymentIndex: number };
  if (paymentPayload.x402Version !== 2) throw new Error('x402 payload version mismatch');
  if (paymentPayload.accepted.network !== requirements.network) throw new Error('x402 accepted network mismatch');
  if (inner.paymentGroup.length !== 3 || inner.paymentIndex !== 2) {
    throw new Error(`x402 payload shape mismatch: ${inner.paymentGroup.length} txns, index ${inner.paymentIndex}`);
  }
  const x402Fee = algosdk.decodeUnsignedTransaction(Buffer.from(inner.paymentGroup[0], 'base64'));
  const x402App = algosdk.decodeSignedTransaction(Buffer.from(inner.paymentGroup[1], 'base64'));
  const x402Pay = algosdk.decodeSignedTransaction(Buffer.from(inner.paymentGroup[2], 'base64'));
  const sameBytes = (a: Uint8Array | undefined, b: Uint8Array | undefined) =>
    Boolean(a && b && Buffer.from(a).equals(Buffer.from(b)));
  if (x402Fee.type !== 'pay' || x402Fee.fee !== 3000n || x402Fee.payment?.amount !== 0n) {
    throw new Error(`x402 fee-payer txn wrong: type=${x402Fee.type} fee=${x402Fee.fee} amount=${x402Fee.payment?.amount}`);
  }
  if (
    x402Fee.sender.toString() !== sponsor.addr.toString() ||
    x402Fee.payment?.receiver.toString() !== sponsor.addr.toString()
  ) {
    throw new Error('x402 fee-payer txn sender/receiver wrong');
  }
  if (x402App.txn.type !== 'appl' || x402App.txn.fee !== 0n || x402App.txn.sender.toString() !== agent.addr.toString()) {
    throw new Error('x402 app call txn wrong');
  }
  if (!sameBytes(x402App.txn.applicationCall?.appArgs?.[0], AUTHORIZE_SELECTOR)) {
    throw new Error('x402 app call selector wrong');
  }
  if (x402Pay.txn.type !== 'axfer' || x402Pay.txn.fee !== 0n || x402Pay.txn.sender.toString() !== vaultAddr) {
    throw new Error('x402 payment txn wrong');
  }
  const payTransfer = x402Pay.txn.assetTransfer;
  if (
    !payTransfer ||
    payTransfer.assetIndex !== asaId ||
    payTransfer.amount !== 5000n ||
    payTransfer.receiver.toString() !== seller.addr.toString()
  ) {
    throw new Error('x402 payment asset transfer fields wrong');
  }
  if (!x402Pay.lsig) throw new Error('x402 payment txn is not signed by the vault LogicSig');
  if (
    !sameBytes(x402Fee.group, x402App.txn.group) ||
    !sameBytes(x402Fee.group, x402Pay.txn.group)
  ) {
    throw new Error('x402 payment group IDs differ');
  }
  log('x402 client payload validated', {
    x402Version: paymentPayload.x402Version,
    groupSize: inner.paymentGroup.length,
    paymentIndex: inner.paymentIndex,
    fee: String(x402Fee.fee),
    paymentTxId: x402Pay.txn.txID(),
  });

  const summary = {
    network: 'localnet',
    asaId: asaId.toString(),
    appId: appId.toString(),
    vault: vaultAddr,
    paymentTxId: group.signedPayment.txID,
    appCallTxId: group.signedAppCall.txID,
    feePayerTxId: signedFeePayer.txID,
    sellerDelta: String(sellerAfter - sellerBefore),
    appSpent: spent.toString(),
    attackerRejected,
    unauthorizedRejected,
  };
  const outPath = resolve(ARTIFACTS, 'local', 'localnet-spike-result.json');
  writeFileSync(outPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  log('LOCALNET SPIKE PASSED', summary);
}

main().catch((error) => {
  console.error('[localnet] FAILED', error);
  process.exit(1);
});

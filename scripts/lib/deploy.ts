/**
 * Shared Phase 2 deployment logic for `scripts/setup.ts` and `scripts/reset.ts`.
 *
 * Everything here runs against a real algod (TestNet by default): compile the
 * Algorand Python contracts, deploy PolicyApp, fund its box balance, compile
 * and fund the vault LogicSig, opt the vault into USDC with a fee-pooled group,
 * register the vault, allow-list SELLER and set the demo policy.
 */
import algosdk from 'algosdk';
import { readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { allowBoxName } from '../../packages/guard/src/group.js';
import {
  CONTRACT_ARTIFACTS_DIR,
  addressArg,
  addressToString,
  algoBalance,
  assetBalance,
  compilePolicyApp,
  compileVaultLsig,
  compileVaultLsigTo,
  decodeSelector,
  getAlgod,
  isOptedIn,
  loadEnv,
  mnemonicAccount,
  readAppGlobalState,
  sendSigned,
  writeArtifact,
  type GlobalStateEntry,
} from './chain.js';
import { updateEnvFile, updateTxIds } from './io.js';

export const DEFAULT_PER_TX_CAP = 20_000n; // 0.02 USDC
export const DEFAULT_DAILY_CAP = 50_000n; // 0.05 USDC
export const DEFAULT_EXPIRY_DAYS = 7n;
export const DEFAULT_APP_FUNDING = 250_000n; // 0.1 ALGO app base + box MBR for up to 8 allow-list entries (~0.0181 ALGO each) + buffer
export const DEFAULT_VAULT_ALGO = 350_000n; // 0.2 ALGO vault min balance + 0.15 ALGO withdrawable
export const DEFAULT_VAULT_USDC = 300_000n; // 0.3 USDC

const MIN_FEE = 1_000n;
/** Fees for one deployment (create + 2 funding + opt-in fee payer + 3 owner calls + USDC funding) + buffer. */
const FEE_BUFFER = 16_000n;
/**
 * Protocol minimum-balance cost of a created app, measured on LocalNet:
 * 164,500 + 28,500 * (global schema ints + byte slices). For the 7-uint /
 * 3-byte PolicyApp schema this is 449,500 microALGO, locked in the creator's
 * account for as long as the app exists.
 */
const APP_MIN_BASE = 164_500n;
const MIN_BALANCE_PER_SCHEMA_ENTRY = 28_500n;

type KeyAccount = { addr: string; sk: Uint8Array };
type AccountInfo = { amount: bigint; minBalance: bigint };

export type ReclaimResult = {
  previousAppId?: string;
  previousVault?: string;
  reclaimedUsdc?: string;
  reclaimedAlgo?: string;
  txids: Record<string, string>;
  notes: string[];
};

function enc(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function errorText(error: unknown): string {
  if (error && typeof error === 'object') {
    const e = error as { message?: string; response?: { body?: unknown } };
    const body = e.response?.body;
    let bodyText = '';
    if (body instanceof Uint8Array) bodyText = Buffer.from(body).toString('utf8');
    else if (typeof body === 'string') bodyText = body;
    return `${e.message ?? String(error)}${bodyText ? ` | ${bodyText}` : ''}`.slice(0, 800);
  }
  return String(error).slice(0, 800);
}

function loadRole(role: string): KeyAccount {
  const account = mnemonicAccount(`${role}_MNEMONIC`);
  const envAddr = process.env[`${role}_ADDRESS`];
  if (envAddr && envAddr !== account.addr) {
    throw new Error(`.env ${role}_ADDRESS does not match ${role}_MNEMONIC`);
  }
  return account;
}

async function getAccountInfo(algod: algosdk.Algodv2, addr: string): Promise<AccountInfo> {
  const info = (await algod.accountInformation(addr).do()) as unknown as {
    amount?: bigint | number;
    minBalance?: bigint | number;
  };
  return { amount: BigInt(info.amount ?? 0), minBalance: BigInt(info.minBalance ?? 0) };
}

async function latestLedgerTimestamp(algod: algosdk.Algodv2): Promise<bigint> {
  try {
    const status = await algod.status().do();
    const block = (await algod.block(status.lastRound).do()) as unknown as {
      block?: { header?: { timestamp?: bigint | number } };
    };
    const ts = block.block?.header?.timestamp;
    if (ts !== undefined) return BigInt(ts);
  } catch {
    // fall through to wall clock
  }
  return BigInt(Math.floor(Date.now() / 1000));
}

async function sendTxn(
  algod: algosdk.Algodv2,
  txn: algosdk.Transaction,
  sk: Uint8Array,
): Promise<{ txID: string; confirmed: Record<string, unknown> }> {
  const signed = algosdk.signTransaction(txn, sk);
  const confirmed = await sendSigned(algod, signed.blob, signed.txID);
  return { txID: signed.txID, confirmed };
}

async function payAlgo(
  algod: algosdk.Algodv2,
  from: KeyAccount,
  to: string,
  amount: bigint,
  note: string,
): Promise<string> {
  const params = await algod.getTransactionParams().do();
  const txn = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
    sender: from.addr,
    receiver: to,
    amount,
    note: enc(note),
    suggestedParams: params,
  });
  return (await sendTxn(algod, txn, from.sk)).txID;
}

async function transferAsset(
  algod: algosdk.Algodv2,
  from: KeyAccount,
  to: string,
  assetId: bigint,
  amount: bigint,
  note: string,
): Promise<string> {
  const params = await algod.getTransactionParams().do();
  const txn = algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
    sender: from.addr,
    receiver: to,
    assetIndex: assetId,
    amount,
    note: enc(note),
    suggestedParams: params,
  });
  return (await sendTxn(algod, txn, from.sk)).txID;
}

async function ownerAppCall(
  algod: algosdk.Algodv2,
  owner: KeyAccount,
  appId: bigint,
  signature: string,
  args: Uint8Array[],
  options: { boxes?: algosdk.BoxReference[]; note?: string } = {},
): Promise<string> {
  const params = await algod.getTransactionParams().do();
  const txn = algosdk.makeApplicationNoOpTxnFromObject({
    sender: owner.addr,
    appIndex: appId,
    appArgs: [decodeSelector(signature), ...args],
    boxes: options.boxes,
    note: options.note ? enc(options.note) : undefined,
    suggestedParams: params,
  });
  return (await sendTxn(algod, txn, owner.sk)).txID;
}

async function boxExists(algod: algosdk.Algodv2, appId: bigint, name: Uint8Array): Promise<boolean> {
  try {
    await algod.getApplicationBoxByName(appId, name).do();
    return true;
  } catch {
    return false;
  }
}

function expectEqual(label: string, actual: unknown, expected: unknown): void {
  if (actual !== expected) {
    throw new Error(`Deployment verification failed: ${label} is ${String(actual)}, expected ${String(expected)}`);
  }
}

function stateAddress(state: Record<string, GlobalStateEntry>, key: string): string {
  const bytes = state[key]?.bytes;
  if (!bytes || bytes.length !== 32) throw new Error(`State key ${key} is missing or not an address`);
  return addressToString(bytes);
}

function stateUint(state: Record<string, GlobalStateEntry>, key: string): bigint {
  const value = state[key]?.uint;
  if (value === undefined) throw new Error(`State uint ${key} is missing`);
  return value;
}

async function verifyDeployment(args: {
  algod: algosdk.Algodv2;
  appId: bigint;
  vaultAddress: string;
  assetId: bigint;
  owner: string;
  agent: string;
  seller: string;
  perTxCap: bigint;
  dailyCap: bigint;
  expiryTs: bigint;
  vaultUsdcFunding: bigint;
}): Promise<void> {
  const state = await readAppGlobalState(args.algod, args.appId);
  expectEqual('state.owner', stateAddress(state, 'owner'), args.owner);
  expectEqual('state.agent', stateAddress(state, 'agent'), args.agent);
  expectEqual('state.vault', stateAddress(state, 'vault'), args.vaultAddress);
  expectEqual('state.asset_id', stateUint(state, 'asset_id'), args.assetId);
  expectEqual('state.per_tx_cap', stateUint(state, 'per_tx_cap'), args.perTxCap);
  expectEqual('state.daily_cap', stateUint(state, 'daily_cap'), args.dailyCap);
  expectEqual('state.expiry_ts', stateUint(state, 'expiry_ts'), args.expiryTs);
  expectEqual('state.spent_today', stateUint(state, 'spent_today'), 0n);
  expectEqual('state.paused', stateUint(state, 'paused'), 0n);

  expectEqual(
    'allow:<seller> box',
    await boxExists(args.algod, args.appId, allowBoxName(args.seller)),
    true,
  );
  expectEqual('vault USDC opt-in', await isOptedIn(args.algod, args.vaultAddress, args.assetId), true);
  expectEqual(
    'vault USDC balance',
    await assetBalance(args.algod, args.vaultAddress, args.assetId),
    args.vaultUsdcFunding,
  );
}

export type DeployFreshOptions = {
  mode: 'setup' | 'reset';
  reclaimed?: ReclaimResult;
};

export type DeploymentRecord = {
  network: string;
  timestamp: string;
  appId: string;
  vaultAddress: string;
  usdcAsaId: string;
  owner: string;
  agent: string;
  seller: string;
  attacker: string;
  policy: { perTxCap: string; dailyCap: string; expiryTs: string; expiryIso: string };
  funding: { appAlgo: string; vaultAlgo: string; vaultUsdc: string };
  balances: {
    ownerAlgo: string;
    ownerUsdc: string;
    vaultAlgo: string;
    vaultUsdc: string;
    appAlgo: string;
  };
  txids: Record<string, string>;
  reclaimed?: ReclaimResult;
};

export async function deployFresh(options: DeployFreshOptions): Promise<DeploymentRecord> {
  loadEnv();
  const algod = getAlgod();
  const owner = loadRole('OWNER');
  const agent = loadRole('AGENT');
  const seller = loadRole('SELLER');
  const attacker = loadRole('ATTACKER');
  const assetId = BigInt(process.env.USDC_ASA_ID || '10458941');

  const appFunding = BigInt(process.env.APP_FUNDING || DEFAULT_APP_FUNDING.toString());
  const vaultAlgoFunding = BigInt(process.env.VAULT_ALGO_FUNDING || DEFAULT_VAULT_ALGO.toString());
  const vaultUsdcFunding = BigInt(process.env.VAULT_USDC_FUNDING || DEFAULT_VAULT_USDC.toString());
  const perTxCap = DEFAULT_PER_TX_CAP;
  const dailyCap = DEFAULT_DAILY_CAP;
  const expiryDays = DEFAULT_EXPIRY_DAYS;

  // 1. Force-compile PolicyApp from source (never reuse stale artifacts).
  const programs = compilePolicyApp('artifacts');
  const arc56 = JSON.parse(
    readFileSync(resolve(CONTRACT_ARTIFACTS_DIR, 'PolicyApp.arc56.json'), 'utf8'),
  ) as { state: { schema: { global: { ints: number; bytes: number } } } };
  const globalInts = Number(arc56.state.schema.global.ints);
  const globalBytes = Number(arc56.state.schema.global.bytes);
  if (!globalInts && !globalBytes) throw new Error('PolicyApp ARC56 global schema is empty');
  const appMinCost = APP_MIN_BASE + BigInt(globalInts + globalBytes) * MIN_BALANCE_PER_SCHEMA_ENTRY;

  // 2. Preflight balances before touching the chain.
  if (!(await isOptedIn(algod, owner.addr, assetId))) {
    throw new Error('OWNER is not opted into USDC; run pnpm usdc:opt-in first');
  }
  if (!(await isOptedIn(algod, seller.addr, assetId))) {
    throw new Error('SELLER is not opted into USDC; run pnpm usdc:opt-in first');
  }
  const ownerInfo = await getAccountInfo(algod, owner.addr);
  const ownerUsdc = await assetBalance(algod, owner.addr, assetId);
  if (ownerUsdc < vaultUsdcFunding) {
    throw new Error(
      `OWNER has ${ownerUsdc} atomic USDC but needs ${vaultUsdcFunding} to fund the vault. Fund OWNER or set VAULT_USDC_FUNDING.`,
    );
  }
  const ownerFree = ownerInfo.amount - ownerInfo.minBalance;
  const requiredFree = appMinCost + appFunding + vaultAlgoFunding + FEE_BUFFER;
  if (ownerFree < requiredFree) {
    throw new Error(
      `OWNER has ${ownerFree} microALGO free (balance ${ownerInfo.amount}, min ${ownerInfo.minBalance}) but a fresh deployment needs about ${requiredFree} ` +
        `(${appMinCost} creator min-balance for the new app + ${appFunding} app box funding + ${vaultAlgoFunding} vault ALGO + ${FEE_BUFFER} fees). ` +
        'Fund OWNER with TestNet ALGO (https://lora.algokit.io/testnet/fund) or move spare ALGO from AGENT/SELLER/ATTACKER, then retry.',
    );
  }

  const txids: Record<string, string> = {};

  // 3. Deploy PolicyApp (create(owner, agent, asset_id)).
  const createParams = await algod.getTransactionParams().do();
  const createTxn = algosdk.makeApplicationCreateTxnFromObject({
    sender: owner.addr,
    onComplete: algosdk.OnApplicationComplete.NoOpOC,
    approvalProgram: programs.approvalProgram,
    clearProgram: programs.clearProgram,
    numGlobalInts: globalInts,
    numGlobalByteSlices: globalBytes,
    numLocalInts: 0,
    numLocalByteSlices: 0,
    appArgs: [
      decodeSelector('create(address,address,uint64)void'),
      addressArg(owner.addr),
      addressArg(agent.addr),
      algosdk.encodeUint64(assetId),
    ],
    note: enc('agentguard-phase2-create'),
    suggestedParams: createParams,
  });
  const created = await sendTxn(algod, createTxn, owner.sk);
  const appId = BigInt((created.confirmed as { applicationIndex?: bigint | number }).applicationIndex ?? 0);
  if (appId === 0n) throw new Error('App creation confirmed but no applicationIndex was returned');
  txids.APP_CREATE = created.txID;
  console.log(`[deploy] PolicyApp deployed: APP_ID=${appId} (tx ${created.txID})`);

  // 4. Fund the app account so it can pay the box MBR for allow-list entries.
  const appAddr = algosdk.getApplicationAddress(appId).toString();
  txids.APP_FUND = await payAlgo(algod, owner, appAddr, appFunding, 'agentguard-fund-app-boxes');

  // 5. Compile the vault LogicSig for the new APP_ID / USDC ASA and expose it.
  const vaultLsig = compileVaultLsig(appId, assetId);
  const vaultAddress = vaultLsig.address().toString();
  updateEnvFile({ APP_ID: appId.toString(), VAULT_ADDRESS: vaultAddress });
  console.log(`[deploy] Vault LogicSig compiled: ${vaultAddress}`);

  // 6. Fund the vault with ALGO and opt it into USDC using a fee-pooled group.
  txids.VAULT_ALGO_FUND = await payAlgo(algod, owner, vaultAddress, vaultAlgoFunding, 'agentguard-fund-vault-algo');
  {
    const params = await algod.getTransactionParams().do();
    const feeTxn = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
      sender: owner.addr,
      receiver: owner.addr,
      amount: 0n,
      note: enc('agentguard-vault-opt-in-fee'),
      suggestedParams: { ...params, fee: 2n * MIN_FEE, flatFee: true },
    });
    const optInTxn = algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
      sender: vaultAddress,
      receiver: vaultAddress,
      assetIndex: assetId,
      amount: 0n,
      note: enc('agentguard-vault-opt-in'),
      suggestedParams: { ...params, fee: 0n, flatFee: true },
    });
    algosdk.assignGroupID([feeTxn, optInTxn]);
    const signedFee = algosdk.signTransaction(feeTxn, owner.sk);
    const signedOptIn = algosdk.signLogicSigTransactionObject(optInTxn, vaultLsig);
    await sendSigned(algod, [signedFee.blob, signedOptIn.blob], signedOptIn.txID);
    txids.VAULT_OPT_IN = signedOptIn.txID;
  }

  // 7. Register the vault once and fund it with USDC from the owner.
  txids.SET_VAULT = await ownerAppCall(algod, owner, appId, 'set_vault(address)void', [addressArg(vaultAddress)], {
    note: 'agentguard-set-vault',
  });
  if (vaultUsdcFunding > 0n) {
    txids.VAULT_USDC_FUND = await transferAsset(
      algod,
      owner,
      vaultAddress,
      assetId,
      vaultUsdcFunding,
      'agentguard-fund-vault-usdc',
    );
  }

  // 8. Allow-list SELLER (box reference required for the BoxMap write).
  txids.ADD_SELLER = await ownerAppCall(algod, owner, appId, 'add_recipient(address)void', [addressArg(seller.addr)], {
    boxes: [{ appIndex: appId, name: allowBoxName(seller.addr) }],
    note: 'agentguard-add-seller',
  });

  // 9. Set the demo policy: 0.02 USDC per payment, 0.05 USDC per day, 7 days.
  const nowTs = await latestLedgerTimestamp(algod);
  const expiryTs = nowTs + expiryDays * 86_400n;
  txids.SET_POLICY = await ownerAppCall(
    algod,
    owner,
    appId,
    'set_policy(uint64,uint64,uint64)void',
    [
      algosdk.encodeUint64(perTxCap),
      algosdk.encodeUint64(dailyCap),
      algosdk.encodeUint64(expiryTs),
    ],
    { note: 'agentguard-set-policy' },
  );

  // 10. Verify on-chain state, box, opt-in and balances.
  await verifyDeployment({
    algod,
    appId,
    vaultAddress,
    assetId,
    owner: owner.addr,
    agent: agent.addr,
    seller: seller.addr,
    perTxCap,
    dailyCap,
    expiryTs,
    vaultUsdcFunding,
  });

  const record: DeploymentRecord = {
    network: process.env.ALGOD_SERVER || '(default)',
    timestamp: new Date().toISOString(),
    appId: appId.toString(),
    vaultAddress,
    usdcAsaId: assetId.toString(),
    owner: owner.addr,
    agent: agent.addr,
    seller: seller.addr,
    attacker: attacker.addr,
    policy: {
      perTxCap: perTxCap.toString(),
      dailyCap: dailyCap.toString(),
      expiryTs: expiryTs.toString(),
      expiryIso: new Date(Number(expiryTs) * 1000).toISOString(),
    },
    funding: {
      appAlgo: appFunding.toString(),
      vaultAlgo: vaultAlgoFunding.toString(),
      vaultUsdc: vaultUsdcFunding.toString(),
    },
    balances: {
      ownerAlgo: (await algoBalance(algod, owner.addr)).toString(),
      ownerUsdc: (await assetBalance(algod, owner.addr, assetId)).toString(),
      vaultAlgo: (await algoBalance(algod, vaultAddress)).toString(),
      vaultUsdc: (await assetBalance(algod, vaultAddress, assetId)).toString(),
      appAlgo: (await algoBalance(algod, appAddr)).toString(),
    },
    txids,
    ...(options.reclaimed ? { reclaimed: options.reclaimed } : {}),
  };

  writeArtifact('deployment.json', record);
  writeArtifact(options.mode === 'reset' ? 'reset.json' : 'setup.json', record);
  updateTxIds(txids);

  console.log(
    `[${options.mode}] deployment ready: APP_ID=${appId}, vault=${vaultAddress}, ` +
      `caps=${perTxCap}/${dailyCap}, expiry=${new Date(Number(expiryTs) * 1000).toISOString()}, spent_today=0`,
  );
  console.log(`[${options.mode}] txids: ${JSON.stringify(txids)}`);
  return record;
}

/**
 * Sweeps USDC and withdrawable ALGO from the previous deployment's vault back to
 * the owner before a fresh deployment. Skipped when the previous vault bytecode
 * does not match the current template (e.g. the legacy Gate 0 stub vault, whose
 * ALGO is intentionally unreachable).
 */
export async function reclaimPreviousDeployment(): Promise<ReclaimResult> {
  loadEnv();
  const algod = getAlgod();
  const owner = loadRole('OWNER');
  const assetId = BigInt(process.env.USDC_ASA_ID || '10458941');
  const previousAppId = BigInt(process.env.APP_ID || '0');
  const result: ReclaimResult = { txids: {}, notes: [] };
  if (previousAppId === 0n) {
    result.notes.push('No previous APP_ID in .env; nothing to reclaim.');
    return result;
  }
  result.previousAppId = previousAppId.toString();
  try {
    await algod.getApplicationByID(previousAppId).do();
  } catch {
    result.notes.push(`Previous APP_ID ${previousAppId} was not found on chain; nothing to reclaim.`);
    return result;
  }

  // Compile the current vault template for the previous APP_ID. For a Phase 2
  // deployment this reproduces the exact previous vault address.
  const outDir = 'artifacts/reset-prev';
  const absOutDir = resolve(CONTRACT_ARTIFACTS_DIR, 'reset-prev');
  let prevLsig: algosdk.LogicSigAccount;
  try {
    rmSync(absOutDir, { recursive: true, force: true });
    prevLsig = compileVaultLsigTo(previousAppId, assetId, outDir);
  } finally {
    rmSync(absOutDir, { recursive: true, force: true });
  }
  const prevVault = prevLsig.address().toString();
  result.previousVault = prevVault;

  const envVault = process.env.VAULT_ADDRESS;
  if (envVault && envVault !== prevVault) {
    result.notes.push(
      `Previous VAULT_ADDRESS ${envVault} does not match the current vault template compiled for APP_ID ${previousAppId} (${prevVault}); ` +
        'likely a legacy Gate 0 stub vault, skipping reclaim (its funds are not recoverable by Phase 2 code).',
    );
    return result;
  }
  const state = await readAppGlobalState(algod, previousAppId);
  const stateVault = state.vault?.bytes ? addressToString(state.vault.bytes) : '';
  if (stateVault !== prevVault) {
    result.notes.push(
      `Previous PolicyApp vault state ${stateVault || '(unset)'} does not match derived vault ${prevVault}; skipping reclaim.`,
    );
    return result;
  }

  // 1. Reclaim USDC via owner_withdraw() (fee-pooled 3-txn group).
  const prevUsdc = await assetBalance(algod, prevVault, assetId);
  if (prevUsdc > 0n) {
    try {
      const params = await algod.getTransactionParams().do();
      const txns = [
        algosdk.makePaymentTxnWithSuggestedParamsFromObject({
          sender: owner.addr,
          receiver: owner.addr,
          amount: 0n,
          note: enc('agentguard-reclaim-usdc-fee'),
          suggestedParams: { ...params, fee: 3n * MIN_FEE, flatFee: true },
        }),
        algosdk.makeApplicationNoOpTxnFromObject({
          sender: owner.addr,
          appIndex: previousAppId,
          appArgs: [decodeSelector('owner_withdraw()void')],
          note: enc('agentguard-reclaim-usdc'),
          suggestedParams: { ...params, fee: 0n, flatFee: true },
        }),
        algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
          sender: prevVault,
          receiver: owner.addr,
          assetIndex: assetId,
          amount: prevUsdc,
          suggestedParams: { ...params, fee: 0n, flatFee: true },
        }),
      ];
      algosdk.assignGroupID(txns);
      const signedFee = algosdk.signTransaction(txns[0]!, owner.sk);
      const signedCall = algosdk.signTransaction(txns[1]!, owner.sk);
      const signedXfer = algosdk.signLogicSigTransactionObject(txns[2]!, prevLsig);
      await sendSigned(algod, [signedFee.blob, signedCall.blob, signedXfer.blob], signedXfer.txID);
      result.txids.RECLAIM_USDC = signedXfer.txID;
      result.reclaimedUsdc = prevUsdc.toString();
      result.notes.push(`Reclaimed ${prevUsdc} atomic USDC from previous vault ${prevVault} (tx ${signedXfer.txID}).`);
    } catch (error) {
      result.notes.push(`USDC reclaim from ${prevVault} failed: ${errorText(error)}`);
    }
  } else {
    result.notes.push('Previous vault holds no USDC; nothing to reclaim.');
  }

  // 2. Reclaim ALGO above the vault's minimum balance via owner_withdraw_algo().
  const vaultInfo = await getAccountInfo(algod, prevVault);
  const withdrawable = vaultInfo.amount > vaultInfo.minBalance ? vaultInfo.amount - vaultInfo.minBalance : 0n;
  if (withdrawable > 0n) {
    try {
      const params = await algod.getTransactionParams().do();
      const txns = [
        algosdk.makePaymentTxnWithSuggestedParamsFromObject({
          sender: owner.addr,
          receiver: owner.addr,
          amount: 0n,
          note: enc('agentguard-reclaim-algo-fee'),
          suggestedParams: { ...params, fee: 3n * MIN_FEE, flatFee: true },
        }),
        algosdk.makeApplicationNoOpTxnFromObject({
          sender: owner.addr,
          appIndex: previousAppId,
          appArgs: [decodeSelector('owner_withdraw_algo()void')],
          note: enc('agentguard-reclaim-algo'),
          suggestedParams: { ...params, fee: 0n, flatFee: true },
        }),
        algosdk.makePaymentTxnWithSuggestedParamsFromObject({
          sender: prevVault,
          receiver: owner.addr,
          amount: withdrawable,
          suggestedParams: { ...params, fee: 0n, flatFee: true },
        }),
      ];
      algosdk.assignGroupID(txns);
      const signedFee = algosdk.signTransaction(txns[0]!, owner.sk);
      const signedCall = algosdk.signTransaction(txns[1]!, owner.sk);
      const signedPay = algosdk.signLogicSigTransactionObject(txns[2]!, prevLsig);
      await sendSigned(algod, [signedFee.blob, signedCall.blob, signedPay.blob], signedPay.txID);
      result.txids.RECLAIM_ALGO = signedPay.txID;
      result.reclaimedAlgo = withdrawable.toString();
      result.notes.push(
        `Reclaimed ${withdrawable} microALGO from previous vault ${prevVault} (tx ${signedPay.txID}); ` +
          `${vaultInfo.minBalance} microALGO stays locked as the vault minimum balance.`,
      );
    } catch (error) {
      result.notes.push(`ALGO reclaim from ${prevVault} failed: ${errorText(error)}`);
    }
  } else {
    result.notes.push('Previous vault has no ALGO above its minimum balance; nothing to reclaim.');
  }

  return result;
}

/**
 * LocalNet harness for the Phase 2 PolicyApp + Vault LogicSig tests.
 *
 * Everything here runs against a real algod (AlgoKit LocalNet) - no mocks.
 * A fresh ASA, PolicyApp, vault LogicSig and funded role accounts are created
 * per fixture so tests cannot leak state into each other.
 */
import algosdk from 'algosdk';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  algoBalance,
  assetBalance,
  compilePolicyApp,
  compileVaultLsigTo,
  readAppGlobalState,
  type GlobalStateEntry,
} from '../../scripts/lib/chain.js';
import { findRepoRoot } from '../../packages/guard/src/env.js';

export type KeyAccount = { addr: string; sk: Uint8Array };
export type Signer = { kind: 'key'; sk: Uint8Array } | { kind: 'lsig'; lsig: algosdk.LogicSigAccount };

export const SIG = {
  create: 'create(address,address,uint64)void',
  setVault: 'set_vault(address)void',
  setPolicy: 'set_policy(uint64,uint64,uint64)void',
  addRecipient: 'add_recipient(address)void',
  removeRecipient: 'remove_recipient(address)void',
  setPaused: 'set_paused(bool)void',
  authorize: 'authorize()void',
  ownerWithdraw: 'owner_withdraw()void',
  ownerWithdrawAlgo: 'owner_withdraw_algo()void',
} as const;

export type PolicyMethod = (typeof SIG)[keyof typeof SIG];

export const LOCALNET_ALGOD = process.env.LOCALNET_ALGOD_SERVER || 'http://localhost:4001';
export const LOCALNET_TOKEN = process.env.LOCALNET_ALGOD_TOKEN || 'a'.repeat(64);

export const algod = new algosdk.Algodv2(LOCALNET_TOKEN, LOCALNET_ALGOD, 4001);

export function keySigner(account: { sk: Uint8Array }): Signer {
  return { kind: 'key', sk: account.sk };
}

export function lsigSigner(lsig: algosdk.LogicSigAccount): Signer {
  return { kind: 'lsig', lsig };
}

export function selector(signature: string): Uint8Array {
  return algosdk.ABIMethod.fromSignature(signature).getSelector();
}

export function addrArg(addr: string): Uint8Array {
  return algosdk.decodeAddress(addr).publicKey;
}

export function boolArg(value: boolean): Uint8Array {
  return new Uint8Array([value ? 0x80 : 0x00]);
}

export function newKeyAccount(): KeyAccount {
  const account = algosdk.generateAccount();
  return { addr: account.addr.toString(), sk: account.sk };
}

export async function getParams(): Promise<algosdk.SuggestedParams> {
  return algod.getTransactionParams().do();
}

/**
 * Latest block timestamp according to LocalNet. Fixtures base their policy
 * expiry on this instead of the wall clock: LocalNet devmode advances block
 * timestamps only through `setBlockOffsetTimestamp`, so the ledger clock can
 * legitimately be ahead of `Date.now()` after a TC-08 run.
 */
export async function latestBlockTimestamp(): Promise<bigint> {
  const status = await algod.status().do();
  const block = (await algod.block(status.lastRound).do()) as unknown as {
    block: { header: { timestamp: bigint | number } };
  };
  return BigInt(block.block.header.timestamp);
}

/** The LocalNet fee-payer account: LOCALNET_MASTER_MNEMONIC, or KMD's default funded wallet. */
let cachedMaster: KeyAccount | undefined;

export async function getMasterAccount(): Promise<KeyAccount> {
  if (cachedMaster) return cachedMaster;
  if (process.env.LOCALNET_MASTER_MNEMONIC) {
    const account = algosdk.mnemonicToSecretKey(process.env.LOCALNET_MASTER_MNEMONIC);
    cachedMaster = { addr: account.addr.toString(), sk: account.sk };
    return cachedMaster;
  }

  const kmd = new algosdk.Kmd(
    process.env.LOCALNET_KMD_TOKEN || 'a'.repeat(64),
    process.env.LOCALNET_KMD_SERVER || 'http://localhost:4002',
    4002,
  );
  const { wallets } = (await kmd.listWallets()) as { wallets: Array<{ id: string; name: string }> };
  for (const wallet of wallets) {
    if (wallet.name !== 'unencrypted-default-wallet' && wallets.length > 1) continue;
    const handle = (await kmd.initWalletHandle(wallet.id, '')) as { wallet_handle_token: string };
    try {
      const { addresses } = (await kmd.listKeys(handle.wallet_handle_token)) as { addresses: string[] };
      for (const addr of addresses) {
        if ((await algoBalance(algod, addr)) < 100_000_000n) continue;
        const exported = (await kmd.exportKey(handle.wallet_handle_token, '', addr)) as {
          private_key: Uint8Array | string;
        };
        const sk = new Uint8Array(
          typeof exported.private_key === 'string'
            ? Buffer.from(exported.private_key, 'base64')
            : exported.private_key,
        );
        cachedMaster = { addr, sk };
        return cachedMaster;
      }
    } finally {
      await kmd.releaseWalletHandle(handle.wallet_handle_token);
    }
  }
  throw new Error(
    'No funded LocalNet account found. Is `algokit localnet start` running, or set LOCALNET_MASTER_MNEMONIC?',
  );
}

export function errorText(error: unknown): string {
  if (error instanceof Error) {
    const extra = error as Error & {
      response?: { body?: unknown };
      status?: number;
    };
    const bits = [error.message];
    const body = extra.response?.body;
    if (body instanceof Uint8Array) bits.push(Buffer.from(body).toString('utf8'));
    else if (typeof body === 'string') bits.push(body);
    else if (body !== undefined) bits.push(JSON.stringify(body));
    if (extra.status !== undefined) bits.unshift(`HTTP ${extra.status}`);
    return bits.join(' | ').slice(0, 2000);
  }
  return String(error).slice(0, 2000);
}

export async function expectRejected(label: string, fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (error) {
    return errorText(error);
  }
  throw new Error(`Expected rejection but the transaction succeeded: ${label}`);
}

export async function submitGroup(
  txns: algosdk.Transaction[],
  signers: Signer[],
  waitIndex = txns.length - 1,
): Promise<Record<string, unknown>> {
  if (txns.length !== signers.length) throw new Error('submitGroup: txns/signers length mismatch');
  if (txns.length > 1) algosdk.assignGroupID(txns);
  const signed = txns.map((txn, index) => {
    const signer = signers[index]!;
    return signer.kind === 'key'
      ? algosdk.signTransaction(txn, signer.sk).blob
      : algosdk.signLogicSigTransactionObject(txn, signer.lsig).blob;
  });
  await algod.sendRawTransaction(signed).do();
  return (await algosdk.waitForConfirmation(algod, txns[waitIndex]!.txID(), 10)) as unknown as Record<
    string,
    unknown
  >;
}

export async function submitSingle(
  txn: algosdk.Transaction,
  signer: Signer,
): Promise<Record<string, unknown>> {
  return submitGroup([txn], [signer], 0);
}

export async function boxExists(appId: bigint, name: Uint8Array): Promise<boolean> {
  try {
    await algod.getApplicationBoxByName(appId, name).do();
    return true;
  } catch {
    return false;
  }
}

export function allowBoxName(receiver: string): Uint8Array {
  const prefix = new TextEncoder().encode('allow:');
  const publicKey = algosdk.decodeAddress(receiver).publicKey;
  const name = new Uint8Array(prefix.length + publicKey.length);
  name.set(prefix, 0);
  name.set(publicKey, prefix.length);
  return name;
}

export function allowBox(appId: bigint, receiver: string): algosdk.BoxReference {
  return { appIndex: appId, name: allowBoxName(receiver) };
}

export function feePayerTxn(payer: KeyAccount, fee: bigint, p: algosdk.SuggestedParams): algosdk.Transaction {
  return algosdk.makePaymentTxnWithSuggestedParamsFromObject({
    sender: payer.addr,
    receiver: payer.addr,
    amount: 0n,
    suggestedParams: { ...p, fee, flatFee: true },
  });
}

export function appNoOpTxn(
  caller: { addr: string },
  appId: bigint,
  signature: string,
  args: Uint8Array[],
  p: algosdk.SuggestedParams,
  opts: { fee?: bigint; boxes?: algosdk.BoxReference[] } = {},
): algosdk.Transaction {
  return algosdk.makeApplicationNoOpTxnFromObject({
    sender: caller.addr,
    appIndex: appId,
    appArgs: [selector(signature), ...args],
    boxes: opts.boxes,
    suggestedParams: { ...p, fee: opts.fee ?? 1000n, flatFee: true },
  });
}

export function vaultAssetTxn(
  fixture: Fixture,
  receiver: string,
  amount: bigint,
  p: algosdk.SuggestedParams,
  opts: {
    fee?: bigint;
    assetId?: bigint;
    closeTo?: string;
    assetSender?: string;
    rekeyTo?: string;
  } = {},
): algosdk.Transaction {
  return algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
    sender: fixture.vaultAddr,
    receiver,
    assetIndex: opts.assetId ?? fixture.asaId,
    amount,
    closeRemainderTo: opts.closeTo,
    assetSender: opts.assetSender,
    rekeyTo: opts.rekeyTo,
    suggestedParams: { ...p, fee: opts.fee ?? 0n, flatFee: true },
  });
}

export function vaultPaymentTxn(
  fixture: Fixture,
  receiver: string,
  amount: bigint,
  p: algosdk.SuggestedParams,
  opts: { fee?: bigint; closeTo?: string; rekeyTo?: string } = {},
): algosdk.Transaction {
  return algosdk.makePaymentTxnWithSuggestedParamsFromObject({
    sender: fixture.vaultAddr,
    receiver,
    amount,
    closeRemainderTo: opts.closeTo,
    rekeyTo: opts.rekeyTo,
    suggestedParams: { ...p, fee: opts.fee ?? 0n, flatFee: true },
  });
}

/**
 * Standard 3-transaction guarded group:
 *   fee payer (sponsor) -> app call by caller -> vault USDC transfer to receiver.
 */
export async function guardedPaymentGroup(
  fixture: Fixture,
  opts: {
    amount: bigint;
    receiver?: string;
    caller?: KeyAccount;
    appId?: bigint;
    signature?: string;
    args?: Uint8Array[];
    boxes?: algosdk.BoxReference[];
    feePayer?: KeyAccount;
    appFee?: bigint;
    feePayerFee?: bigint;
    transfer?: Parameters<typeof vaultAssetTxn>[4];
  } = { amount: 0n },
): Promise<{ txns: algosdk.Transaction[]; signers: Signer[] }> {
  const receiver = opts.receiver ?? fixture.seller.addr;
  const caller = opts.caller ?? fixture.agent;
  const appId = opts.appId ?? fixture.appId;
  const signature = opts.signature ?? SIG.authorize;
  const boxes =
    opts.boxes ??
    (signature === SIG.authorize ? [allowBox(appId, receiver)] : []);
  const p = await getParams();
  const txns = [
    feePayerTxn(opts.feePayer ?? fixture.sponsor, opts.feePayerFee ?? 3000n, p),
    appNoOpTxn(caller, appId, signature, opts.args ?? [], p, { fee: opts.appFee ?? 0n, boxes }),
    vaultAssetTxn(fixture, receiver, opts.amount, p, opts.transfer),
  ];
  return {
    txns,
    signers: [keySigner(opts.feePayer ?? fixture.sponsor), keySigner(caller), lsigSigner(fixture.vaultLsig)],
  };
}

export async function submitGuardedPayment(
  fixture: Fixture,
  opts: Parameters<typeof guardedPaymentGroup>[1],
): Promise<Record<string, unknown>> {
  const { txns, signers } = await guardedPaymentGroup(fixture, opts);
  return submitGroup(txns, signers);
}

export type FixtureOptions = {
  perTxCap?: bigint;
  dailyCap?: bigint;
  expiryOffsetSec?: bigint;
  vaultAlgo?: bigint;
  vaultUsdc?: bigint;
  appAlgo?: bigint;
  sellerUsdc?: bigint;
  addSeller?: boolean;
  setPolicy?: boolean;
};

type CompiledPrograms = {
  approvalProgram: Uint8Array;
  clearProgram: Uint8Array;
  globalInts: number;
  globalBytes: number;
};

let compiledPrograms: Promise<CompiledPrograms> | undefined;

export function ensureTestArtifacts(): Promise<CompiledPrograms> {
  compiledPrograms ??= (async () => {
    const programs = compilePolicyApp('artifacts/local');
    const arc56Path = resolve(findRepoRoot(), 'contracts', 'artifacts', 'local', 'PolicyApp.arc56.json');
    const arc56 = JSON.parse(readFileSync(arc56Path, 'utf8')) as {
      state: { schema: { global: { ints: number; bytes: number } } };
    };
    return {
      ...programs,
      globalInts: arc56.state.schema.global.ints,
      globalBytes: arc56.state.schema.global.bytes,
    };
  })();
  return compiledPrograms;
}

async function fundFromMaster(
  master: KeyAccount,
  recipients: KeyAccount[],
  amountEach: bigint,
): Promise<void> {
  const p = await getParams();
  const txns = recipients.map((r) =>
    algosdk.makePaymentTxnWithSuggestedParamsFromObject({
      sender: master.addr,
      receiver: r.addr,
      amount: amountEach,
      suggestedParams: p,
    }),
  );
  await submitGroup(
    txns,
    recipients.map(() => keySigner(master)),
    0,
  );
}

export async function createAsa(creator: KeyAccount, unitName = 'TUSDC'): Promise<bigint> {
  const p = await getParams();
  const txn = algosdk.makeAssetCreateTxnWithSuggestedParamsFromObject({
    sender: creator.addr,
    total: 1_000_000_000_000n,
    decimals: 6,
    defaultFrozen: false,
    manager: creator.addr,
    reserve: creator.addr,
    freeze: creator.addr,
    clawback: creator.addr,
    unitName,
    assetName: `${unitName} (LocalNet test)`,
    suggestedParams: p,
  });
  const confirmed = await submitSingle(txn, keySigner(creator));
  return BigInt(confirmed.assetIndex as bigint | number);
}

async function optIn(account: KeyAccount, assetId: bigint): Promise<void> {
  const p = await getParams();
  const txn = algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
    sender: account.addr,
    receiver: account.addr,
    assetIndex: assetId,
    amount: 0n,
    suggestedParams: p,
  });
  await submitSingle(txn, keySigner(account));
}

async function transferAsset(
  from: KeyAccount,
  to: string,
  assetId: bigint,
  amount: bigint,
): Promise<void> {
  const p = await getParams();
  const txn = algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
    sender: from.addr,
    receiver: to,
    assetIndex: assetId,
    amount,
    suggestedParams: p,
  });
  await submitSingle(txn, keySigner(from));
}

async function payAlgo(from: KeyAccount, to: string, amount: bigint): Promise<void> {
  const p = await getParams();
  const txn = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
    sender: from.addr,
    receiver: to,
    amount,
    suggestedParams: p,
  });
  await submitSingle(txn, keySigner(from));
}

async function deployPolicyApp(
  owner: KeyAccount,
  agent: KeyAccount,
  assetId: bigint,
  programs: CompiledPrograms,
): Promise<bigint> {
  const p = await getParams();
  const txn = algosdk.makeApplicationCreateTxnFromObject({
    sender: owner.addr,
    onComplete: algosdk.OnApplicationComplete.NoOpOC,
    approvalProgram: programs.approvalProgram,
    clearProgram: programs.clearProgram,
    numGlobalInts: programs.globalInts,
    numGlobalByteSlices: programs.globalBytes,
    numLocalInts: 0,
    numLocalByteSlices: 0,
    appArgs: [selector(SIG.create), addrArg(owner.addr), addrArg(agent.addr), algosdk.encodeUint64(assetId)],
    suggestedParams: p,
  });
  const confirmed = await submitSingle(txn, keySigner(owner));
  const appId = BigInt((confirmed.applicationIndex as bigint | number) ?? 0);
  if (appId === 0n) throw new Error('App creation confirmed without applicationIndex');
  return appId;
}

/** Deploys another PolicyApp instance (used by TC-17) and returns its app id. */
export async function deployExtraPolicyApp(
  fixture: Fixture,
  owner: KeyAccount,
  agent: KeyAccount,
  options: {
    assetId?: bigint;
    vault?: string;
    recipients?: string[];
    perTxCap?: bigint;
    dailyCap?: bigint;
    expiryOffsetSec?: bigint;
  } = {},
): Promise<bigint> {
  const programs = await ensureTestArtifacts();
  const appId = await deployPolicyApp(owner, agent, options.assetId ?? fixture.asaId, programs);
  await payAlgo(owner, algosdk.getApplicationAddress(appId).toString(), 500_000n);
  if (options.vault) {
    const p = await getParams();
    await submitSingle(
      appNoOpTxn(owner, appId, SIG.setVault, [addrArg(options.vault)], p),
      keySigner(owner),
    );
  }
  for (const recipient of options.recipients ?? []) {
    const p = await getParams();
    await submitSingle(
      appNoOpTxn(owner, appId, SIG.addRecipient, [addrArg(recipient)], p, {
        boxes: [allowBox(appId, recipient)],
      }),
      keySigner(owner),
    );
  }
  const expiry = (await latestBlockTimestamp()) + (options.expiryOffsetSec ?? 7n * 86_400n);
  const p = await getParams();
  await submitSingle(
    appNoOpTxn(owner, appId, SIG.setPolicy, [
      algosdk.encodeUint64(options.perTxCap ?? 20_000n),
      algosdk.encodeUint64(options.dailyCap ?? 50_000n),
      algosdk.encodeUint64(expiry),
    ], p),
    keySigner(owner),
  );
  return appId;
}

export class Fixture {
  readonly master: KeyAccount;
  readonly owner: KeyAccount;
  readonly agent: KeyAccount;
  readonly seller: KeyAccount;
  readonly attacker: KeyAccount;
  readonly sponsor: KeyAccount;
  readonly other: KeyAccount;
  readonly asaId: bigint;
  readonly appId: bigint;
  readonly vaultLsig: algosdk.LogicSigAccount;
  readonly vaultAddr: string;
  readonly baseTimestamp: bigint;

  constructor(init: {
    master: KeyAccount;
    owner: KeyAccount;
    agent: KeyAccount;
    seller: KeyAccount;
    attacker: KeyAccount;
    sponsor: KeyAccount;
    other: KeyAccount;
    asaId: bigint;
    appId: bigint;
    vaultLsig: algosdk.LogicSigAccount;
    baseTimestamp: bigint;
  }) {
    this.master = init.master;
    this.owner = init.owner;
    this.agent = init.agent;
    this.seller = init.seller;
    this.attacker = init.attacker;
    this.sponsor = init.sponsor;
    this.other = init.other;
    this.asaId = init.asaId;
    this.appId = init.appId;
    this.vaultLsig = init.vaultLsig;
    this.vaultAddr = init.vaultLsig.address().toString();
    this.baseTimestamp = init.baseTimestamp;
  }

  static async create(options: FixtureOptions = {}): Promise<Fixture> {
    const master = await getMasterAccount();
    const owner = newKeyAccount();
    const agent = newKeyAccount();
    const seller = newKeyAccount();
    const attacker = newKeyAccount();
    const sponsor = newKeyAccount();
    const other = newKeyAccount();

    await fundFromMaster(master, [owner, agent, seller, attacker, sponsor, other], 8_000_000n);

    const programs = await ensureTestArtifacts();
    const asaId = await createAsa(owner, 'TUSDC');
    const appId = await deployPolicyApp(owner, agent, asaId, programs);
    const baseTimestamp = await latestBlockTimestamp();

    // Fund the app account so it can pay box MBR for allow-list entries.
    await payAlgo(owner, algosdk.getApplicationAddress(appId).toString(), options.appAlgo ?? 500_000n);

    // Compile the vault LogicSig for this app + ASA and derive its address.
    const vaultLsig = compileVaultLsigTo(appId, asaId, 'artifacts/local');
    const fixture = new Fixture({
      master,
      owner,
      agent,
      seller,
      attacker,
      sponsor,
      other,
      asaId,
      appId,
      vaultLsig,
      baseTimestamp,
    });

    // Fund the vault with ALGO and opt it into USDC via a fee-pooled group (vault fee 0).
    await payAlgo(owner, fixture.vaultAddr, options.vaultAlgo ?? 2_000_000n);
    {
      const p = await getParams();
      const feeTxn = feePayerTxn(owner, 2000n, p);
      const optInTxn = algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
        sender: fixture.vaultAddr,
        receiver: fixture.vaultAddr,
        assetIndex: asaId,
        amount: 0n,
        suggestedParams: { ...p, fee: 0n, flatFee: true },
      });
      await submitGroup([feeTxn, optInTxn], [keySigner(owner), lsigSigner(vaultLsig)], 1);
    }

    // Register the vault once, then fund it with USDC from the owner.
    await fixture.ownerCall(SIG.setVault, [addrArg(fixture.vaultAddr)]);
    if ((options.vaultUsdc ?? 1_000_000n) > 0n) {
      await transferAsset(owner, fixture.vaultAddr, asaId, options.vaultUsdc ?? 1_000_000n);
    }

    // Seller and attacker opt into USDC and get working balances.
    await optIn(seller, asaId);
    await optIn(attacker, asaId);
    if ((options.sellerUsdc ?? 100_000n) > 0n) {
      await transferAsset(owner, seller.addr, asaId, options.sellerUsdc ?? 100_000n);
    }
    await transferAsset(owner, attacker.addr, asaId, 5_000n);

    if (options.addSeller ?? true) await fixture.addRecipient(seller.addr);
    if (options.setPolicy ?? true) {
      const expiry = fixture.expiryTimestamp(options.expiryOffsetSec ?? 7n * 86_400n);
      await fixture.setPolicy(options.perTxCap ?? 20_000n, options.dailyCap ?? 50_000n, expiry);
    }
    return fixture;
  }

  expiryTimestamp(offsetSec: bigint = 7n * 86_400n): bigint {
    return this.baseTimestamp + offsetSec;
  }

  async params(): Promise<algosdk.SuggestedParams> {
    return getParams();
  }

  async state(): Promise<Record<string, GlobalStateEntry>> {
    return readAppGlobalState(algod, this.appId);
  }

  async spent(): Promise<bigint> {
    return (await this.state()).spent_today?.uint ?? 0n;
  }

  async dayIndex(): Promise<bigint> {
    return (await this.state()).day_index?.uint ?? 0n;
  }

  async paused(): Promise<bigint> {
    return (await this.state()).paused?.uint ?? 0n;
  }

  async algo(addr: string): Promise<bigint> {
    return algoBalance(algod, addr);
  }

  async asa(addr: string, assetId?: bigint): Promise<bigint> {
    return assetBalance(algod, addr, assetId ?? this.asaId);
  }

  async ownerCall(signature: string, args: Uint8Array[] = []): Promise<Record<string, unknown>> {
    const p = await getParams();
    return submitSingle(appNoOpTxn(this.owner, this.appId, signature, args, p), keySigner(this.owner));
  }

  async setPolicy(perTxCap: bigint, dailyCap: bigint, expiryTs: bigint): Promise<Record<string, unknown>> {
    return this.ownerCall(SIG.setPolicy, [
      algosdk.encodeUint64(perTxCap),
      algosdk.encodeUint64(dailyCap),
      algosdk.encodeUint64(expiryTs),
    ]);
  }

  async addRecipient(addr: string): Promise<Record<string, unknown>> {
    const p = await getParams();
    return submitSingle(
      appNoOpTxn(this.owner, this.appId, SIG.addRecipient, [addrArg(addr)], p, {
        boxes: [allowBox(this.appId, addr)],
      }),
      keySigner(this.owner),
    );
  }

  async removeRecipient(addr: string): Promise<Record<string, unknown>> {
    const p = await getParams();
    return submitSingle(
      appNoOpTxn(this.owner, this.appId, SIG.removeRecipient, [addrArg(addr)], p, {
        boxes: [allowBox(this.appId, addr)],
      }),
      keySigner(this.owner),
    );
  }

  async setPaused(value: boolean): Promise<Record<string, unknown>> {
    return this.ownerCall(SIG.setPaused, [boolArg(value)]);
  }
}

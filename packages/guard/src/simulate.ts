import algosdk from 'algosdk';
import type { PaymentRequirements } from '@x402/core/types';
import { allowBoxName } from './group.js';

const MICRO_USDC = 1_000_000n;

/** Formats atomic USDC units (6 decimals) as a plain decimal string, e.g. 5000 -> "0.005". */
export function formatUsdc(atomic: bigint): string {
  const negative = atomic < 0n;
  const abs = negative ? -atomic : atomic;
  const whole = abs / MICRO_USDC;
  const fraction = (abs % MICRO_USDC).toString().padStart(6, '0').replace(/0+$/, '');
  return `${negative ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''}`;
}

/** Parses a decimal USDC amount (up to 6 decimal places) into atomic units. */
export function parseUsdc(value: string): bigint {
  const text = value.trim();
  if (!/^(?:0|[1-9]\d*)(?:\.\d{1,6})?$/.test(text)) {
    throw new Error(`Invalid USDC amount "${value}"; use a decimal number with at most 6 decimal places`);
  }
  const [whole, fraction = ''] = text.split('.');
  return BigInt(whole!) * MICRO_USDC + BigInt((fraction + '000000').slice(0, 6));
}

export function getErrorMessage(error: unknown): string {
  if (error && typeof error === 'object') {
    const e = error as {
      message?: string;
      response?: { body?: unknown };
    };
    let bodyText = '';
    const body = e.response?.body;
    if (body instanceof Uint8Array) bodyText = Buffer.from(body).toString('utf8');
    else if (typeof body === 'string') bodyText = body;
    else if (body && typeof body === 'object') bodyText = JSON.stringify(body);
    const message = e.message ?? String(error);
    const combined = bodyText && !message.includes(bodyText.slice(0, 120)) ? `${message} | ${bodyText}` : message;
    return combined.replace(/\s+/g, ' ').trim().slice(0, 800);
  }
  return String(error).replace(/\s+/g, ' ').trim().slice(0, 800);
}

export type SimulateGroupResult =
  | {
      ok: true;
      groupFeesPaid?: bigint;
      appBudgetConsumed?: number;
    }
  | {
      ok: false;
      failureMessage: string;
      failedAt?: number[];
      /** True when the simulation itself could not be evaluated (RPC/encoding error), not a policy rejection. */
      unavailable?: boolean;
    };

/**
 * Simulates the x402 three-transaction group against algod before any signed
 * payment is sent to a resource server. The facilitator's fee-payer slot is
 * unsigned, so simulation uses `allowEmptySignatures` (algod still executes the
 * PolicyApp call and the vault LogicSig transfer in the context of the group).
 */
export async function simulateGuardedPaymentGroup(
  algod: algosdk.Algodv2,
  paymentGroup: [string, string, string],
): Promise<SimulateGroupResult> {
  let txns: algosdk.SignedTransaction[];
  try {
    txns = paymentGroup.map((encoded, index) => {
      const bytes = new Uint8Array(Buffer.from(encoded, 'base64'));
      if (index === 0) {
        // Slot 0 is the facilitator's unsigned fee-payer payment.
        return new algosdk.SignedTransaction({ txn: algosdk.decodeUnsignedTransaction(bytes) });
      }
      return algosdk.decodeSignedTransaction(bytes);
    });
  } catch (error) {
    return {
      ok: false,
      failureMessage: `Invalid payment group encoding: ${getErrorMessage(error)}`,
      unavailable: true,
    };
  }

  const request = new algosdk.modelsv2.SimulateRequest({
    allowEmptySignatures: true,
    txnGroups: [new algosdk.modelsv2.SimulateRequestTransactionGroup({ txns })],
  });

  try {
    const response = (await algod.simulateTransactions(request).do()) as unknown as {
      txnGroups?: Array<{
        failureMessage?: string;
        failedAt?: Array<bigint | number>;
        groupFeesPaid?: bigint | number;
        appBudgetConsumed?: bigint | number;
      }>;
    };
    const group = response.txnGroups?.[0];
    if (!group) {
      return { ok: false, failureMessage: 'Simulation returned no transaction groups', unavailable: true };
    }
    if (group.failureMessage || (group.failedAt && group.failedAt.length > 0)) {
      const failedAt = group.failedAt?.map((n) => Number(n));
      return {
        ok: false,
        failureMessage:
          group.failureMessage ??
          `Transaction group failed at transaction ${failedAt?.join('.') ?? 'unknown'}`,
        ...(failedAt ? { failedAt } : {}),
      };
    }
    return {
      ok: true,
      ...(group.groupFeesPaid !== undefined ? { groupFeesPaid: BigInt(group.groupFeesPaid) } : {}),
      ...(group.appBudgetConsumed !== undefined ? { appBudgetConsumed: Number(group.appBudgetConsumed) } : {}),
    };
  } catch (error) {
    return { ok: false, failureMessage: getErrorMessage(error), unavailable: true };
  }
}

export type PolicyState = {
  owner: string;
  agent: string;
  vault: string;
  assetId: bigint;
  perTxCap: bigint;
  dailyCap: bigint;
  spentToday: bigint;
  dayIndex: bigint;
  expiryTs: bigint;
  paused: boolean;
};

type RawGlobalStateEntry = {
  key: string | Uint8Array;
  value: { type?: number; uint?: bigint | number; bytes?: string | Uint8Array };
};

function rawBytes(value: string | Uint8Array): Uint8Array {
  return typeof value === 'string' ? new Uint8Array(Buffer.from(value, 'base64')) : new Uint8Array(value);
}

export async function readPolicyState(algod: algosdk.Algodv2, appId: bigint): Promise<PolicyState> {
  const app = await algod.getApplicationByID(appId).do();
  const entries =
    (app as unknown as { params?: { globalState?: RawGlobalStateEntry[] } }).params?.globalState ?? [];
  const values: Record<string, { uint?: bigint; bytes?: Uint8Array }> = {};
  for (const entry of entries) {
    const key = Buffer.from(rawBytes(entry.key)).toString('utf8');
    const value = entry.value;
    if (value.type === 1 || (value.type === undefined && value.bytes !== undefined && value.uint === undefined)) {
      if (value.bytes !== undefined) values[key] = { bytes: rawBytes(value.bytes) };
    } else if (value.uint !== undefined) {
      values[key] = { uint: BigInt(value.uint) };
    } else if (value.bytes !== undefined) {
      values[key] = { bytes: rawBytes(value.bytes) };
    }
  }
  const address = (key: string): string => {
    const bytes = values[key]?.bytes;
    if (!bytes || bytes.length !== 32) throw new Error(`PolicyApp state ${key} is missing`);
    return algosdk.encodeAddress(bytes);
  };
  const uint = (key: string): bigint => {
    const v = values[key]?.uint;
    if (v === undefined) throw new Error(`PolicyApp state ${key} is missing`);
    return v;
  };
  return {
    owner: address('owner'),
    agent: address('agent'),
    vault: address('vault'),
    assetId: uint('asset_id'),
    perTxCap: uint('per_tx_cap'),
    dailyCap: uint('daily_cap'),
    spentToday: uint('spent_today'),
    dayIndex: uint('day_index'),
    expiryTs: uint('expiry_ts'),
    paused: uint('paused') !== 0n,
  };
}

export async function latestChainTimestamp(algod: algosdk.Algodv2): Promise<bigint> {
  try {
    const status = await algod.status().do();
    const block = (await algod.block(status.lastRound).do()) as unknown as {
      block?: { header?: { timestamp?: bigint | number } };
    };
    const timestamp = block.block?.header?.timestamp;
    if (timestamp !== undefined) return BigInt(timestamp);
  } catch {
    // Fall back to wall clock if the block cannot be fetched.
  }
  return BigInt(Math.floor(Date.now() / 1000));
}

export async function isRecipientAllowed(
  algod: algosdk.Algodv2,
  appId: bigint,
  recipient: string,
): Promise<boolean> {
  try {
    await algod.getApplicationBoxByName(appId, allowBoxName(recipient)).do();
    return true;
  } catch (error) {
    const message = getErrorMessage(error);
    if (/404|not found|box.*(does not exist|not exist)|no such box/i.test(message)) return false;
    throw error;
  }
}

export type DescribeBlockedPaymentArgs = {
  algod: algosdk.Algodv2;
  appId: bigint;
  vaultAddress?: string;
  requirements?: Pick<PaymentRequirements, 'asset' | 'amount' | 'payTo'>;
  failureMessage?: string;
  unavailable?: boolean;
};

/**
 * Turns a failed simulation into a human-readable reason. The contract's AVM
 * assertion failures do not carry the PuyaPy message string in simulation, so
 * state is inspected in the same order as authorize() checks to identify the
 * exact rule that blocked the payment.
 */
export async function describeBlockedPayment(args: DescribeBlockedPaymentArgs): Promise<string> {
  const raw = (args.failureMessage ?? '').replace(/\s+/g, ' ').trim();
  if (args.unavailable) {
    return `Could not simulate the payment before sending it: ${raw || 'algod simulation unavailable'}. No payment was sent.`;
  }

  let state: PolicyState;
  try {
    state = await readPolicyState(args.algod, args.appId);
  } catch {
    return `PolicyApp rejected the payment during simulation${raw ? `: ${raw}` : ''}. No payment was sent.`;
  }

  if (state.paused) {
    return 'Policy is paused by the owner; payment was blocked.';
  }
  const now = await latestChainTimestamp(args.algod);
  if (state.expiryTs <= now) {
    return `Policy expired on ${new Date(Number(state.expiryTs) * 1000).toISOString()}; payment was blocked.`;
  }

  const req = args.requirements;
  if (req) {
    const asset = /^\d+$/.test(req.asset) ? BigInt(req.asset) : -1n;
    if (asset !== state.assetId) {
      return `Payment asset ${req.asset} does not match the policy asset (USDC ASA ${state.assetId}); payment was blocked.`;
    }
    const amount = /^\d+$/.test(req.amount) ? BigInt(req.amount) : 0n;
    if (amount <= 0n) {
      return 'Payment amount is zero; blocked by the policy.';
    }
    if (amount > state.perTxCap) {
      return `Payment of ${formatUsdc(amount)} USDC exceeds the per-payment cap of ${formatUsdc(state.perTxCap)} USDC.`;
    }
    let allowed: boolean;
    try {
      allowed = await isRecipientAllowed(args.algod, args.appId, req.payTo);
    } catch {
      allowed = false;
    }
    if (!allowed) {
      return `Recipient ${req.payTo} is not on the allow-list; payment was blocked.`;
    }
    const today = now / 86_400n;
    const spentToday = state.dayIndex === today ? state.spentToday : 0n;
    if (spentToday + amount > state.dailyCap) {
      return (
        `Daily cap exceeded: ${formatUsdc(spentToday)} USDC already spent today plus ` +
        `${formatUsdc(amount)} USDC would exceed the ${formatUsdc(state.dailyCap)} USDC daily limit.`
      );
    }
    if (args.vaultAddress && args.vaultAddress !== state.vault) {
      return `Vault ${args.vaultAddress} is not the vault registered in PolicyApp (${state.vault}); payment was blocked.`;
    }
    if (args.vaultAddress) {
      try {
        const vaultUsdc = await assetBalanceFor(args.algod, args.vaultAddress, state.assetId);
        if (vaultUsdc < amount) {
          return `Vault has only ${formatUsdc(vaultUsdc)} USDC, less than the ${formatUsdc(amount)} USDC payment.`;
        }
      } catch {
        // Fall through to the raw simulation failure below.
      }
    }
  }

  if (/underflow|overspend|insufficient/i.test(raw)) {
    return `Vault has insufficient USDC for this payment (${raw}).`;
  }
  if (/logic sig/i.test(raw)) {
    return `Vault LogicSig rejected the payment during simulation: ${raw}`;
  }
  return `PolicyApp rejected the payment during simulation${raw ? `: ${raw}` : ''}. No payment was sent.`;
}

async function assetBalanceFor(algod: algosdk.Algodv2, address: string, assetId: bigint): Promise<bigint> {
  try {
    const info = await algod.accountAssetInformation(address, assetId).do();
    const holding = (info as unknown as { assetHolding?: { amount?: bigint | number } }).assetHolding;
    return holding?.amount === undefined ? 0n : BigInt(holding.amount);
  } catch {
    return 0n;
  }
}

/** Atomic USDC (or any 6-decimal ASA) balance of an address; 0 if not opted in. */
export async function accountAssetBalance(
  algod: algosdk.Algodv2,
  address: string,
  assetId: bigint,
): Promise<bigint> {
  return assetBalanceFor(algod, address, assetId);
}

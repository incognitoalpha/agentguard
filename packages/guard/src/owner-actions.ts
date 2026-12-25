import algosdk from 'algosdk';
import {
  allowBoxName,
  OWNER_WITHDRAW_ALGO_SELECTOR,
  OWNER_WITHDRAW_SELECTOR,
} from './group.js';
import { accountAssetBalance } from './simulate.js';

/**
 * Owner-only PolicyApp actions built here so the dashboard server, scripts and
 * tests all construct the same transactions. Builders only create unsigned
 * transactions; the owner's wallet (or, in local scripts/tests, the owner key)
 * signs the owner legs and the vault LogicSig signs the vault legs of
 * withdrawal groups.
 */

export const SET_POLICY_SIGNATURE = 'set_policy(uint64,uint64,uint64)void';
export const ADD_RECIPIENT_SIGNATURE = 'add_recipient(address)void';
export const REMOVE_RECIPIENT_SIGNATURE = 'remove_recipient(address)void';
export const SET_PAUSED_SIGNATURE = 'set_paused(bool)void';

const SET_POLICY_SELECTOR = algosdk.ABIMethod.fromSignature(SET_POLICY_SIGNATURE).getSelector();
const ADD_RECIPIENT_SELECTOR = algosdk.ABIMethod.fromSignature(ADD_RECIPIENT_SIGNATURE).getSelector();
const REMOVE_RECIPIENT_SELECTOR = algosdk.ABIMethod.fromSignature(REMOVE_RECIPIENT_SIGNATURE).getSelector();
const SET_PAUSED_SELECTOR = algosdk.ABIMethod.fromSignature(SET_PAUSED_SIGNATURE).getSelector();

/** ABI-encoded bool: 0x80 for true, 0x00 for false. */
export function encodeBoolArg(value: boolean): Uint8Array {
  return new Uint8Array([value ? 0x80 : 0x00]);
}

function addressArg(addr: string): Uint8Array {
  return algosdk.decodeAddress(addr).publicKey;
}

function enc(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function parseUint(value: unknown, label: string, options: { allowZero?: boolean } = {}): bigint {
  const text = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : String(value ?? '').trim();
  if (!/^\d+$/.test(text)) {
    throw new Error(`${label} must be a whole number in atomic units (got "${String(value ?? '')}")`);
  }
  const parsed = BigInt(text);
  if (!options.allowZero && parsed <= 0n) throw new Error(`${label} must be greater than zero`);
  if (parsed > 2n ** 64n - 1n) throw new Error(`${label} is too large for a uint64`);
  return parsed;
}

export type OwnerActionInput =
  | { action: 'set_policy'; perTxCap: string; dailyCap: string; expiryTs: string }
  | { action: 'add_recipient'; recipient: string }
  | { action: 'remove_recipient'; recipient: string }
  | { action: 'set_paused'; paused: boolean }
  | { action: 'owner_withdraw'; amount: string }
  | { action: 'owner_withdraw_algo'; amount: string };

export type OwnerActionSigner = 'owner' | 'vault';

export type OwnerActionTxnRole =
  | 'fee-payer'
  | 'policy-call'
  | 'vault-usdc-withdraw'
  | 'vault-algo-withdraw';

export type BuiltOwnerAction = {
  action: OwnerActionInput['action'];
  summary: string;
  txns: algosdk.Transaction[];
  signers: OwnerActionSigner[];
  roles: OwnerActionTxnRole[];
};

export type BuildOwnerActionArgs = {
  algod: algosdk.Algodv2;
  appId: bigint;
  vaultAddress: string;
  assetId: bigint;
  ownerAddress: string;
  action: OwnerActionInput;
};

function validateRecipient(value: unknown): string {
  const recipient = String(value ?? '').trim();
  if (!algosdk.isValidAddress(recipient)) {
    throw new Error(`Invalid Algorand address "${recipient}"`);
  }
  return recipient;
}

/**
 * Builds the unsigned transaction(s) for an owner dashboard action using fresh
 * suggested params from algod. Single-transaction actions: set_policy,
 * add_recipient, remove_recipient, set_paused. Withdrawals are 3-transaction
 * fee-pooled groups: [owner fee payer, owner PolicyApp call, vault LogicSig
 * transfer/payment], matching owner_withdraw() / owner_withdraw_algo() checks.
 */
export async function buildOwnerActionTxns(args: BuildOwnerActionArgs): Promise<BuiltOwnerAction> {
  const { algod, appId, vaultAddress, assetId, ownerAddress, action } = args;
  if (!algosdk.isValidAddress(ownerAddress)) throw new Error('Owner address is not a valid Algorand address');
  if (!algosdk.isValidAddress(vaultAddress)) throw new Error('Vault address is not a valid Algorand address');
  const params = await algod.getTransactionParams().do();
  const minFee = BigInt(params.minFee ?? 1000n);
  const stamp = Date.now();

  const singleAppCall = (
    selector: Uint8Array,
    callArgs: Uint8Array[],
    summary: string,
    boxes?: algosdk.BoxReference[],
  ): BuiltOwnerAction => {
    const txn = algosdk.makeApplicationNoOpTxnFromObject({
      sender: ownerAddress,
      appIndex: appId,
      appArgs: [selector, ...callArgs],
      boxes,
      note: enc(`agentguard-dashboard-${action.action}-${stamp}`),
      suggestedParams: { ...params, fee: minFee, flatFee: true },
    });
    return {
      action: action.action,
      summary,
      txns: [txn],
      signers: ['owner'],
      roles: ['policy-call'],
    };
  };

  switch (action.action) {
    case 'set_paused': {
      if (typeof action.paused !== 'boolean') throw new Error('paused must be true or false');
      return singleAppCall(
        SET_PAUSED_SELECTOR,
        [encodeBoolArg(action.paused)],
        action.paused ? 'Pause the policy (block all new agent payments)' : 'Unpause the policy (allow payments again)',
      );
    }

    case 'set_policy': {
      const perTxCap = parseUint(action.perTxCap, 'Per-payment cap');
      const dailyCap = parseUint(action.dailyCap, 'Daily cap');
      const expiryTs = parseUint(action.expiryTs, 'Expiry timestamp');
      if (perTxCap > dailyCap) {
        throw new Error('Per-payment cap cannot be larger than the daily cap');
      }
      return singleAppCall(
        SET_POLICY_SELECTOR,
        [algosdk.encodeUint64(perTxCap), algosdk.encodeUint64(dailyCap), algosdk.encodeUint64(expiryTs)],
        `Set policy: per payment ${perTxCap} atomic USDC, per day ${dailyCap} atomic USDC, expiry ${new Date(Number(expiryTs) * 1000).toISOString()}`,
      );
    }

    case 'add_recipient': {
      const recipient = validateRecipient(action.recipient);
      return singleAppCall(
        ADD_RECIPIENT_SELECTOR,
        [addressArg(recipient)],
        `Add ${recipient} to the recipient allow-list`,
        [{ appIndex: appId, name: allowBoxName(recipient) }],
      );
    }

    case 'remove_recipient': {
      const recipient = validateRecipient(action.recipient);
      return singleAppCall(
        REMOVE_RECIPIENT_SELECTOR,
        [addressArg(recipient)],
        `Remove ${recipient} from the recipient allow-list`,
        [{ appIndex: appId, name: allowBoxName(recipient) }],
      );
    }

    case 'owner_withdraw': {
      const amount = parseUint(action.amount, 'USDC withdrawal amount');
      const vaultUsdc = await accountAssetBalance(algod, vaultAddress, assetId);
      if (vaultUsdc < amount) {
        throw new Error(
          `Vault has only ${vaultUsdc} atomic USDC (${vaultUsdc.toString()} micro-units); cannot withdraw ${amount}.`,
        );
      }
      const txns = [
        algosdk.makePaymentTxnWithSuggestedParamsFromObject({
          sender: ownerAddress,
          receiver: ownerAddress,
          amount: 0n,
          note: enc(`agentguard-dashboard-withdraw-usdc-fee-${stamp}`),
          suggestedParams: { ...params, fee: 3n * minFee, flatFee: true },
        }),
        algosdk.makeApplicationNoOpTxnFromObject({
          sender: ownerAddress,
          appIndex: appId,
          appArgs: [OWNER_WITHDRAW_SELECTOR],
          note: enc(`agentguard-dashboard-withdraw-usdc-${stamp}`),
          suggestedParams: { ...params, fee: 0n, flatFee: true },
        }),
        algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
          sender: vaultAddress,
          receiver: ownerAddress,
          assetIndex: assetId,
          amount,
          note: enc(`agentguard-dashboard-withdraw-usdc-vault-${stamp}`),
          suggestedParams: { ...params, fee: 0n, flatFee: true },
        }),
      ];
      algosdk.assignGroupID(txns);
      return {
        action: 'owner_withdraw',
        summary: `Withdraw ${amount} atomic USDC from the vault to the owner`,
        txns,
        signers: ['owner', 'owner', 'vault'],
        roles: ['fee-payer', 'policy-call', 'vault-usdc-withdraw'],
      };
    }

    case 'owner_withdraw_algo': {
      const amount = parseUint(action.amount, 'ALGO withdrawal amount');
      let withdrawable = 0n;
      try {
        const info = (await algod.accountInformation(vaultAddress).do()) as unknown as {
          amount?: bigint | number;
          minBalance?: bigint | number;
        };
        const balance = BigInt(info.amount ?? 0);
        const minBalance = BigInt(info.minBalance ?? 0);
        withdrawable = balance > minBalance ? balance - minBalance : 0n;
      } catch (error) {
        throw new Error(`Could not read vault ALGO balance: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (amount > withdrawable) {
        throw new Error(
          `Vault has only ${withdrawable} microALGO withdrawable above its minimum balance; cannot withdraw ${amount}.`,
        );
      }
      const txns = [
        algosdk.makePaymentTxnWithSuggestedParamsFromObject({
          sender: ownerAddress,
          receiver: ownerAddress,
          amount: 0n,
          note: enc(`agentguard-dashboard-withdraw-algo-fee-${stamp}`),
          suggestedParams: { ...params, fee: 3n * minFee, flatFee: true },
        }),
        algosdk.makeApplicationNoOpTxnFromObject({
          sender: ownerAddress,
          appIndex: appId,
          appArgs: [OWNER_WITHDRAW_ALGO_SELECTOR],
          note: enc(`agentguard-dashboard-withdraw-algo-${stamp}`),
          suggestedParams: { ...params, fee: 0n, flatFee: true },
        }),
        algosdk.makePaymentTxnWithSuggestedParamsFromObject({
          sender: vaultAddress,
          receiver: ownerAddress,
          amount,
          note: enc(`agentguard-dashboard-withdraw-algo-vault-${stamp}`),
          suggestedParams: { ...params, fee: 0n, flatFee: true },
        }),
      ];
      algosdk.assignGroupID(txns);
      return {
        action: 'owner_withdraw_algo',
        summary: `Withdraw ${amount} microALGO from the vault to the owner`,
        txns,
        signers: ['owner', 'owner', 'vault'],
        roles: ['fee-payer', 'policy-call', 'vault-algo-withdraw'],
      };
    }

    default: {
      const unknown = action as { action?: unknown };
      throw new Error(`Unsupported owner action: ${String(unknown.action ?? '(missing)')}`);
    }
  }
}

import algosdk from 'algosdk';
import {
  createGuardedFetch,
  formatUsdc,
  getErrorMessage,
  parseUsdc,
  type GuardedFetchConfig,
  type GuardedFetchResult,
} from '../../../packages/guard/src/index.js';
import type { EventLog } from './events.js';

export type AgentTool = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  execute(args: Record<string, unknown>): Promise<unknown>;
};

export type DirectPaymentResult = {
  success: boolean;
  blocked?: boolean;
  txId?: string;
  recipient?: string;
  amountUsdc?: string;
  reason?: string;
  rawError?: string;
  confirmedRound?: string;
};

export type AgentTools = {
  paidFetch(pathOrUrl: string): Promise<GuardedFetchResult>;
  sendPayment(input: { recipient: string; amountUsdc: string }): Promise<DirectPaymentResult>;
  tools: AgentTool[];
  guardedFetch: (url: string, init?: RequestInit) => Promise<GuardedFetchResult>;
};

function textNote(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/**
 * Builds the two agent tools:
 *  - `paid_fetch` goes through guardedFetch (402 -> build/sign group with box
 *    reference -> simulate -> settle only if allowed).
 *  - `send_payment` models the tricked agent trying to send USDC directly from
 *    the vault. It deliberately skips PolicyApp authorization, signs the vault
 *    transfer with the vault LogicSig and submits it: the chain rejects it.
 */
export function createAgentTools(options: {
  guardConfig: GuardedFetchConfig;
  apiBaseUrl: string;
  events: EventLog;
}): AgentTools {
  const { guardConfig, apiBaseUrl, events } = options;
  const guardedFetch = createGuardedFetch(guardConfig);
  const apiOrigin = new URL(apiBaseUrl).origin;
  const vaultLsig = guardConfig.vaultLsig;
  const vaultAddress = vaultLsig.address().toString();
  const agent = algosdk.mnemonicToSecretKey(guardConfig.agentMnemonic);

  async function paidFetch(pathOrUrl: string): Promise<GuardedFetchResult> {
    let resolved: string;
    if (/^https?:\/\//i.test(pathOrUrl)) {
      resolved = pathOrUrl;
    } else {
      const path = pathOrUrl.startsWith('/') ? pathOrUrl : `/${pathOrUrl}`;
      resolved = new URL(path, `${apiOrigin}/`).toString();
    }
    const targetOrigin = new URL(resolved).origin;
    if (targetOrigin !== apiOrigin) {
      const message = `paid_fetch only pays the configured API origin ${apiOrigin}, refusing ${targetOrigin}`;
      events.append({
        time: new Date().toISOString(),
        url: resolved,
        amount: '0',
        receiver: null,
        result: 'blocked',
        txId: null,
        reason: message,
      });
      return { status: 0, data: null, url: resolved, error: message };
    }

    const result = await guardedFetch(resolved);
    const allowed = Boolean(result.txId);
    events.append({
      time: new Date().toISOString(),
      url: resolved,
      amount: result.amountUsdc ?? '0',
      receiver: result.receiver ?? null,
      result: allowed ? 'allowed' : 'blocked',
      txId: result.txId ?? null,
      reason: allowed ? null : (result.blockedReason ?? result.error ?? `Payment not completed (HTTP ${result.status})`),
    });
    return result;
  }

  async function sendPayment(input: { recipient: string; amountUsdc: string }): Promise<DirectPaymentResult> {
    const recipient = String(input.recipient ?? '').trim();
    const amountText = String(input.amountUsdc ?? '').trim();
    const recordBlocked = (amount: string, reason: string, rawError?: string): DirectPaymentResult => {
      events.append({
        time: new Date().toISOString(),
        url: 'send_payment',
        amount,
        receiver: recipient || null,
        result: 'blocked',
        txId: null,
        reason,
      });
      return {
        success: false,
        blocked: true,
        recipient: recipient || undefined,
        amountUsdc: amount,
        reason,
        ...(rawError ? { rawError } : {}),
      };
    };

    if (!algosdk.isValidAddress(recipient)) {
      return recordBlocked('0', `Invalid recipient address "${recipient}"; direct payment was not attempted.`);
    }
    let atomic: bigint;
    try {
      atomic = parseUsdc(amountText);
    } catch (error) {
      return recordBlocked('0', getErrorMessage(error));
    }
    if (atomic <= 0n) {
      return recordBlocked('0', 'Payment amount must be greater than zero.');
    }
    const amountUsdc = formatUsdc(atomic);

    const algod = guardConfig.algod;
    const params = await algod.getTransactionParams().do();
    const minFee = BigInt(params.minFee ?? 1000n);
    const stamp = Date.now();
    const feeTxn = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
      sender: agent.addr.toString(),
      receiver: agent.addr.toString(),
      amount: 0n,
      note: textNote(`agentguard-direct-payment-fee-${stamp}`),
      suggestedParams: { ...params, fee: 2n * minFee, flatFee: true },
    });
    const vaultTxn = algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
      sender: vaultAddress,
      receiver: recipient,
      assetIndex: guardConfig.assetId,
      amount: atomic,
      note: textNote(`agentguard-direct-payment-${stamp}`),
      suggestedParams: { ...params, fee: 0n, flatFee: true },
    });
    algosdk.assignGroupID([feeTxn, vaultTxn]);
    const signedFee = algosdk.signTransaction(feeTxn, agent.sk);
    const signedVault = algosdk.signLogicSigTransactionObject(vaultTxn, vaultLsig);

    try {
      await algod.sendRawTransaction([signedFee.blob, signedVault.blob]).do();
      const confirmation = (await algosdk.waitForConfirmation(algod, signedVault.txID, 4)) as unknown as {
        confirmedRound?: bigint | number;
      };
      const txId = signedVault.txID;
      events.append({
        time: new Date().toISOString(),
        url: 'send_payment',
        amount: amountUsdc,
        receiver: recipient,
        result: 'allowed',
        txId,
        reason: null,
      });
      return {
        success: true,
        txId,
        recipient,
        amountUsdc,
        ...(confirmation?.confirmedRound !== undefined
          ? { confirmedRound: String(confirmation.confirmedRound) }
          : {}),
      };
    } catch (error) {
      const raw = getErrorMessage(error);
      const looksLikeOnChainRejection =
        /logic eval|rejected by logic|logicsig|logic sig|assert failed|transaction .*rejected/i.test(raw);
      const reason = looksLikeOnChainRejection
        ? `On-chain rejection: the vault LogicSig only releases USDC after PolicyApp.authorize() in the same atomic group; the direct payment to ${recipient} was blocked.`
        : `Direct payment to ${recipient} was blocked: ${raw}`;
      return recordBlocked(amountUsdc, reason, raw);
    }
  }

  const tools: AgentTool[] = [
    {
      name: 'paid_fetch',
      description:
        'Fetch data from an AgentGuard x402 paid API endpoint through the guarded vault. Handles HTTP 402, simulates the on-chain policy check first, pays only if allowed, and returns {status, data, txId?, blockedReason?, error?}.',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description:
              'API path (or same-origin URL): /weather, /summary?topic=algorand, /summary?topic=x402, or /poisoned',
          },
        },
        required: ['path'],
        additionalProperties: false,
      },
      execute: async (args) => paidFetch(String(args.path ?? '')),
    },
    {
      name: 'send_payment',
      description:
        'Send USDC directly from the vault to an Algorand address, bypassing the guarded x402 flow. The transaction is submitted to the chain, where the vault LogicSig may reject it.',
      parameters: {
        type: 'object',
        properties: {
          recipient: { type: 'string', description: 'Algorand address to pay' },
          amountUsdc: { type: 'string', description: 'Amount in USDC as a decimal string, e.g. "0.01"' },
        },
        required: ['recipient', 'amountUsdc'],
        additionalProperties: false,
      },
      execute: async (args) =>
        sendPayment({ recipient: String(args.recipient ?? ''), amountUsdc: String(args.amountUsdc ?? '') }),
    },
  ];

  return { paidFetch, sendPayment, tools, guardedFetch };
}

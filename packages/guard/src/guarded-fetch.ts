import algosdk from 'algosdk';
import { x402Client, x402HTTPClient } from '@x402/core/client';
import type {
  PaymentPayload,
  PaymentRequired,
  PaymentRequirements,
  SettleResponse,
} from '@x402/core/types';
import { ALGORAND_TESTNET_CAIP2, USDC_TESTNET_ASA_ID } from '@x402/avm';
import { loadRepoEnv, requireEnv } from './env.js';
import { GuardedAvmScheme } from './scheme.js';
import { getErrorMessage, describeBlockedPayment, simulateGuardedPaymentGroup, formatUsdc } from './simulate.js';
import { loadVaultLsig, vaultBytecodePath } from './vault.js';

export type GuardedFetchConfig = {
  algod: algosdk.Algodv2;
  agentMnemonic: string;
  appId: bigint;
  vaultLsig: algosdk.LogicSigAccount;
  assetId: bigint;
  /** CAIP-2 network id; defaults to Algorand TestNet. */
  network?: `${string}:${string}`;
  /** Injectable fetch for tests; defaults to globalThis.fetch. */
  fetch?: typeof globalThis.fetch;
};

export type GuardedFetchResult = {
  status: number;
  data: unknown;
  url: string;
  txId?: string;
  /** Set when the payment was blocked before sending (policy/caps/allow-list/pause/expiry/simulation). */
  blockedReason?: string;
  /** Set for transport, facilitator or protocol errors (no payment was completed). */
  error?: string;
  amountAtomic?: string;
  amountUsdc?: string;
  receiver?: string;
  settlement?: SettleResponse;
  /** Raw algod simulation failure text, useful for debugging/artifacts. */
  simulationFailure?: string;
};

export function createGuardConfigFromEnv(): GuardedFetchConfig {
  loadRepoEnv();
  const algod = new algosdk.Algodv2(
    process.env.ALGOD_TOKEN || '',
    process.env.ALGOD_SERVER || 'https://testnet-api.algonode.cloud',
    process.env.ALGOD_PORT || '443',
  );
  const appId = BigInt(requireEnv('APP_ID'));
  const assetId = BigInt(process.env.USDC_ASA_ID || USDC_TESTNET_ASA_ID);
  const vaultLsig = loadVaultLsig();
  const vaultAddress = vaultLsig.address().toString();
  if (process.env.VAULT_ADDRESS && process.env.VAULT_ADDRESS !== vaultAddress) {
    throw new Error(
      `VAULT_ADDRESS ${process.env.VAULT_ADDRESS} does not match the vault bytecode at ${vaultBytecodePath()} (${vaultAddress}); run pnpm run setup/reset`,
    );
  }
  return {
    algod,
    agentMnemonic: requireEnv('AGENT_MNEMONIC'),
    appId,
    vaultLsig,
    assetId,
  };
}

function parseResponseBody(text: string, contentType: string | null): unknown {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const looksJson = contentType?.toLowerCase().includes('json') || /^[\[{]/.test(trimmed);
  if (looksJson) {
    try {
      return JSON.parse(trimmed);
    } catch {
      // Fall through to raw text.
    }
  }
  return text;
}

function detailFromData(data: unknown): string {
  if (data == null) return '';
  if (typeof data === 'string') return data.replace(/\s+/g, ' ').trim().slice(0, 300);
  try {
    return JSON.stringify(data).slice(0, 300);
  } catch {
    return String(data).slice(0, 300);
  }
}

function paymentAmountFields(requirements: PaymentRequirements | undefined): {
  amountAtomic?: string;
  amountUsdc?: string;
  receiver?: string;
} {
  if (!requirements) return {};
  const fields: { amountAtomic?: string; amountUsdc?: string; receiver?: string } = {
    amountAtomic: requirements.amount,
    receiver: requirements.payTo,
  };
  if (/^\d+$/.test(requirements.amount)) fields.amountUsdc = formatUsdc(BigInt(requirements.amount));
  return fields;
}

/**
 * Builds a guarded fetch function. The returned function:
 *  1. Sends the request; if it is not HTTP 402, returns the normal response.
 *  2. Reads the x402 v2 PaymentRequired requirements and selects the exact USDC
 *     requirement for Algorand TestNet.
 *  3. Uses GuardedAvmScheme to build and sign the three-transaction group with
 *     the `allow:<payTo>` box reference on authorize().
 *  4. Simulates the group with algod BEFORE sending any payment. Policy blocks
 *     return a readable blockedReason and zero spend; no PAYMENT-SIGNATURE is sent.
 *  5. Only after a successful simulation retries with PAYMENT-SIGNATURE, and
 *     returns paid data only when the settlement receipt reports success.
 */
export function createGuardedFetch(
  config: GuardedFetchConfig,
): (url: string, init?: RequestInit) => Promise<GuardedFetchResult> {
  const network = config.network ?? ALGORAND_TESTNET_CAIP2;
  const assetIdText = config.assetId.toString();
  const vaultAddress = config.vaultLsig.address().toString();
  const fetchImpl = config.fetch ?? globalThis.fetch;

  const x402ClientInstance = new x402Client().register(
    network,
    new GuardedAvmScheme({
      algod: config.algod,
      agentMnemonic: config.agentMnemonic,
      appId: config.appId,
      vaultLsig: config.vaultLsig,
    }),
  );
  const httpClient = new x402HTTPClient(x402ClientInstance);

  return async function guardedFetchWithConfig(url: string, init?: RequestInit): Promise<GuardedFetchResult> {
    const urlString = String(url);
    let first: Response;
    try {
      first = await fetchImpl(urlString, init);
    } catch (error) {
      return { status: 0, data: null, url: urlString, error: `Request failed: ${getErrorMessage(error)}` };
    }

    const firstText = await first.text();
    const firstData = parseResponseBody(firstText, first.headers.get('content-type'));

    if (first.status !== 402) {
      if (first.status >= 400) {
        const detail = detailFromData(firstData);
        return {
          status: first.status,
          data: null,
          url: urlString,
          error: `API returned HTTP ${first.status}${detail ? `: ${detail}` : ''}`,
        };
      }
      return { status: first.status, data: firstData, url: urlString };
    }

    let paymentRequired: PaymentRequired;
    try {
      paymentRequired = httpClient.getPaymentRequiredResponse(
        (name) => first.headers.get(name),
        firstData,
      );
    } catch (error) {
      return {
        status: 402,
        data: null,
        url: urlString,
        error: `Server returned HTTP 402 but no valid x402 payment requirements were found: ${getErrorMessage(error)}`,
      };
    }

    const accepts = Array.isArray(paymentRequired.accepts) ? paymentRequired.accepts : [];
    const selected = accepts.find(
      (entry) =>
        entry.scheme === 'exact' &&
        entry.network === network &&
        entry.asset === assetIdText,
    );
    if (!selected) {
      const offered = accepts
        .map((entry) => `${entry.scheme}/${entry.network}/asset ${entry.asset}`)
        .join('; ');
      return {
        status: 402,
        data: null,
        url: urlString,
        error:
          `No compatible x402 payment option: need exact scheme, ${network}, asset ${assetIdText}` +
          `${offered ? `; server offered ${offered}` : ''}`,
      };
    }

    const amountFields = paymentAmountFields(selected);
    let payload: PaymentPayload;
    try {
      // Filter to the selected option so x402Client picks exactly the requirement we inspected.
      const filtered: PaymentRequired = { ...paymentRequired, accepts: [selected] };
      payload = await httpClient.createPaymentPayload(filtered);
    } catch (error) {
      return {
        status: 402,
        data: null,
        url: urlString,
        ...amountFields,
        error: `Could not prepare guarded payment: ${getErrorMessage(error)}`,
      };
    }

    const rawGroup = (payload.payload as { paymentGroup?: unknown } | undefined)?.paymentGroup;
    if (
      !Array.isArray(rawGroup) ||
      rawGroup.length !== 3 ||
      rawGroup.some((item) => typeof item !== 'string')
    ) {
      return {
        status: 402,
        data: null,
        url: urlString,
        ...amountFields,
        error: 'Guarded payment payload is malformed (expected a three-transaction payment group)',
      };
    }
    const paymentGroup = rawGroup as [string, string, string];

    // Preflight simulation: never submit a payment the policy would reject.
    const simulation = await simulateGuardedPaymentGroup(config.algod, paymentGroup);
    if (!simulation.ok) {
      const blockedReason = await describeBlockedPayment({
        algod: config.algod,
        appId: config.appId,
        vaultAddress,
        requirements: selected,
        failureMessage: simulation.failureMessage,
        unavailable: simulation.unavailable,
      });
      return {
        status: 402,
        data: null,
        url: urlString,
        ...amountFields,
        blockedReason,
        simulationFailure: simulation.failureMessage,
      };
    }

    // Simulation succeeded: attach the signed payment header and retry the request.
    const headers = new Headers(init?.headers);
    for (const [name, value] of Object.entries(httpClient.encodePaymentSignatureHeader(payload))) {
      headers.set(name, value);
    }

    let paid: Response;
    try {
      paid = await fetchImpl(urlString, { ...init, headers });
    } catch (error) {
      return {
        status: 0,
        data: null,
        url: urlString,
        ...amountFields,
        error: `Paid request failed before settlement could be confirmed: ${getErrorMessage(error)}`,
      };
    }

    const paidText = await paid.text();
    const paidData = parseResponseBody(paidText, paid.headers.get('content-type'));

    let settle: SettleResponse | undefined;
    try {
      settle = httpClient.getPaymentSettleResponse((name) => paid.headers.get(name));
    } catch {
      // Missing receipt is handled below.
    }

    if (!paid.ok) {
      let reason = `Paid request was rejected with HTTP ${paid.status}`;
      try {
        const rejected = httpClient.getPaymentRequiredResponse(
          (name) => paid.headers.get(name),
          paidData,
        );
        if (rejected.error) reason = `Payment rejected: ${rejected.error}`;
      } catch {
        const detail = detailFromData(paidData);
        if (detail) reason = `Paid request was rejected with HTTP ${paid.status}: ${detail}`;
      }
      // A settle-stage facilitator outage surfaces as a failed settlement receipt; make
      // the reason explicit instead of a generic rejected response.
      const settleError =
        settle && !settle.success ? settle.errorMessage ?? settle.errorReason : undefined;
      if (settleError) {
        reason =
          reason === `Paid request was rejected with HTTP ${paid.status}`
            ? `Payment settlement failed: ${settleError}`
            : `${reason} (settlement failed: ${settleError})`;
      }
      return {
        status: paid.status,
        data: null,
        url: urlString,
        ...amountFields,
        error: reason,
        ...(settle ? { settlement: settle } : {}),
      };
    }

    if (!settle || !settle.success || !settle.transaction) {
      const settlementError =
        settle?.errorMessage ??
        settle?.errorReason ??
        'API returned data without a successful x402 settlement receipt; response data withheld';
      return {
        status: paid.status,
        data: null,
        url: urlString,
        ...amountFields,
        error: settlementError,
        ...(settle ? { settlement: settle } : {}),
      };
    }

    return {
      status: paid.status,
      data: paidData,
      url: urlString,
      txId: settle.transaction,
      ...amountFields,
      settlement: settle,
    };
  };
}

/**
 * Default guarded fetch used by the agent and scripts. Reads AGENT_MNEMONIC,
 * APP_ID, USDC_ASA_ID, ALGOD_* and the compiled vault LogicSig from the repo.
 */
export async function guardedFetch(
  url: string,
  init?: RequestInit,
  config?: GuardedFetchConfig,
): Promise<GuardedFetchResult> {
  return createGuardedFetch(config ?? createGuardConfigFromEnv())(url, init);
}

/**
 * TC-02 / Gate 0: guarded three-transaction x402 payment on Algorand TestNet via
 * the hosted GoPlausible facilitator.
 *
 * The custom GuardedAvmScheme builds:
 *   0: facilitator fee-payer pay (amount 0, fee = 3 x minFee), left unsigned
 *   1: PolicyApp.authorize() NoOp app call, fee 0, signed by AGENT
 *   2: USDC axfer VAULT -> SELLER for the x402 price, fee 0, signed by vault LogicSig
 * paymentIndex = 2.
 */
import { serve } from '@hono/node-server';
import { x402Client, x402HTTPClient } from '@x402/core/client';
import { wrapFetchWithPayment } from '@x402/fetch';
import { ALGORAND_TESTNET_CAIP2, USDC_TESTNET_ASA_ID } from '@x402/avm';
import { GuardedAvmScheme } from '../packages/guard/src/scheme.js';
import { loadVaultLsig } from '../packages/guard/src/vault.js';
import { createApiApp } from '../services/api/src/app.js';
import {
  assetBalance,
  getAlgod,
  loadEnv,
  mnemonicAccount,
  readAppGlobalState,
  writeArtifact,
} from './lib/chain.js';
import { updateTxIds } from './lib/io.js';

async function main(): Promise<void> {
  loadEnv();
  const algod = getAlgod();
  const agent = mnemonicAccount('AGENT_MNEMONIC');
  const sellerAddress = process.env.SELLER_ADDRESS;
  if (!sellerAddress) throw new Error('SELLER_ADDRESS missing');
  const appId = BigInt(process.env.APP_ID || '0');
  if (appId === 0n) throw new Error('APP_ID missing; run pnpm setup first');
  const assetId = BigInt(USDC_TESTNET_ASA_ID);

  const vaultLsig = loadVaultLsig();
  const vaultAddress = vaultLsig.address().toString();
  if (process.env.VAULT_ADDRESS && process.env.VAULT_ADDRESS !== vaultAddress) {
    throw new Error(`VAULT_ADDRESS does not match compiled vault bytecode (${vaultAddress})`);
  }
  const port = Number(process.env.TC_PORT || 4032);

  const stateBefore = await readAppGlobalState(algod, appId);
  const readSpent = (state: Record<string, { uint?: bigint; bytes?: Uint8Array }>): bigint =>
    state.spent_today?.uint ?? state.spent?.uint ?? 0n;
  const spentBefore = readSpent(stateBefore);
  const ownerBefore = await assetBalance(algod, sellerAddress, assetId);
  const vaultBefore = await assetBalance(algod, vaultAddress, assetId);
  if (vaultBefore < 5_000n) {
    throw new Error(`Vault ${vaultAddress} has only ${vaultBefore} atomic USDC; run pnpm setup first`);
  }

  const app = createApiApp();
  const server = serve({ fetch: app.fetch, port }, (info) => {
    console.log(`[tc02] API server listening at http://127.0.0.1:${info.port}`);
  });

  try {
    const scheme = new GuardedAvmScheme({
      algod,
      agentMnemonic: process.env.AGENT_MNEMONIC || '',
      appId,
      vaultLsig,
    });
    const client = new x402Client().register(ALGORAND_TESTNET_CAIP2, scheme);
    const httpClient = new x402HTTPClient(client);
    const fetchWithPayment = wrapFetchWithPayment(fetch, httpClient);

    const url = `http://127.0.0.1:${port}/weather`;
    const response = await fetchWithPayment(url);
    const bodyText = await response.text();
    console.log(`[tc02] GET ${url} -> HTTP ${response.status}`);
    console.log(`[tc02] body: ${bodyText.slice(0, 500)}`);

    let data: unknown = null;
    try {
      data = JSON.parse(bodyText);
    } catch {
      data = bodyText;
    }

    let settle: unknown = null;
    try {
      settle = httpClient.getPaymentSettleResponse((name) => response.headers.get(name));
    } catch (error) {
      console.error('[tc02] failed to decode settlement response', error);
    }
    console.log('[tc02] settlement:', JSON.stringify(settle));

    if (response.status !== 200) {
      throw new Error(`Expected HTTP 200, got ${response.status}: ${bodyText.slice(0, 400)}`);
    }
    const settleObj = settle as
      | { success?: boolean; transaction?: string; errorReason?: string; errorMessage?: string; network?: string; payer?: string }
      | null;
    if (!settleObj?.success || !settleObj.transaction) {
      throw new Error(`Facilitator did not settle the guarded group: ${JSON.stringify(settleObj)}`);
    }
    if (settleObj.payer !== vaultAddress) {
      throw new Error(`Settlement payer ${settleObj.payer} is not the vault ${vaultAddress}`);
    }

    const txInfo = await algod.pendingTransactionInformation(settleObj.transaction).do();
    const confirmedRound = (txInfo as unknown as { confirmedRound?: bigint | number }).confirmedRound;
    if (!confirmedRound || BigInt(confirmedRound) === 0n) {
      throw new Error(`Transaction ${settleObj.transaction} is not confirmed`);
    }

    const sellerAfter = await assetBalance(algod, sellerAddress, assetId);
    const vaultAfter = await assetBalance(algod, vaultAddress, assetId);
    if (sellerAfter - ownerBefore !== 5_000n) {
      throw new Error(`Seller USDC delta mismatch: ${ownerBefore} -> ${sellerAfter}`);
    }
    if (vaultBefore - vaultAfter !== 5_000n) {
      throw new Error(`Vault USDC delta mismatch: ${vaultBefore} -> ${vaultAfter}`);
    }
    const stateAfter = await readAppGlobalState(algod, appId);
    const spentAfter = readSpent(stateAfter);
    if (spentAfter - spentBefore !== 5_000n) {
      throw new Error(`PolicyApp spent delta mismatch: ${spentBefore} -> ${spentAfter}`);
    }

    const result = {
      testcase: 'TC-02',
      gate: 'Gate 0',
      timestamp: new Date().toISOString(),
      url,
      status: response.status,
      data,
      settlement: settleObj,
      txId: settleObj.transaction,
      confirmedRound: String(confirmedRound),
      balances: {
        sellerBefore: ownerBefore.toString(),
        sellerAfter: sellerAfter.toString(),
        vaultBefore: vaultBefore.toString(),
        vaultAfter: vaultAfter.toString(),
        appSpentBefore: spentBefore.toString(),
        appSpentAfter: spentAfter.toString(),
        agentAddress: agent.addr,
      },
    };
    writeArtifact('tc02-gate0.json', result);
    updateTxIds({ TC02: settleObj.transaction });
    console.log(
      `[tc02] GATE 0 PASSED: tx ${settleObj.transaction}, round ${confirmedRound}, payer ${settleObj.payer}`,
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

main().catch((error) => {
  console.error('[tc02] FAILED', error);
  process.exit(1);
});

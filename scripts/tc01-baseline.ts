/**
 * TC-01 (Phase 0 baseline): standard x402 flow. The API server advertises
 * GET /weather for $0.005 USDC via @x402/hono; a normal wallet (OWNER) pays with
 * the stock @x402/avm ExactAvmScheme client. Saves the settlement transaction ID.
 */
import { serve } from '@hono/node-server';
import { x402Client, x402HTTPClient } from '@x402/core/client';
import { wrapFetchWithPayment } from '@x402/fetch';
import {
  ALGORAND_TESTNET_CAIP2,
  USDC_TESTNET_ASA_ID,
  toClientAvmSigner,
} from '@x402/avm';
import { ExactAvmScheme } from '@x402/avm/exact/client';
import { createApiApp } from '../services/api/src/app.js';
import {
  assetBalance,
  getAlgod,
  loadEnv,
  mnemonicAccount,
  writeArtifact,
} from './lib/chain.js';
import { updateTxIds } from './lib/io.js';

async function main(): Promise<void> {
  loadEnv();
  const algod = getAlgod();
  const owner = mnemonicAccount('OWNER_MNEMONIC');
  const sellerAddress = process.env.SELLER_ADDRESS;
  if (!sellerAddress) throw new Error('SELLER_ADDRESS missing');
  const assetId = BigInt(USDC_TESTNET_ASA_ID);
  const port = Number(process.env.TC_PORT || 4031);

  const app = createApiApp();
  const server = serve({ fetch: app.fetch, port }, (info) => {
    console.log(`[tc01] API server listening at http://127.0.0.1:${info.port}`);
  });

  try {
    const ownerBefore = await assetBalance(algod, owner.addr, assetId);
    const sellerBefore = await assetBalance(algod, sellerAddress, assetId);
    if (ownerBefore < 5_000n) {
      throw new Error(`Owner ${owner.addr} has only ${ownerBefore} atomic USDC; needs TestNet USDC + opt-in`);
    }
    console.log(`[tc01] balances before: owner=${ownerBefore} seller=${sellerBefore}`);

    // Stock @x402/avm client pays from the owner's own wallet.
    const signer = toClientAvmSigner(Buffer.from(owner.sk).toString('base64'));
    const scheme = new ExactAvmScheme(signer, {
      algodUrl: process.env.ALGOD_SERVER,
      algodToken: process.env.ALGOD_TOKEN || '',
    });
    const client = new x402Client().register(ALGORAND_TESTNET_CAIP2, scheme);
    const httpClient = new x402HTTPClient(client);
    const fetchWithPayment = wrapFetchWithPayment(fetch, httpClient);

    const url = `http://127.0.0.1:${port}/weather`;
    const response = await fetchWithPayment(url);
    const bodyText = await response.text();
    console.log(`[tc01] GET ${url} -> HTTP ${response.status}`);
    console.log(`[tc01] body: ${bodyText.slice(0, 500)}`);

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
      console.error('[tc01] failed to decode settlement response', error);
    }
    const rawPaymentResponse = response.headers.get('payment-response');
    console.log('[tc01] settlement:', JSON.stringify(settle));
    console.log('[tc01] raw payment-response header:', rawPaymentResponse?.slice(0, 200));

    if (response.status !== 200) throw new Error(`Expected HTTP 200, got ${response.status}: ${bodyText.slice(0, 300)}`);
    const settleObj = settle as { success?: boolean; transaction?: string; errorReason?: string; errorMessage?: string } | null;
    if (!settleObj?.success || !settleObj.transaction) {
      throw new Error(`Payment did not settle: ${JSON.stringify(settleObj)}`);
    }

    const txInfo = await algod.pendingTransactionInformation(settleObj.transaction).do();
    const confirmedRound = (txInfo as unknown as { confirmedRound?: bigint | number }).confirmedRound;
    if (!confirmedRound || BigInt(confirmedRound) === 0n) {
      throw new Error(`Transaction ${settleObj.transaction} is not confirmed yet`);
    }

    const ownerAfter = await assetBalance(algod, owner.addr, assetId);
    const sellerAfter = await assetBalance(algod, sellerAddress, assetId);
    if (ownerBefore - ownerAfter !== 5_000n) {
      throw new Error(`Owner USDC delta mismatch: ${ownerBefore} -> ${ownerAfter}`);
    }
    if (sellerAfter - sellerBefore !== 5_000n) {
      throw new Error(`Seller USDC delta mismatch: ${sellerBefore} -> ${sellerAfter}`);
    }

    const result = {
      testcase: 'TC-01',
      timestamp: new Date().toISOString(),
      url,
      status: response.status,
      data,
      settlement: settleObj,
      txId: settleObj.transaction,
      confirmedRound: String(confirmedRound),
      balances: {
        ownerBefore: ownerBefore.toString(),
        ownerAfter: ownerAfter.toString(),
        sellerBefore: sellerBefore.toString(),
        sellerAfter: sellerAfter.toString(),
      },
    };
    writeArtifact('tc01-baseline.json', result);
    updateTxIds({ TC01: settleObj.transaction });
    console.log(`[tc01] PASSED: tx ${settleObj.transaction}, round ${confirmedRound}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

main().catch((error) => {
  console.error('[tc01] FAILED', error);
  process.exit(1);
});

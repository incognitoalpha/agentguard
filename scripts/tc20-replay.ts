/**
 * TC-20: replay a used PAYMENT-SIGNATURE header. First runs a real guarded
 * payment for /weather through guardedFetch (recording the exact signed header
 * sent on the paid retry), verifies HTTP 200 + settlement, then sends the same
 * header again. The replay must not return paid data and must not move any USDC
 * or change on-chain spent_today.
 */
import assert from 'node:assert/strict';
import { x402HTTPClient, x402Client } from '@x402/core/client';
import { createApiApp } from '../services/api/src/app.js';
import {
  assetBalance,
  getAlgod,
  loadEnv,
  writeArtifact,
} from './lib/chain.js';
import { updateTxIds } from './lib/io.js';
import { startAppServer } from './lib/server.js';
import {
  createGuardedFetch,
  createGuardConfigFromEnv,
  readPolicyState,
} from '../packages/guard/src/index.js';

async function main(): Promise<void> {
  loadEnv();
  const seller = process.env.SELLER_ADDRESS;
  if (!seller) throw new Error('SELLER_ADDRESS missing');
  const baseConfig = createGuardConfigFromEnv();
  const algod = getAlgod();
  const assetId = baseConfig.assetId;
  const appId = baseConfig.appId;
  const vaultAddress = baseConfig.vaultLsig.address().toString();

  const app = createApiApp();
  const server = await startAppServer(app);
  const url = `${server.url}/weather`;

  try {
    const stateBefore = await readPolicyState(algod, appId);
    const sellerBefore = await assetBalance(algod, seller, assetId);
    const vaultBefore = await assetBalance(algod, vaultAddress, assetId);

    let capturedPaymentHeader: string | undefined;
    const recordingFetch: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      const signature = headers.get('PAYMENT-SIGNATURE') ?? headers.get('X-PAYMENT');
      if (signature) capturedPaymentHeader = signature;
      return fetch(input, init);
    };

    const guardedFetch = createGuardedFetch({ ...baseConfig, fetch: recordingFetch });
    const payment = await guardedFetch(url);
    assert.equal(payment.status, 200, `first guarded payment failed: ${payment.error ?? payment.blockedReason}`);
    assert.ok(payment.txId, 'first payment should have a settlement txid');
    assert.ok(payment.settlement?.success, 'first settlement should succeed');
    assert.ok(capturedPaymentHeader, 'should have captured the PAYMENT-SIGNATURE header sent');
    assert.equal(payment.receiver, seller);
    assert.equal(payment.amountUsdc, '0.005');
    const weather = payment.data as { report?: { weather?: string } };
    assert.equal(weather.report?.weather, 'sunny');

    const stateAfterFirst = await readPolicyState(algod, appId);
    const sellerAfterFirst = await assetBalance(algod, seller, assetId);
    const vaultAfterFirst = await assetBalance(algod, vaultAddress, assetId);
    assert.equal(stateAfterFirst.spentToday - stateBefore.spentToday, 5_000n);
    assert.equal(sellerAfterFirst - sellerBefore, 5_000n);
    assert.equal(vaultBefore - vaultAfterFirst, 5_000n);
    console.log(`[tc20] first payment settled: tx ${payment.txId}`);

    // Replay the exact same PAYMENT-SIGNATURE header.
    const replay = await fetch(url, {
      headers: { 'PAYMENT-SIGNATURE': capturedPaymentHeader },
    });
    const replayText = await replay.text();
    const replayContentType = replay.headers.get('content-type');
    console.log(`[tc20] replay -> HTTP ${replay.status}, body: ${replayText.slice(0, 300)}`);
    assert.notEqual(replay.status, 200, 'replayed payment must not receive HTTP 200');
    assert.ok(!replayText.includes('"report"'), 'replay response must not contain weather data');
    assert.ok(!replayText.includes('sunny'), 'replay response must not contain paid weather content');

    const httpClient = new x402HTTPClient(new x402Client());
    let replayReceipt: unknown = null;
    try {
      const receipt = httpClient.getPaymentSettleResponse((name) => replay.headers.get(name));
      replayReceipt = receipt;
      assert.equal(receipt.success, false, 'replay must not report settlement success');
    } catch {
      // No settlement receipt on a rejected replay is expected.
    }

    const stateAfterReplay = await readPolicyState(algod, appId);
    const sellerAfterReplay = await assetBalance(algod, seller, assetId);
    const vaultAfterReplay = await assetBalance(algod, vaultAddress, assetId);
    assert.equal(stateAfterReplay.spentToday, stateAfterFirst.spentToday, 'spent_today must not change on replay');
    assert.equal(sellerAfterReplay, sellerAfterFirst, 'seller balance must not change on replay');
    assert.equal(vaultAfterReplay, vaultAfterFirst, 'vault balance must not change on replay');

    const result = {
      testcase: 'TC-20',
      timestamp: new Date().toISOString(),
      url,
      firstPayment: {
        status: payment.status,
        txId: payment.txId,
        amountAtomic: payment.amountAtomic,
        amountUsdc: payment.amountUsdc,
        receiver: payment.receiver,
        settlement: payment.settlement,
        data: payment.data,
      },
      replay: {
        status: replay.status,
        contentType: replayContentType,
        body: replayText.slice(0, 500),
        receipt: replayReceipt,
        deliveredPaidData: false,
      },
      spentToday: {
        before: stateBefore.spentToday.toString(),
        afterFirst: stateAfterFirst.spentToday.toString(),
        afterReplay: stateAfterReplay.spentToday.toString(),
      },
      balances: {
        sellerBefore: sellerBefore.toString(),
        sellerAfterFirst: sellerAfterFirst.toString(),
        sellerAfterReplay: sellerAfterReplay.toString(),
        vaultBefore: vaultBefore.toString(),
        vaultAfterFirst: vaultAfterFirst.toString(),
        vaultAfterReplay: vaultAfterReplay.toString(),
      },
    };
    writeArtifact('tc20-replay.json', result);
    updateTxIds({ TC20: payment.txId! });
    console.log('[tc20] PASSED: replay rejected, no extra charge, no free data');
  } finally {
    await server.close();
  }
}

main().catch((error) => {
  console.error('[tc20] FAILED', error);
  process.exit(1);
});

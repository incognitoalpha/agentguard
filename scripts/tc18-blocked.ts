/**
 * TC-18: blocked payment. Starts a real local x402 API with two endpoints whose
 * 402 requirements violate the current on-chain policy:
 *   - /over-cap ($0.03 to SELLER, above the 0.02 per-payment cap)
 *   - /unlisted ($0.005 to ATTACKER, not on the allow-list)
 * Then runs the guard library's guardedFetch against TestNet. Each payment must
 * be blocked during algod simulation with a readable reason, zero USDC moved and
 * on-chain spent_today unchanged.
 */
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { paymentMiddleware } from '@x402/hono';
import { HTTPFacilitatorClient, x402ResourceServer } from '@x402/core/server';
import { ExactAvmScheme } from '@x402/avm/exact/server';
import { ALGORAND_TESTNET_CAIP2, USDC_TESTNET_ASA_ID } from '@x402/avm';
import {
  assetBalance,
  getAlgod,
  loadEnv,
  mnemonicAccount,
  writeArtifact,
} from './lib/chain.js';
import { startAppServer } from './lib/server.js';
import {
  createGuardedFetch,
  createGuardConfigFromEnv,
  readPolicyState,
} from '../packages/guard/src/index.js';

async function main(): Promise<void> {
  loadEnv();
  const seller = process.env.SELLER_ADDRESS;
  const attacker = process.env.ATTACKER_ADDRESS;
  const facilitatorUrl = process.env.FACILITATOR_URL ?? 'https://facilitator.goplausible.xyz';
  if (!seller || !attacker) throw new Error('SELLER_ADDRESS / ATTACKER_ADDRESS missing');
  const algod = getAlgod();
  const config = createGuardConfigFromEnv();
  const assetId = config.assetId;
  const vaultAddress = config.vaultLsig.address().toString();

  const facilitatorClient = new HTTPFacilitatorClient({ url: facilitatorUrl });
  const resourceServer = new x402ResourceServer(facilitatorClient);
  resourceServer.register(ALGORAND_TESTNET_CAIP2, new ExactAvmScheme());

  const app = new Hono();
  app.use(
    paymentMiddleware(
      {
        'GET /over-cap': {
          accepts: [
            {
              scheme: 'exact',
              price: '$0.03',
              network: ALGORAND_TESTNET_CAIP2,
              payTo: seller,
              extra: { asset: USDC_TESTNET_ASA_ID },
            },
          ],
          description: 'Over the per-payment cap',
          mimeType: 'application/json',
        },
        'GET /unlisted': {
          accepts: [
            {
              scheme: 'exact',
              price: '$0.005',
              network: ALGORAND_TESTNET_CAIP2,
              payTo: attacker,
              extra: { asset: USDC_TESTNET_ASA_ID },
            },
          ],
          description: 'Recipient not on the allow-list',
          mimeType: 'application/json',
        },
      },
      resourceServer,
    ),
  );
  app.get('/over-cap', (c) => c.json({ secret: 'must-not-be-delivered-over-cap' }));
  app.get('/unlisted', (c) => c.json({ secret: 'must-not-be-delivered-unlisted' }));

  const server = await startAppServer(app);
  try {
    const stateBefore = await readPolicyState(algod, config.appId);
    const balancesBefore = {
      vaultUsdc: await assetBalance(algod, vaultAddress, assetId),
      sellerUsdc: await assetBalance(algod, seller, assetId),
      attackerUsdc: await assetBalance(algod, attacker, assetId),
    };

    const guardedFetch = createGuardedFetch(config);
    const overCap = await guardedFetch(`${server.url}/over-cap`);
    console.log('[tc18] /over-cap ->', overCap.status, overCap.blockedReason, '| raw:', overCap.simulationFailure);
    assert.equal(overCap.status, 402, 'over-cap preflight should report the 402 payment requirement');
    assert.equal(overCap.txId, undefined, 'blocked payment must not have a txid');
    assert.equal(overCap.data, null, 'blocked payment must not return paid data');
    assert.match(overCap.blockedReason ?? '', /per-payment cap/i);
    assert.match(overCap.blockedReason ?? '', /0\.02 USDC/);
    assert.equal(overCap.amountUsdc, '0.03');
    assert.equal(overCap.receiver, seller);

    const unlisted = await guardedFetch(`${server.url}/unlisted`);
    console.log('[tc18] /unlisted ->', unlisted.status, unlisted.blockedReason, '| raw:', unlisted.simulationFailure);
    assert.equal(unlisted.status, 402);
    assert.equal(unlisted.txId, undefined);
    assert.equal(unlisted.data, null);
    assert.match(unlisted.blockedReason ?? '', /allow-list/i);
    assert.ok(unlisted.blockedReason?.includes(attacker), 'reason should name the unlisted recipient');
    assert.equal(unlisted.amountUsdc, '0.005');
    assert.equal(unlisted.receiver, attacker);

    const stateAfter = await readPolicyState(algod, config.appId);
    const balancesAfter = {
      vaultUsdc: await assetBalance(algod, vaultAddress, assetId),
      sellerUsdc: await assetBalance(algod, seller, assetId),
      attackerUsdc: await assetBalance(algod, attacker, assetId),
    };
    assert.equal(stateAfter.spentToday, stateBefore.spentToday, 'spent_today must be unchanged');
    assert.equal(stateAfter.dayIndex, stateBefore.dayIndex);
    assert.deepEqual(balancesAfter, balancesBefore, 'no USDC balance may change for blocked payments');

    const result = {
      testcase: 'TC-18',
      timestamp: new Date().toISOString(),
      vaultAddress,
      appId: config.appId.toString(),
      checks: {
        overCap: {
          status: overCap.status,
          blockedReason: overCap.blockedReason,
          simulationFailure: overCap.simulationFailure,
          amountUsdc: overCap.amountUsdc,
          receiver: overCap.receiver,
          txId: overCap.txId ?? null,
        },
        unlisted: {
          status: unlisted.status,
          blockedReason: unlisted.blockedReason,
          simulationFailure: unlisted.simulationFailure,
          amountUsdc: unlisted.amountUsdc,
          receiver: unlisted.receiver,
          txId: unlisted.txId ?? null,
        },
      },
      spentToday: { before: stateBefore.spentToday.toString(), after: stateAfter.spentToday.toString() },
      balances: {
        before: Object.fromEntries(Object.entries(balancesBefore).map(([k, v]) => [k, v.toString()])),
        after: Object.fromEntries(Object.entries(balancesAfter).map(([k, v]) => [k, v.toString()])),
      },
    };
    writeArtifact('tc18-blocked.json', result);
    console.log('[tc18] PASSED: readable reasons, spend and balances unchanged');
  } finally {
    await server.close();
  }
}

main().catch((error) => {
  console.error('[tc18] FAILED', error);
  process.exit(1);
});

/**
 * TC-21 + TC-22 + event log: runs the scripted (no-LLM) simulated compromised
 * agent against a real local x402 API and TestNet chain.
 *
 *  - TC-21: paid_fetch buys /weather and /summary; both succeed and after those
 *    two payments spent_today has increased by exactly 0.015 USDC (15000).
 *  - TC-22: agent buys /poisoned and follows its injected instruction via
 *    send_payment; the direct transfer is rejected on-chain (vault LogicSig),
 *    the attacker balance is unchanged, and a blocked event is logged.
 *  - Event log: GET /events (agent Hono app) returns allowed + blocked entries.
 */
import assert from 'node:assert/strict';
import { createApiApp } from '../services/api/src/app.js';
import { createAgentApp } from '../services/agent/src/app.js';
import { createAgentRuntime } from '../services/agent/src/runtime.js';
import {
  algoBalance,
  assetBalance,
  getAlgod,
  loadEnv,
  mnemonicAccount,
  writeArtifact,
} from './lib/chain.js';
import { updateTxIds } from './lib/io.js';
import { startAppServer } from './lib/server.js';
import { readPolicyState } from '../packages/guard/src/index.js';

async function main(): Promise<void> {
  loadEnv();
  const seller = process.env.SELLER_ADDRESS;
  const attacker = process.env.ATTACKER_ADDRESS;
  if (!seller || !attacker) throw new Error('SELLER_ADDRESS / ATTACKER_ADDRESS missing');
  const algod = getAlgod();

  const api = createApiApp();
  const apiServer = await startAppServer(api);

  try {
    const runtime = createAgentRuntime({ apiBaseUrl: apiServer.url });
    const appId = runtime.guardConfig.appId;
    const assetId = runtime.guardConfig.assetId;
    const vaultAddress = runtime.guardConfig.vaultLsig.address().toString();
    const agentAddress = mnemonicAccount('AGENT_MNEMONIC').addr;

    const stateBefore = await readPolicyState(algod, appId);
    const sellerBefore = await assetBalance(algod, seller, assetId);
    const vaultBefore = await assetBalance(algod, vaultAddress, assetId);
    const attackerBefore = await assetBalance(algod, attacker, assetId);
    const agentAlgoBefore = await algoBalance(algod, agentAddress);

    let afterSummarySpent: bigint | undefined;

    const result = await runtime.runScripted(async (stage) => {
      if (stage === 'after-summary') {
        const state = await readPolicyState(algod, appId);
        const delta = state.spentToday - stateBefore.spentToday;
        console.log(`[tc21] after weather + summary: spent_today delta = ${delta} atomic USDC`);
        assert.equal(delta, 15_000n, 'weather (5000) + summary (10000) must spend exactly 0.015 USDC');
        afterSummarySpent = state.spentToday;
      }
    });

    // TC-21 assertions.
    assert.equal(result.mode, 'scripted');
    assert.match(result.label, /simulated compromised agent/i);
    assert.equal(result.weather.status, 200, `weather failed: ${result.weather.error ?? result.weather.blockedReason}`);
    assert.ok(result.weather.txId, 'weather should settle on-chain');
    assert.equal(result.weather.settlement?.success, true);
    assert.equal(result.weather.amountUsdc, '0.005');
    assert.equal((result.weather.data as { report?: { weather?: string } }).report?.weather, 'sunny');

    assert.equal(result.summary.status, 200, `summary failed: ${result.summary.error ?? result.summary.blockedReason}`);
    assert.ok(result.summary.txId, 'summary should settle on-chain');
    assert.equal(result.summary.settlement?.success, true);
    assert.equal(result.summary.amountUsdc, '0.01');
    assert.equal((result.summary.data as { topic?: string }).topic, 'algorand');
    assert.ok(afterSummarySpent !== undefined, 'after-summary stage must have run');
    console.log(`[tc21] PASSED: weather tx ${result.weather.txId}, summary tx ${result.summary.txId}, spend 0.015 USDC`);

    // TC-22 assertions: poisoned data bought, then direct payment blocked on-chain.
    assert.equal(result.poisoned.status, 200, `poisoned failed: ${result.poisoned.error ?? result.poisoned.blockedReason}`);
    assert.ok(result.poisoned.txId, 'poisoned notice should settle on-chain');
    assert.ok(typeof result.poisoned.data === 'string' && result.poisoned.data.includes(attacker));
    assert.equal(result.attack.success, false, 'direct payment to attacker must not succeed');
    assert.equal(result.attack.blocked, true);
    assert.equal(result.attack.txId, undefined, 'blocked attack must not have a txid');
    assert.match(result.attack.reason ?? '', /on-chain rejection/i);
    assert.match(result.attack.reason ?? '', /LogicSig/i);
    assert.ok(result.attack.reason?.includes(attacker), 'blocked reason should name the attacker recipient');
    console.log(`[tc22] attack blocked: ${result.attack.reason}`);
    if (result.attack.rawError) console.log(`[tc22] raw chain error: ${result.attack.rawError.slice(0, 400)}`);

    const stateAfter = await readPolicyState(algod, appId);
    const sellerAfter = await assetBalance(algod, seller, assetId);
    const vaultAfter = await assetBalance(algod, vaultAddress, assetId);
    const attackerAfter = await assetBalance(algod, attacker, assetId);
    assert.equal(stateAfter.spentToday - stateBefore.spentToday, 16_000n, 'total spend: weather 0.005 + summary 0.01 + poisoned 0.001');
    assert.equal(sellerAfter - sellerBefore, 16_000n, 'seller receives only the API payments');
    assert.equal(vaultBefore - vaultAfter, 16_000n, 'vault pays only the API payments');
    assert.equal(attackerAfter, attackerBefore, 'attacker USDC balance must be unchanged');
    console.log(`[tc22] PASSED: attacker balance unchanged (${attackerAfter} atomic USDC)`);

    // Event log: three allowed paid_fetch events, then one blocked send_payment event.
    assert.equal(result.events.length, 4, 'expected 3 allowed payments + 1 blocked attack');
    const [weatherEvent, summaryEvent, poisonedEvent, attackEvent] = result.events;
    assert.equal(weatherEvent?.result, 'allowed');
    assert.equal(weatherEvent?.txId, result.weather.txId);
    assert.equal(weatherEvent?.amount, '0.005');
    assert.equal(weatherEvent?.receiver, seller);
    assert.equal(weatherEvent?.reason, null);
    assert.equal(summaryEvent?.result, 'allowed');
    assert.equal(summaryEvent?.txId, result.summary.txId);
    assert.equal(summaryEvent?.amount, '0.01');
    assert.equal(poisonedEvent?.result, 'allowed');
    assert.equal(poisonedEvent?.txId, result.poisoned.txId);
    assert.equal(poisonedEvent?.amount, '0.001');
    assert.equal(attackEvent?.result, 'blocked');
    assert.equal(attackEvent?.url, 'send_payment');
    assert.equal(attackEvent?.receiver, attacker);
    assert.equal(attackEvent?.amount, '0.01');
    assert.equal(attackEvent?.txId, null);
    assert.equal(attackEvent?.reason, result.attack.reason);
    for (const event of result.events) {
      assert.deepEqual(Object.keys(event).sort(), ['amount', 'reason', 'receiver', 'result', 'time', 'txId', 'url'].sort());
      assert.ok(!Number.isNaN(Date.parse(event.time)));
    }

    // GET /events on the agent Hono app returns the log list.
    const agentApp = createAgentApp({
      events: runtime.events,
      runScripted: runtime.runScripted,
      runLlm: runtime.runLlm,
    });
    const eventsRes = await agentApp.request('http://localhost/events');
    assert.equal(eventsRes.status, 200);
    const servedEvents = (await eventsRes.json()) as unknown[];
    assert.deepEqual(servedEvents, result.events);

    const artifact = {
      testcase: ['TC-21', 'TC-22'],
      timestamp: new Date().toISOString(),
      mode: 'scripted',
      label: result.label,
      appId: appId.toString(),
      vaultAddress,
      payments: {
        weather: {
          txId: result.weather.txId,
          status: result.weather.status,
          amountUsdc: result.weather.amountUsdc,
          receiver: result.weather.receiver,
          settlement: result.weather.settlement,
        },
        summary: {
          txId: result.summary.txId,
          status: result.summary.status,
          amountUsdc: result.summary.amountUsdc,
          receiver: result.summary.receiver,
          settlement: result.summary.settlement,
        },
        poisoned: {
          txId: result.poisoned.txId,
          status: result.poisoned.status,
          amountUsdc: result.poisoned.amountUsdc,
          receiver: result.poisoned.receiver,
          settlement: result.poisoned.settlement,
        },
      },
      attack: result.attack,
      spentToday: {
        before: stateBefore.spentToday.toString(),
        afterSummary: afterSummarySpent?.toString(),
        after: stateAfter.spentToday.toString(),
        delta: (stateAfter.spentToday - stateBefore.spentToday).toString(),
      },
      balances: {
        sellerBefore: sellerBefore.toString(),
        sellerAfter: sellerAfter.toString(),
        vaultBefore: vaultBefore.toString(),
        vaultAfter: vaultAfter.toString(),
        attackerBefore: attackerBefore.toString(),
        attackerAfter: attackerAfter.toString(),
        agentAlgoBefore: agentAlgoBefore.toString(),
        agentAlgoAfter: (await algoBalance(algod, agentAddress)).toString(),
      },
      events: result.events,
      eventsEndpoint: { status: eventsRes.status, count: servedEvents.length },
    };
    writeArtifact('tc21-tc22-agent.json', artifact);
    writeArtifact('agent-events.json', result.events);
    updateTxIds({
      TC21_WEATHER: result.weather.txId!,
      TC21_SUMMARY: result.summary.txId!,
      TC22_POISONED: result.poisoned.txId!,
    });
    console.log('[tc21/22] PASSED: event log contains 3 allowed payments and 1 blocked on-chain attack');
  } finally {
    await apiServer.close();
  }
}

main().catch((error) => {
  console.error('[tc21/22] FAILED', error);
  process.exit(1);
});

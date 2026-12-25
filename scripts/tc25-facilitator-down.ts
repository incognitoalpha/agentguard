/**
 * TC-25: facilitator unreachable → clear error, no data, no charge.
 *
 * Three real TestNet-algod scenarios against the real Hono API and guardedFetch
 * (no policy block is involved; the payment must fail at the facilitator layer):
 *
 *   A. Cold start: the API is created with a facilitator URL on a closed port.
 *      The first paid request fails before any 402/payment; the agent gets a
 *      clear HTTP 503 error, no data, no txid, and spent_today/balances are
 *      unchanged.
 *
 *   B. Facilitator goes down before the agent pays (verify failure): the API
 *      initializes while a local pass-through proxy fronts the real facilitator
 *      (one unpaid request warms it and gets a 402). The proxy is then shut
 *      down, so the agent's payment retry reaches a dead facilitator at verify
 *      time. The agent gets an error, no data and no txid; nothing is charged.
 *
 *   C. Facilitator goes down between verify and settle (settlement failure):
 *      the proxy forwards /supported and /verify to the real facilitator but
 *      drops the connection on /settle. The handler's paid data must be
 *      withheld (response body replaced by the x402 failure), the agent gets an
 *      error with no data/txid, and no USDC/ALGO moves.
 *
 * No positive payment is made in this test. Usage: pnpm run tc25
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import algosdk from 'algosdk';
import { ALGORAND_TESTNET_CAIP2 } from '@x402/avm';
import { createApiApp } from '../services/api/src/app.js';
import {
  algoBalance,
  assetBalance,
  getAlgod,
  loadEnv,
  writeArtifact,
} from './lib/chain.js';
import { startAppServer } from './lib/server.js';
import {
  createGuardConfigFromEnv,
  createGuardedFetch,
  formatUsdc,
  readPolicyState,
} from '../packages/guard/src/index.js';

type ProxyMode = 'pass' | 'drop-settle';

type ProxyRequest = {
  method: string;
  path: string;
  mode: ProxyMode;
  outcome: string;
};

type FacilitatorProxy = {
  url: string;
  target: string;
  requests: ProxyRequest[];
  setMode: (mode: ProxyMode) => void;
  close: () => Promise<void>;
};

type Snapshot = {
  vaultUsdc: bigint;
  ownerUsdc: bigint;
  sellerUsdc: bigint;
  attackerUsdc: bigint;
  vaultAlgo: bigint;
  ownerAlgo: bigint;
  sellerAlgo: bigint;
  attackerAlgo: bigint;
  agentAlgo: bigint;
};

type ProbeResult = {
  status: number;
  txId: string | null;
  data: unknown;
  settlement: unknown;
  blockedReason: string | null;
  error: string | null;
  amountAtomic: string | null;
  amountUsdc: string | null;
  receiver: string | null;
  simulationFailure: string | null;
};

async function reserveClosedPort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('Could not reserve a port'));
        return;
      }
      const { port } = address;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

async function startFacilitatorProxy(targetBase: string): Promise<FacilitatorProxy> {
  const target = new URL(targetBase);
  const requests: ProxyRequest[] = [];
  let mode: ProxyMode = 'pass';

  const server = http.createServer(async (req, res) => {
    const path = req.url ?? '/';
    const currentMode = mode;
    const record = (outcome: string) => {
      requests.push({ method: req.method ?? 'GET', path, mode: currentMode, outcome });
    };

    // Scenario C: simulate the facilitator becoming unreachable mid-payment.
    if (currentMode === 'drop-settle' && path.toLowerCase().includes('settle')) {
      record('connection-dropped');
      req.socket.destroy();
      return;
    }

    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(req.headers)) {
        if (typeof value !== 'string') continue;
        if (['host', 'connection', 'content-length', 'accept-encoding', 'transfer-encoding'].includes(key)) {
          continue;
        }
        headers[key] = value;
      }
      headers.host = target.host;
      const upstream = await fetch(new URL(path, target), {
        method: req.method,
        headers,
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : Buffer.concat(chunks),
      });
      record(String(upstream.status));
      res.statusCode = upstream.status;
      upstream.headers.forEach((value, key) => {
        if (['content-encoding', 'content-length', 'transfer-encoding', 'connection'].includes(key)) return;
        res.setHeader(key, value);
      });
      const body = Buffer.from(await upstream.arrayBuffer());
      res.setHeader('content-length', String(body.length));
      res.end(body);
    } catch (error) {
      const detail = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').slice(0, 120);
      record(`proxy-error:${detail}`);
      if (!res.headersSent) res.statusCode = 502;
      res.end(JSON.stringify({ error: 'proxy upstream failed' }));
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Proxy did not bind to a TCP port');

  return {
    url: `http://127.0.0.1:${address.port}`,
    target: targetBase,
    requests,
    setMode: (next) => {
      mode = next;
    },
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

function serializeState(state: Awaited<ReturnType<typeof readPolicyState>>): Record<string, unknown> {
  return {
    owner: state.owner,
    agent: state.agent,
    vault: state.vault,
    assetId: state.assetId.toString(),
    perTxCap: state.perTxCap.toString(),
    dailyCap: state.dailyCap.toString(),
    spentToday: state.spentToday.toString(),
    dayIndex: state.dayIndex.toString(),
    expiryTs: state.expiryTs.toString(),
    paused: state.paused,
  };
}

function serializeSnapshot(snapshot: Snapshot): Record<string, string> {
  return Object.fromEntries(
    Object.entries(snapshot).map(([key, value]) => [key, (value as bigint).toString()]),
  );
}

function probeOf(result: Awaited<ReturnType<ReturnType<typeof createGuardedFetch>>>): ProbeResult {
  return {
    status: result.status,
    txId: result.txId ?? null,
    data: result.data ?? null,
    settlement: result.settlement ?? null,
    blockedReason: result.blockedReason ?? null,
    error: result.error ?? null,
    amountAtomic: result.amountAtomic ?? null,
    amountUsdc: result.amountUsdc ?? null,
    receiver: result.receiver ?? null,
    simulationFailure: result.simulationFailure ?? null,
  };
}

async function main(): Promise<void> {
  loadEnv();
  const algod = getAlgod();
  const config = createGuardConfigFromEnv();
  const appId = config.appId;
  const assetId = config.assetId;
  const vaultAddress = config.vaultLsig.address().toString();
  const owner = process.env.OWNER_ADDRESS;
  const seller = process.env.SELLER_ADDRESS;
  const attacker = process.env.ATTACKER_ADDRESS;
  const agent = process.env.AGENT_ADDRESS;
  if (!owner || !seller || !attacker || !agent) {
    throw new Error('OWNER_ADDRESS / SELLER_ADDRESS / ATTACKER_ADDRESS / AGENT_ADDRESS missing from .env');
  }
  const facilitatorUrl = process.env.FACILITATOR_URL ?? 'https://facilitator.goplausible.xyz';

  const snapshot = async (): Promise<Snapshot> => ({
    vaultUsdc: await assetBalance(algod, vaultAddress, assetId),
    ownerUsdc: await assetBalance(algod, owner, assetId),
    sellerUsdc: await assetBalance(algod, seller, assetId),
    attackerUsdc: await assetBalance(algod, attacker, assetId),
    vaultAlgo: await algoBalance(algod, vaultAddress),
    ownerAlgo: await algoBalance(algod, owner),
    sellerAlgo: await algoBalance(algod, seller),
    attackerAlgo: await algoBalance(algod, attacker),
    agentAlgo: await algoBalance(algod, agent),
  });

  const before = await readPolicyState(algod, appId);
  const balancesBefore = await snapshot();
  assert.equal(before.vault, vaultAddress, 'compiled vault does not match registered vault');
  const spentBefore = before.spentToday;
  const guarded = createGuardedFetch(config);
  console.log(
    `[tc25] baseline: spent_today=${spentBefore} (${formatUsdc(spentBefore)} USDC), vault=${balancesBefore.vaultUsdc} atomic USDC / ${balancesBefore.vaultAlgo} microALGO`,
  );

  const assertUnchanged = async (label: string): Promise<void> => {
    const stateNow = await readPolicyState(algod, appId);
    const balancesNow = await snapshot();
    assert.deepEqual(serializeState(stateNow), serializeState(before), `${label}: policy state changed`);
    assert.equal(stateNow.spentToday, spentBefore, `${label}: spent_today changed`);
    assert.deepEqual(
      serializeSnapshot(balancesNow),
      serializeSnapshot(balancesBefore),
      `${label}: a balance changed — a failed payment must not move funds`,
    );
  };

  const assertFailureShape = (
    label: string,
    probe: ProbeResult,
    options?: { allowFailedSettlement?: boolean },
  ): void => {
    assert.equal(probe.data, null, `${label}: must not return data`);
    assert.equal(probe.txId, null, `${label}: must not report a txid`);
    if (options?.allowFailedSettlement) {
      // A settle-stage outage may surface a failed settlement receipt (success=false, no transaction).
      const settlement = probe.settlement as { success?: boolean; transaction?: string } | null;
      assert.ok(
        settlement === null || (settlement.success === false && !settlement.transaction),
        `${label}: must not report a successful settlement`,
      );
    } else {
      assert.equal(probe.settlement, null, `${label}: must not report a settlement receipt`);
    }
    assert.equal(probe.blockedReason, null, `${label}: this is a facilitator failure, not a policy block`);
    assert.ok(probe.error && probe.error.length > 0, `${label}: must surface an error message`);
  };

  // -------------------------------------------------------------------------
  // A. Cold start with an unreachable facilitator.
  // -------------------------------------------------------------------------
  const deadPort = await reserveClosedPort();
  const coldFacilitatorUrl = `http://127.0.0.1:${deadPort}`;
  const coldApi = await startAppServer(createApiApp({ facilitatorUrl: coldFacilitatorUrl }));
  let scenarioA: Record<string, unknown>;
  try {
    const result = await guarded(`${coldApi.url}/weather`);
    const probe = probeOf(result);
    assert.equal(probe.status, 503, 'cold-start facilitator failure should be a clear 503');
    assertFailureShape('cold start', probe);
    assert.match(probe.error ?? '', /HTTP 503/);
    assert.match(probe.error ?? '', /facilitator unavailable/i);
    await assertUnchanged('cold start');
    scenarioA = {
      apiUrl: coldApi.url,
      facilitatorUrl: coldFacilitatorUrl,
      request: { method: 'GET', url: `${coldApi.url}/weather`, priceUsdc: '0.005' },
      result: probe,
      chainUnchanged: true,
    };
    console.log(`[tc25] ✓ A. facilitator down at API start: HTTP ${probe.status} — ${probe.error}`);
  } finally {
    await coldApi.close();
  }

  // -------------------------------------------------------------------------
  // B. Facilitator reachable at warm-up, then down before the agent pays.
  // -------------------------------------------------------------------------
  const proxyB = await startFacilitatorProxy(facilitatorUrl);
  const apiB = await startAppServer(createApiApp({ facilitatorUrl: proxyB.url }));
  let scenarioB: Record<string, unknown>;
  try {
    const warm = await fetch(`${apiB.url}/weather`);
    const warmBody = await warm.text();
    assert.equal(warm.status, 402, `warm-up request should return 402, got ${warm.status}: ${warmBody.slice(0, 200)}`);
    assert.ok(warm.headers.get('payment-required'), 'warm-up 402 should carry PAYMENT-REQUIRED');
    const warmRequests = [...proxyB.requests];

    await proxyB.close();
    const result = await guarded(`${apiB.url}/weather`);
    const probe = probeOf(result);
    assert.equal(probe.status, 402, 'verify-stage facilitator outage should surface as the x402 payment-error 402');
    assertFailureShape('facilitator down before verify', probe);
    assert.match(probe.error ?? '', /fetch failed|unavailable|verify|payment rejected/i);
    assert.equal(probe.amountAtomic, '5000', 'requirements should still identify the 0.005 USDC price');
    assert.equal(probe.amountUsdc, '0.005');
    assert.equal(probe.receiver, seller);
    await assertUnchanged('facilitator down before verify');
    scenarioB = {
      apiUrl: apiB.url,
      proxyUrl: proxyB.url,
      facilitatorTarget: proxyB.target,
      warmUp: { status: warm.status, hasPaymentRequired: true, proxyRequests: warmRequests },
      proxyRequests: [...proxyB.requests],
      proxyClosedBeforeAgentPayment: true,
      request: { method: 'GET', url: `${apiB.url}/weather`, priceUsdc: '0.005' },
      result: probe,
      chainUnchanged: true,
    };
    console.log(`[tc25] ✓ B. facilitator down before payment: HTTP ${probe.status} — ${probe.error}`);
  } finally {
    await apiB.close();
    await proxyB.close().catch(() => undefined);
  }

  // -------------------------------------------------------------------------
  // C. Facilitator up for warm-up + /verify, then unreachable for /settle.
  // -------------------------------------------------------------------------
  const proxyC = await startFacilitatorProxy(facilitatorUrl);
  const apiC = await startAppServer(createApiApp({ facilitatorUrl: proxyC.url }));
  let scenarioC: Record<string, unknown>;
  try {
    const warm = await fetch(`${apiC.url}/weather`);
    await warm.text();
    assert.equal(warm.status, 402, `warm-up request should return 402, got ${warm.status}`);
    assert.ok(warm.headers.get('payment-required'), 'warm-up 402 should carry PAYMENT-REQUIRED');

    proxyC.setMode('drop-settle');
    const result = await guarded(`${apiC.url}/weather`);
    const probe = probeOf(result);
    assert.ok(
      [402, 500, 502].includes(probe.status),
      `settle-stage facilitator outage should produce an error status, got ${probe.status}`,
    );
    assertFailureShape('facilitator down before settle', probe, { allowFailedSettlement: true });
    const settlement = probe.settlement as { success?: boolean; transaction?: string } | null;
    assert.ok(
      settlement === null || (settlement.success === false && !settlement.transaction),
      'settle-stage outage must not report a successful settlement or transaction',
    );
    assert.match(probe.error ?? '', /settle|fetch failed|facilitator|payment|paid request/i);
    const paths = proxyC.requests.map((entry) => entry.path);
    assert.ok(
      proxyC.requests.some((entry) => entry.path.toLowerCase().includes('verify')),
      `expected a /verify call through the proxy; saw ${paths.join(', ')}`,
    );
    const dropped = proxyC.requests.filter((entry) => entry.outcome === 'connection-dropped');
    assert.ok(dropped.length >= 1, `expected at least one dropped /settle call; saw ${JSON.stringify(proxyC.requests)}`);
    await assertUnchanged('facilitator down before settle');
    scenarioC = {
      apiUrl: apiC.url,
      proxyUrl: proxyC.url,
      facilitatorTarget: proxyC.target,
      warmUp: { status: warm.status, hasPaymentRequired: true },
      proxyRequests: [...proxyC.requests],
      modeDuringPayment: 'drop-settle',
      request: { method: 'GET', url: `${apiC.url}/weather`, priceUsdc: '0.005' },
      result: probe,
      chainUnchanged: true,
    };
    console.log(
      `[tc25] ✓ C. facilitator down at settlement: HTTP ${probe.status} — ${probe.error} (proxy: ${proxyC.requests
        .map((entry) => `${entry.method} ${entry.path} → ${entry.outcome}`)
        .join('; ')})`,
    );
  } finally {
    await apiC.close();
    await proxyC.close().catch(() => undefined);
  }

  const stateAfter = await readPolicyState(algod, appId);
  const balancesAfter = await snapshot();
  assert.deepEqual(serializeState(stateAfter), serializeState(before), 'final policy state must be unchanged');
  assert.deepEqual(serializeSnapshot(balancesAfter), serializeSnapshot(balancesBefore), 'final balances must be unchanged');

  const artifact = {
    testcase: 'TC-25',
    timestamp: new Date().toISOString(),
    note:
      'Real TestNet algod + real x402 API/guard; no payment succeeded and no positive control payment was made. Scenario A: API started with a closed facilitator port (new API wrapper returns 503 with a clear facilitator-unavailable message instead of x402 generic 500). Scenario B: local pass-through proxy fronting the real facilitator warmed the API, then was shut down so verify hit a dead facilitator. Scenario C: proxy forwarded /supported and /verify to the real facilitator, then dropped /settle to simulate an outage between verification and settlement; paid handler data was withheld.',
    appId: appId.toString(),
    vaultAddress,
    assetId: assetId.toString(),
    network: { caip2: ALGORAND_TESTNET_CAIP2 },
    facilitator: { real: facilitatorUrl },
    scenarios: { A_coldStart: scenarioA, B_downBeforeVerify: scenarioB, C_downBeforeSettle: scenarioC },
    assertion: {
      allScenarios: [
        'error surfaced',
        'no data returned',
        'no txid',
        'no successful settlement',
        'no policy block',
        'spent_today unchanged',
        'balances unchanged',
      ],
    },
    state: { before: serializeState(before), after: serializeState(stateAfter) },
    balances: {
      before: serializeSnapshot(balancesBefore),
      after: serializeSnapshot(balancesAfter),
      unchanged: true,
    },
  };
  writeArtifact('tc25-facilitator-down.json', artifact);
  console.log(
    `[tc25] PASSED: all 3 facilitator-outage scenarios returned errors with no data, no txid and no charge; spent_today=${stateAfter.spentToday}`,
  );
}

main().catch((error) => {
  console.error('[tc25] FAILED', error);
  process.exit(1);
});

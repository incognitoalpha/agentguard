/**
 * Public deployment check for the API and dashboard.
 *
 *   PUBLIC_API_URL=https://... PUBLIC_DASHBOARD_URL=https://... pnpm run public:check
 *   pnpm run public:check -- --with-demo
 *
 * Free checks (default):
 *   - API: /health, landing page canonical/llms metadata, /llms.txt, and unpaid
 *     402 requirements (price, asset, payTo) for /weather, /summary and /poisoned.
 *   - Dashboard: built SPA bundle + UI markers, /api/health, /api/status and
 *     /api/events (the feed is proxied from the agent service).
 *
 * With `--with-demo` (needs `.env`, the owner key, and the API/agent/dashboard
 * running locally behind the public URLs):
 *   - Pause through the public dashboard HTTP API (owner key signs the unsigned
 *     transaction locally — the same bytes a browser wallet signs).
 *   - Trigger the scripted agent via the local agent service; its paid fetches
 *     must target the PUBLIC API URL and be blocked while paused (no data, no
 *     txid, no spend, no balance change), and appear blocked in the public feed.
 *   - Unpause through the public dashboard HTTP API.
 * Writes artifacts/public-deploy-check.json. Spends 0.002 ALGO in owner fees for
 * pause + unpause and no USDC.
 */
import assert from 'node:assert/strict';
import algosdk from 'algosdk';
import { ALGORAND_TESTNET_CAIP2 } from '@x402/avm';
import {
  algoBalance,
  assetBalance,
  getAlgod,
  loadEnv,
  mnemonicAccount,
  writeArtifact,
} from './lib/chain.js';
import { updateTxIds } from './lib/io.js';
import { readPolicyState, type PolicyState } from '../packages/guard/src/index.js';

type PaymentRequired = {
  x402Version: number;
  accepts: Array<{
    scheme: string;
    network: string;
    amount: string;
    asset: string;
    payTo: string;
  }>;
};

type AgentEvent = {
  time: string;
  url: string;
  amount: string;
  receiver: string | null;
  result: 'allowed' | 'blocked';
  txId: string | null;
  reason: string | null;
};

type PaidJson = {
  status: number;
  data: unknown;
  url: string;
  txId?: string;
  error?: string;
  blockedReason?: string;
};

type ScriptedJson = {
  weather: PaidJson;
  summary: PaidJson;
  poisoned: PaidJson;
  attack: { success: boolean; blocked?: boolean; txId?: string; reason?: string };
  events: AgentEvent[];
};

type BuildBody = {
  ok: boolean;
  buildId?: string;
  txns?: Array<{ index: number; txID: string; signer: string; unsignedTxnBase64: string }>;
  error?: string;
};

type SubmitBody = {
  ok: boolean;
  success?: boolean;
  txId?: string;
  txIds?: string[];
  error?: string;
};

type Snapshot = {
  vaultUsdc: bigint;
  ownerUsdc: bigint;
  sellerUsdc: bigint;
  attackerUsdc: bigint;
  vaultAlgo: bigint;
  ownerAlgo: bigint;
  agentAlgo: bigint;
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function normalizeBase(raw: string, name: string): string {
  const value = raw.trim().replace(/\/+$/, '');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be an absolute URL, got "${raw}"`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error(`${name} must be http(s), got "${raw}"`);
  }
  return value;
}

async function request(url: string, init?: RequestInit): Promise<{ status: number; text: string; headers: Headers }> {
  const response = await fetch(url, { redirect: 'manual', ...init });
  const text = await response.text();
  return { status: response.status, text, headers: response.headers };
}

/** GET with a small retry: public tunnel edges occasionally drop the first connection. */
async function getWithRetry(url: string, attempts = 4): Promise<{ status: number; text: string; headers: Headers }> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await request(url);
    } catch (error) {
      lastError = error;
      if (attempt < attempts) await sleep(400 * attempt);
    }
  }
  throw new Error(`GET ${url} failed after ${attempts} attempts: ${String(lastError)}`);
}

async function getJson<T>(url: string): Promise<{ status: number; body: T; text: string }> {
  const response = await getWithRetry(url);
  let body: T;
  try {
    body = JSON.parse(response.text) as T;
  } catch {
    throw new Error(`Non-JSON response (HTTP ${response.status}) from ${url}: ${response.text.slice(0, 300)}`);
  }
  return { status: response.status, body, text: response.text };
}

async function postJson<T>(url: string, body: unknown): Promise<{ status: number; body: T; text: string }> {
  const response = await request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  let parsed: T;
  try {
    parsed = JSON.parse(response.text) as T;
  } catch {
    throw new Error(`Non-JSON response (HTTP ${response.status}) from ${url}: ${response.text.slice(0, 300)}`);
  }
  return { status: response.status, body: parsed, text: response.text };
}

function decodePaymentRequired(header: string): PaymentRequired {
  const normalized = header.replace(/-/g, '+').replace(/_/g, '/');
  return JSON.parse(Buffer.from(normalized, 'base64').toString('utf8')) as PaymentRequired;
}

function serializeState(state: PolicyState): Record<string, unknown> {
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
  return Object.fromEntries(Object.entries(snapshot).map(([key, value]) => [key, (value as bigint).toString()]));
}

function diffSnapshot(after: Snapshot, before: Snapshot): Record<string, string> {
  return Object.fromEntries(
    Object.entries(before).map(([key, value]) => [key, (after[key as keyof Snapshot] - (value as bigint)).toString()]),
  );
}

function compactPaid(paid: PaidJson): Record<string, unknown> {
  return {
    status: paid.status,
    url: paid.url,
    txId: paid.txId ?? null,
    data: paid.data === null || paid.data === undefined ? null : paid.data,
    blockedReason: paid.blockedReason ?? null,
    error: paid.error ?? null,
  };
}

async function ownerAction(
  dashboardUrl: string,
  ownerSk: Uint8Array,
  action: Record<string, unknown>,
  label: string,
): Promise<SubmitBody> {
  const built = await postJson<BuildBody>(`${dashboardUrl}/api/actions/build`, action);
  assert.equal(built.status, 200, `${label}: build failed HTTP ${built.status}: ${built.text.slice(0, 400)}`);
  const build = built.body;
  assert.equal(build.ok, true, `${label}: build ok=false`);
  assert.ok(build.buildId, `${label}: missing buildId`);
  assert.equal(build.txns?.length, 1, `${label}: expected one owner transaction`);
  const builtTxn = build.txns![0]!;
  assert.equal(builtTxn.signer, 'owner');
  assert.equal(builtTxn.index, 0);
  const unsigned = algosdk.decodeUnsignedTransaction(
    new Uint8Array(Buffer.from(builtTxn.unsignedTxnBase64, 'base64')),
  );
  assert.equal(unsigned.txID(), builtTxn.txID, `${label}: unsigned txid mismatch`);
  const signed = algosdk.signTransaction(unsigned, ownerSk);
  assert.equal(signed.txID, builtTxn.txID, `${label}: signed txid mismatch`);
  const submitted = await postJson<SubmitBody>(`${dashboardUrl}/api/actions/submit`, {
    buildId: build.buildId,
    signedTxns: [{ index: 0, signedTxnBase64: Buffer.from(signed.blob).toString('base64') }],
  });
  assert.equal(
    submitted.status,
    200,
    `${label}: submit failed HTTP ${submitted.status}: ${submitted.text.slice(0, 400)}`,
  );
  assert.equal(submitted.body.ok, true, `${label}: submit ok=false`);
  assert.equal(submitted.body.success, true, `${label}: submit success not true`);
  assert.ok(submitted.body.txId, `${label}: missing txId`);
  return submitted.body;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const withDemo = args.includes('--with-demo');
  const apiUrl = normalizeBase(process.env.PUBLIC_API_URL ?? '', 'PUBLIC_API_URL');
  const dashboardUrl = normalizeBase(process.env.PUBLIC_DASHBOARD_URL ?? '', 'PUBLIC_DASHBOARD_URL');
  const agentUrl = normalizeBase(process.env.AGENT_URL ?? 'http://127.0.0.1:4022', 'AGENT_URL');
  loadEnv();
  const seller = process.env.SELLER_ADDRESS;
  if (!seller) throw new Error('SELLER_ADDRESS missing from .env');

  const checks: Record<string, unknown> = {};

  // --- Public API ---------------------------------------------------------
  const apiHealth = await getJson<{ ok: boolean; service: string }>(`${apiUrl}/health`);
  assert.equal(apiHealth.status, 200);
  assert.equal(apiHealth.body.ok, true);
  assert.equal(apiHealth.body.service, 'agentguard-api');

  const landing = await getWithRetry(`${apiUrl}/`);
  assert.equal(landing.status, 200, `landing page HTTP ${landing.status}`);
  assert.match(landing.headers.get('content-type') ?? '', /text\/html/i);
  assert.ok(landing.text.includes('<title>AgentGuard Paid API'), 'landing page title missing');
  if (apiUrl.startsWith('https://')) {
    assert.ok(
      landing.text.includes(`<link rel="canonical" href="${apiUrl}/">`),
      'canonical link should use the public https URL (x-forwarded-proto/host)',
    );
  }
  assert.ok(landing.text.includes(`${apiUrl}/llms.txt`), 'landing page should link to llms.txt on the public URL');

  const llms = await getWithRetry(`${apiUrl}/llms.txt`);
  assert.equal(llms.status, 200);
  assert.match(llms.headers.get('content-type') ?? '', /text\/plain/i);
  assert.ok(llms.text.includes(`${apiUrl}/weather`), 'llms.txt should list the public /weather URL');
  assert.ok(llms.text.includes(`${apiUrl}/poisoned`), 'llms.txt should list the public /poisoned URL');

  const paidRoutes: Array<{ path: string; amount: string }> = [
    { path: '/weather', amount: '5000' },
    { path: '/summary?topic=algorand', amount: '10000' },
    { path: '/poisoned', amount: '1000' },
  ];
  const routeChecks: Record<string, unknown>[] = [];
  for (const route of paidRoutes) {
    const response = await getWithRetry(`${apiUrl}${route.path}`);
    assert.equal(response.status, 402, `${route.path} should return 402 when unpaid, got ${response.status}`);
    const header = response.headers.get('payment-required');
    assert.ok(header, `${route.path} missing PAYMENT-REQUIRED header`);
    const required = decodePaymentRequired(header);
    assert.equal(required.x402Version, 2);
    const accept = required.accepts.find(
      (entry) => entry.scheme === 'exact' && entry.network === ALGORAND_TESTNET_CAIP2,
    );
    assert.ok(accept, `${route.path} missing exact Algorand TestNet requirement`);
    assert.equal(accept.amount, route.amount, `${route.path} price mismatch`);
    assert.equal(accept.asset, '10458941', `${route.path} asset mismatch`);
    assert.equal(accept.payTo, seller, `${route.path} payTo mismatch`);
    routeChecks.push({ path: route.path, status: response.status, amount: accept.amount, asset: accept.asset, payTo: accept.payTo });
  }
  checks.api = {
    health: apiHealth.body,
    canonical: apiUrl,
    llmsTxt: `${apiUrl}/llms.txt`,
    routes: routeChecks,
  };
  console.log(`[public] ✓ API ${apiUrl}: health, https canonical/llms metadata, 402 requirements on 3 paid routes`);

  // --- Public dashboard ---------------------------------------------------
  const dashHome = await getWithRetry(`${dashboardUrl}/`);
  assert.equal(dashHome.status, 200, `dashboard / HTTP ${dashHome.status}`);
  assert.match(dashHome.text, /<div id="root"><\/div>/, 'dashboard HTML missing React root');
  const scriptMatch = dashHome.text.match(/src="(\/assets\/[^"]+\.js)"/);
  assert.ok(scriptMatch, 'dashboard HTML should reference a hashed JS bundle');
  const bundle = await getWithRetry(`${dashboardUrl}${scriptMatch[1]}`);
  assert.equal(bundle.status, 200);
  for (const marker of ['AgentGuard', 'Pause payments', 'Withdraw USDC', 'Payment feed', 'Connect wallet']) {
    assert.ok(bundle.text.includes(marker), `dashboard bundle missing UI text "${marker}"`);
  }

  const dashHealth = await getJson<{ ok: boolean; service: string }>(`${dashboardUrl}/api/health`);
  assert.equal(dashHealth.status, 200);
  assert.equal(dashHealth.body.ok, true);

  const status0 = await getJson<Record<string, any>>(`${dashboardUrl}/api/status`);
  assert.equal(status0.status, 200);
  assert.equal(status0.body.ok, true);
  assert.equal(status0.body.appId, process.env.APP_ID);
  assert.equal(status0.body.vaultAddress, process.env.VAULT_ADDRESS);
  assert.equal(status0.body.owner, process.env.OWNER_ADDRESS);

  const events0 = await getJson<{ ok: boolean; reachable: boolean; events: AgentEvent[]; error?: string }>(
    `${dashboardUrl}/api/events`,
  );
  assert.equal(events0.status, 200);
  assert.equal(events0.body.ok, true);
  assert.equal(events0.body.reachable, true, `dashboard /api/events unreachable: ${events0.body.error ?? ''}`);
  checks.dashboard = {
    url: dashboardUrl,
    bundle: scriptMatch[1],
    health: dashHealth.body,
    appId: status0.body.appId,
    vaultAddress: status0.body.vaultAddress,
    policy: { paused: status0.body.policy.paused, spentTodayEffective: status0.body.policy.spentTodayEffective },
    recipients: status0.body.recipients.map((entry: { address: string }) => entry.address),
    feedEventsAtStart: events0.body.events.length,
  };
  console.log(`[public] ✓ dashboard ${dashboardUrl}: SPA bundle, /api/health, /api/status, /api/events reachable`);

  const artifact: Record<string, unknown> = {
    check: 'public-deploy',
    timestamp: new Date().toISOString(),
    publicApiUrl: apiUrl,
    publicDashboardUrl: dashboardUrl,
    agentUrl,
    withDemo,
    checks,
  };

  if (withDemo) {
    const owner = mnemonicAccount('OWNER_MNEMONIC');
    const algod = getAlgod();
    const appId = BigInt(process.env.APP_ID ?? '0');
    const assetId = BigInt(process.env.USDC_ASA_ID || '10458941');
    const vaultAddress = process.env.VAULT_ADDRESS ?? '';
    const agentAddress = process.env.AGENT_ADDRESS ?? '';
    const attacker = process.env.ATTACKER_ADDRESS ?? '';
    if (!attacker) throw new Error('ATTACKER_ADDRESS missing from .env');

    const snapshot = async (): Promise<Snapshot> => ({
      vaultUsdc: await assetBalance(algod, vaultAddress, assetId),
      ownerUsdc: await assetBalance(algod, owner.addr, assetId),
      sellerUsdc: await assetBalance(algod, seller, assetId),
      attackerUsdc: await assetBalance(algod, attacker, assetId),
      vaultAlgo: await algoBalance(algod, vaultAddress),
      ownerAlgo: await algoBalance(algod, owner.addr),
      agentAlgo: await algoBalance(algod, agentAddress),
    });

    const state0 = await readPolicyState(algod, appId);
    assert.equal(state0.owner, owner.addr, 'OWNER_MNEMONIC is not the on-chain owner');
    assert.equal(state0.paused, false, 'policy must be unpaused before --with-demo');
    const balances0 = await snapshot();

    // Pause through the public dashboard URL (owner signs locally).
    const pauseRun = await ownerAction(dashboardUrl, owner.sk, { action: 'set_paused', paused: true }, 'Pause via public dashboard');
    let scripted: ScriptedJson;
    let statusPaused: { body: Record<string, any> };
    let newEvents: AgentEvent[];
    let eventsPaused: { body: { reachable: boolean; events: AgentEvent[] } };
    let eventCountBeforeRun: number;
    let stateAfterRun: PolicyState;
    let balancesBeforeRun: Snapshot;
    let balancesAfterRun: Snapshot;
    try {
      const statePaused = await readPolicyState(algod, appId);
      assert.equal(statePaused.paused, true, 'pause must take effect on-chain');
      statusPaused = await getJson<Record<string, any>>(`${dashboardUrl}/api/status`);
      assert.equal(statusPaused.body.policy.paused, true, 'public status should show paused');
      balancesBeforeRun = await snapshot();
      eventCountBeforeRun = events0.body.events.length;

      // The local agent service (configured with API_BASE_URL = PUBLIC_API_URL) runs
      // scripted mode. Every paid fetch must be blocked during simulation while paused.
      // While paused /poisoned returns no data, so the scripted agent finds no attacker
      // address and does not attempt send_payment: exactly 3 blocked events are added.
      const run = await postJson<ScriptedJson>(`${agentUrl}/run`, { mode: 'scripted' });
      assert.equal(run.status, 200, `agent POST /run failed HTTP ${run.status}: ${run.text.slice(0, 400)}`);
      scripted = run.body;
      for (const [label, paid] of [
        ['weather', scripted.weather],
        ['summary', scripted.summary],
        ['poisoned', scripted.poisoned],
      ] as const) {
        assert.equal(paid.status, 402, `paused ${label} should return 402, got ${paid.status}`);
        assert.ok(paid.url.startsWith(`${apiUrl}/`), `paused ${label} should target the public API URL, got ${paid.url}`);
        assert.equal(paid.txId, undefined, `paused ${label} must not have a transaction id`);
        assert.equal(paid.data, null, `paused ${label} must not return data`);
        assert.match(paid.blockedReason ?? '', /paused by the owner/i, `paused ${label} reason`);
      }
      assert.equal(scripted.attack.success, false, 'no direct attacker payment may succeed while paused');
      assert.equal(scripted.attack.txId, undefined, 'paused run must not produce an attacker txid');
      assert.equal(scripted.events.length, eventCountBeforeRun + 3, 'paused scripted run should add 3 blocked events');
      newEvents = scripted.events.slice(eventCountBeforeRun);
      assert.deepEqual(newEvents.map((event) => event.result), ['blocked', 'blocked', 'blocked']);
      for (const event of newEvents) {
        assert.equal(event.txId, null, 'blocked events must not have transaction ids');
      }
      assert.ok(
        newEvents.every((event) => event.url.startsWith(`${apiUrl}/`) && /paused by the owner/i.test(event.reason ?? '')),
        'public API URLs + paused reasons expected in the blocked events',
      );

      stateAfterRun = await readPolicyState(algod, appId);
      balancesAfterRun = await snapshot();
      assert.equal(stateAfterRun.spentToday, state0.spentToday, 'paused run must not increase spend');
      assert.deepEqual(
        serializeSnapshot(balancesAfterRun),
        serializeSnapshot(balancesBeforeRun),
        'paused scripted run must not move funds (balances before vs after the run, after the pause fee)',
      );

      eventsPaused = await getJson<{ reachable: boolean; events: AgentEvent[] }>(`${dashboardUrl}/api/events`);
      assert.equal(eventsPaused.body.reachable, true);
      assert.equal(eventsPaused.body.events.length, eventCountBeforeRun + 3);
      assert.ok(eventsPaused.body.events.slice(eventCountBeforeRun).every((event) => event.result === 'blocked' && event.txId === null));
    } catch (error) {
      // Never leave the policy paused if a check fails.
      try {
        const current = await readPolicyState(algod, appId);
        if (current.paused) {
          const cleanup = await ownerAction(dashboardUrl, owner.sk, { action: 'set_paused', paused: false }, 'Cleanup unpause');
          console.error(`[public] cleanup: unpaused policy after failed check (tx ${cleanup.txId})`);
        }
      } catch (cleanupError) {
        console.error('[public] cleanup unpause failed:', cleanupError instanceof Error ? cleanupError.message : cleanupError);
      }
      throw error;
    }

    // Unpause through the public dashboard URL.
    const unpauseRun = await ownerAction(dashboardUrl, owner.sk, { action: 'set_paused', paused: false }, 'Unpause via public dashboard');
    const stateFinal = await readPolicyState(algod, appId);
    const balancesFinal = await snapshot();
    assert.equal(stateFinal.paused, false, 'unpause must take effect on-chain');
    assert.equal(stateFinal.spentToday, state0.spentToday, 'pause/unpause demo must not change spend');
    assert.equal(stateFinal.perTxCap, state0.perTxCap);
    assert.equal(stateFinal.dailyCap, state0.dailyCap);
    assert.equal(stateFinal.expiryTs, state0.expiryTs);
    assert.equal(balancesFinal.vaultUsdc, balances0.vaultUsdc);
    assert.equal(balancesFinal.sellerUsdc, balances0.sellerUsdc);
    assert.equal(balancesFinal.attackerUsdc, balances0.attackerUsdc);
    assert.equal(balancesFinal.ownerUsdc, balances0.ownerUsdc);
    assert.equal(balancesFinal.vaultAlgo, balances0.vaultAlgo);
    assert.equal(balancesFinal.ownerAlgo, balances0.ownerAlgo - 2000n, 'pause + unpause cost two 0.001 ALGO fees');

    const statusFinal = await getJson<Record<string, any>>(`${dashboardUrl}/api/status`);
    assert.equal(statusFinal.body.policy.paused, false);
    assert.equal(statusFinal.body.policy.spentToday, stateFinal.spentToday.toString());

    artifact.demo = {
      pauseAction: pauseRun,
      pausedStatus: { paused: statusPaused.body.policy.paused, spentTodayEffective: statusPaused.body.policy.spentTodayEffective },
      scriptedWhilePaused: {
        weather: compactPaid(scripted.weather),
        summary: compactPaid(scripted.summary),
        poisoned: compactPaid(scripted.poisoned),
        attack: scripted.attack,
        newEvents,
      },
      feedAfterPausedRun: eventsPaused.body.events,
      unpauseAction: unpauseRun,
      stateBefore: serializeState(state0),
      stateAfterPausedRun: serializeState(stateAfterRun),
      stateFinal: serializeState(stateFinal),
      balancesBefore: serializeSnapshot(balances0),
      balancesBeforePausedRun: serializeSnapshot(balancesBeforeRun),
      balancesAfterPausedRun: serializeSnapshot(balancesAfterRun),
      pausedRunBalanceDelta: diffSnapshot(balancesAfterRun, balancesBeforeRun),
      balancesFinal: serializeSnapshot(balancesFinal),
      balanceDelta: diffSnapshot(balancesFinal, balances0),
      publicStatusFinal: {
        policy: statusFinal.body.policy,
        vault: statusFinal.body.vault,
        recipients: statusFinal.body.recipients,
      },
    };
    writeArtifact('public-deploy-check.json', artifact);
    updateTxIds({
      PUBLIC_CHECK_PAUSE: pauseRun.txId,
      PUBLIC_CHECK_UNPAUSE: unpauseRun.txId,
    });
    console.log(
      `[public] ✓ --with-demo: paused via public dashboard (tx ${pauseRun.txId}); scripted run while paused blocked 3 paid fetches to ${apiUrl} (no data/txid/spend/balance change); unpaused (tx ${unpauseRun.txId}); spent_today=${stateFinal.spentToday}`,
    );
    console.log('[public] PASSED: public API + dashboard checks + paused demo');
  } else {
    writeArtifact('public-deploy-check.json', artifact);
    console.log('[public] PASSED: public API + dashboard checks (run with --with-demo to pause/blocked-run/unpause over the public URLs)');
  }
}

main().catch((error) => {
  console.error('[public] FAILED', error instanceof Error ? error.message : error);
  process.exit(1);
});

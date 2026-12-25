/**
 * TC-26: fresh-clone verification — follow the README from scratch and run the demo.
 *
 * Clones the committed repo into a temp folder (no gitignored build outputs, no
 * .env), copies the local `.env` as a user would, and then:
 *   1. pnpm install --frozen-lockfile
 *   2. pnpm run contracts:build      (compiles PolicyApp + vault Lsig; gitignored artifacts)
 *   3. pnpm run dashboard:build      (builds the SPA; gitignored dist)
 *   4. pnpm run typecheck + dashboard:typecheck
 *   5. pnpm run tc19                 (free read-only 402 requirements check)
 *   6. starts the cloned API, agent and dashboard services on spare ports
 *   7. opens the dashboard (/, /api/status, /api/events), triggers the scripted
 *      demo via POST /run, checks the feed and on-chain spend (+0.016 USDC)
 *   8. runs `pnpm run attack` from the clone (11 raw-key attacks rejected)
 *   9. pauses / unpauses through the cloned dashboard HTTP API (owner key signs
 *      locally, same unsigned bytes a browser wallet signs); a scripted agent
 *      run while paused is blocked with no spend
 *  10. checks the clone's git status is clean (no build output or .env tracked)
 *
 * Costs 0.016 USDC (weather + summary + poisoned) and 0.002 ALGO (owner fees
 * for pause + unpause). Refuses to run unless the current UTC day has at least
 * 0.016 USDC of daily-cap headroom in the existing deployment.
 *
 * Usage: pnpm run tc26
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import algosdk from 'algosdk';
import {
  algoBalance,
  assetBalance,
  getAlgod,
  loadEnv,
  mnemonicAccount,
  writeArtifact,
} from './lib/chain.js';
import { updateTxIds } from './lib/io.js';
import {
  formatUsdc,
  isRecipientAllowed,
  latestChainTimestamp,
  readPolicyState,
  type PolicyState,
} from '../packages/guard/src/index.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

type AgentEventJson = {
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
  amountAtomic?: string;
  amountUsdc?: string;
  receiver?: string;
  blockedReason?: string;
  error?: string;
  settlement?: { success?: boolean; transaction?: string };
};

type ScriptedJson = {
  mode: string;
  label: string;
  weather: PaidJson;
  summary: PaidJson;
  poisoned: PaidJson;
  attack: {
    success: boolean;
    blocked?: boolean;
    txId?: string;
    recipient?: string;
    amountUsdc?: string;
    reason?: string;
    rawError?: string;
  };
  events: AgentEventJson[];
};

type BuildBody = {
  ok: boolean;
  buildId?: string;
  action?: string;
  summary?: string;
  txns?: Array<{ index: number; txID: string; signer: string; role: string; unsignedTxnBase64: string }>;
  walletIndexes?: number[];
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

type RunningProc = {
  name: string;
  child: ChildProcess;
  logs: string[];
};

const sleep = (ms: number): Promise<void> => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

function tail(text: string, max = 1200): string {
  const cleaned = text.replace(/\r/g, '').trim();
  return cleaned.length <= max ? cleaned : `…${cleaned.slice(cleaned.length - max)}`;
}

function runPnpm(cwd: string, args: string[], label: string, timeoutMs = 300_000): { seconds: number; output: string } {
  const started = Date.now();
  try {
    const out = execFileSync(process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs,
      shell: process.platform === 'win32',
      env: { ...process.env, CI: '1', FORCE_COLOR: '0', NO_COLOR: '1' },
    });
    return { seconds: Number(((Date.now() - started) / 1000).toFixed(1)), output: out };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; message?: string };
    throw new Error(
      `${label} failed: pnpm ${args.join(' ')} (cwd ${cwd})\n${tail(
        `${err.stdout ?? ''}\n${err.stderr ?? ''}\n${err.message ?? ''}`,
        3000,
      )}`,
    );
  }
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

async function reservePorts(count: number): Promise<number[]> {
  const ports = new Set<number>();
  while (ports.size < count) {
    const server = net.createServer();
    await new Promise<void>((res, rej) => {
      server.once('error', rej);
      server.listen(0, '127.0.0.1', () => res());
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Could not reserve a port');
    ports.add(address.port);
    await new Promise<void>((res) => server.close(() => res()));
  }
  return [...ports];
}

async function httpJson<T>(url: string, init?: RequestInit): Promise<{ status: number; body: T; text: string }> {
  const response = await fetch(url, init);
  const text = await response.text();
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    throw new Error(`Non-JSON response (HTTP ${response.status}) from ${url}: ${text.slice(0, 300)}`);
  }
  return { status: response.status, body: body as T, text };
}

function postJson<T>(url: string, body: unknown): Promise<{ status: number; body: T; text: string }> {
  return httpJson<T>(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function startService(
  name: string,
  cwd: string,
  entry: string,
  env: Record<string, string>,
): RunningProc {
  const tsxCli = join(cwd, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  assert.ok(existsSync(tsxCli), `${name}: tsx CLI missing at ${tsxCli}; pnpm install did not install devDependencies`);
  const child = spawn(process.execPath, [tsxCli, entry], {
    cwd,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const logs: string[] = [];
  const capture = (chunk: Buffer | string) => {
    logs.push(String(chunk));
    if (logs.join('').length > 20_000) logs.splice(0, logs.length - 5);
  };
  child.stdout?.on('data', capture);
  child.stderr?.on('data', capture);
  child.on('error', (error) => logs.push(`spawn error: ${String(error)}`));
  return { name, child, logs };
}

async function stopService(proc: RunningProc | undefined): Promise<void> {
  if (!proc || proc.child.exitCode !== null) return;
  const pid = proc.child.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {
      // Already gone.
    }
  } else {
    proc.child.kill('SIGTERM');
  }
  const deadline = Date.now() + 3000;
  while (proc.child.exitCode === null && Date.now() < deadline) await sleep(100);
}

async function waitForHealth(proc: RunningProc, url: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'no response yet';
  while (Date.now() < deadline) {
    if (proc.child.exitCode !== null) {
      throw new Error(`${proc.name} exited early with code ${proc.child.exitCode}\n${tail(proc.logs.join(''), 3000)}`);
    }
    try {
      const response = await fetch(url);
      if (response.ok) return;
      lastError = `HTTP ${response.status}: ${tail(await response.text(), 200)}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await sleep(300);
  }
  throw new Error(`${proc.name} did not become healthy at ${url} (${lastError})\n${tail(proc.logs.join(''), 3000)}`);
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
  return Object.fromEntries(
    Object.entries(snapshot).map(([key, value]) => [key, (value as bigint).toString()]),
  );
}

function diffSnapshot(after: Snapshot, before: Snapshot): Record<string, string> {
  return Object.fromEntries(
    Object.entries(before).map(([key, value]) => [
      key,
      (after[key as keyof Snapshot] - (value as bigint)).toString(),
    ]),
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
    amountUsdc: paid.amountUsdc ?? null,
    receiver: paid.receiver ?? null,
    settlement: paid.settlement ? { success: paid.settlement.success, transaction: paid.settlement.transaction } : null,
  };
}

async function main(): Promise<void> {
  loadEnv();
  const envFile = resolve(REPO_ROOT, '.env');
  if (!existsSync(envFile)) throw new Error(`Missing ${envFile}; TC-26 copies the local .env into the fresh clone`);
  const owner = mnemonicAccount('OWNER_MNEMONIC');
  const seller = process.env.SELLER_ADDRESS;
  const attacker = process.env.ATTACKER_ADDRESS;
  if (!seller || !attacker) throw new Error('SELLER_ADDRESS / ATTACKER_ADDRESS missing from .env');
  const algod = getAlgod();
  const appId = BigInt(process.env.APP_ID ?? '0');
  if (appId === 0n) throw new Error('APP_ID missing from .env');

  const snapshot = async (): Promise<Snapshot> => ({
    vaultUsdc: await assetBalance(algod, process.env.VAULT_ADDRESS ?? '', BigInt(process.env.USDC_ASA_ID || '10458941')),
    ownerUsdc: await assetBalance(algod, owner.addr, BigInt(process.env.USDC_ASA_ID || '10458941')),
    sellerUsdc: await assetBalance(algod, seller, BigInt(process.env.USDC_ASA_ID || '10458941')),
    attackerUsdc: await assetBalance(algod, attacker, BigInt(process.env.USDC_ASA_ID || '10458941')),
    vaultAlgo: await algoBalance(algod, process.env.VAULT_ADDRESS ?? ''),
    ownerAlgo: await algoBalance(algod, owner.addr),
    agentAlgo: await algoBalance(algod, process.env.AGENT_ADDRESS ?? ''),
  });

  const state0 = await readPolicyState(algod, appId);
  assert.equal(state0.owner, owner.addr, 'OWNER_MNEMONIC is not the on-chain owner');
  assert.equal(state0.vault, process.env.VAULT_ADDRESS, 'VAULT_ADDRESS does not match the registered vault');
  assert.equal(state0.paused, false, 'policy must be unpaused before TC-26');
  assert.equal(await isRecipientAllowed(algod, appId, seller), true, 'SELLER must be allow-listed');
  assert.equal(await isRecipientAllowed(algod, appId, attacker), false, 'ATTACKER must not be allow-listed');
  const balances0 = await snapshot();

  const chainTs0 = await latestChainTimestamp(algod);
  const today0 = chainTs0 / 86_400n;
  assert.equal(state0.dayIndex, today0, 'spent_today must belong to the current UTC day for the demo headroom check');
  const headroom0 = state0.dailyCap > state0.spentToday ? state0.dailyCap - state0.spentToday : 0n;
  assert.ok(
    headroom0 >= 16_000n,
    `daily-cap headroom is ${headroom0} (${formatUsdc(headroom0)} USDC); TC-26 needs 16000 (0.016 USDC) for the scripted demo. Wait for the next UTC day or run pnpm run reset.`,
  );
  assert.ok(balances0.vaultUsdc >= 16_000n, 'vault needs at least 0.016 USDC for the demo');
  assert.ok(balances0.ownerAlgo > 1_010_000n, 'OWNER needs free ALGO for pause/unpause fees');
  console.log(
    `[tc26] baseline: spent_today=${state0.spentToday} (${formatUsdc(state0.spentToday)} USDC), headroom=${headroom0} (${formatUsdc(headroom0)} USDC), owner=${owner.addr}`,
  );

  const head = git(REPO_ROOT, ['rev-parse', 'HEAD']);
  const tempRoot = mkdtempSync(join(tmpdir(), 'agentguard-tc26-'));
  const cloneDir = join(tempRoot, 'agentguard');
  let keepCloneForDebug = true;
  const services: Record<string, RunningProc | undefined> = {};
  const steps: Record<string, unknown> = {};
  let passed = false;

  try {
    // 1. Fresh clone: no .env, no contracts/artifacts, no dashboard dist.
    git(REPO_ROOT, ['clone', '--quiet', REPO_ROOT, cloneDir]);
    assert.ok(existsSync(join(cloneDir, 'README.md')), 'clone is missing README.md');
    assert.ok(existsSync(join(cloneDir, '.env.example')), 'clone is missing .env.example');
    assert.equal(existsSync(join(cloneDir, '.env')), false, 'fresh clone must not contain .env');
    assert.equal(existsSync(join(cloneDir, 'contracts', 'artifacts')), false, 'fresh clone must not contain contracts/artifacts');
    assert.equal(existsSync(join(cloneDir, 'apps', 'dashboard', 'dist')), false, 'fresh clone must not contain apps/dashboard/dist');
    const cloneHead = git(cloneDir, ['rev-parse', 'HEAD']);
    assert.equal(cloneHead, head, 'clone HEAD should match the working repo HEAD');
    assert.equal(git(cloneDir, ['status', '--porcelain', '--untracked-files=all']), '', 'clone should start clean');
    copyFileSync(envFile, join(cloneDir, '.env'));
    assert.equal(git(cloneDir, ['status', '--porcelain', '--untracked-files=all']), '', '.env must be gitignored in the clone');
    console.log(`[tc26] ✓ cloned ${head.slice(0, 7)} into ${cloneDir} (no .env, no artifacts, no dist); copied local .env (ignored by git)`);

    // 2. README steps: install, contracts build, dashboard build, typechecks, tc19.
    const install = runPnpm(cloneDir, ['install', '--frozen-lockfile'], 'pnpm install', 420_000);
    steps.install = { command: 'pnpm install --frozen-lockfile', seconds: install.seconds, outputTail: tail(install.output, 900) };
    console.log(`[tc26] ✓ pnpm install --frozen-lockfile (${install.seconds}s)`);

    const contracts = runPnpm(cloneDir, ['run', 'contracts:build'], 'pnpm run contracts:build', 180_000);
    const vaultBin = join(cloneDir, 'contracts', 'artifacts', 'vault_lsig.bin');
    assert.ok(existsSync(vaultBin), 'contracts:build did not produce contracts/artifacts/vault_lsig.bin');
    assert.ok(existsSync(join(cloneDir, 'contracts', 'artifacts', 'PolicyApp.approval.bin')), 'contracts:build did not produce PolicyApp bytecode');
    const compiledVault = new algosdk.LogicSigAccount(new Uint8Array(readFileSync(vaultBin))).address().toString();
    assert.equal(compiledVault, state0.vault, 'vault compiled in the fresh clone must match the deployed vault');
    steps.contractsBuild = { command: 'pnpm run contracts:build', seconds: contracts.seconds, output: tail(contracts.output, 1200), compiledVault };
    console.log(`[tc26] ✓ pnpm run contracts:build → vault ${compiledVault}`);

    const dashBuild = runPnpm(cloneDir, ['run', 'dashboard:build'], 'pnpm run dashboard:build', 180_000);
    const distDir = join(cloneDir, 'apps', 'dashboard', 'dist');
    assert.ok(existsSync(join(distDir, 'index.html')), 'dashboard:build did not produce apps/dashboard/dist/index.html');
    const builtHtml = readFileSync(join(distDir, 'index.html'), 'utf8');
    const scriptMatch = builtHtml.match(/src="(\/assets\/[^"]+\.js)"/);
    assert.ok(scriptMatch, 'built dashboard index.html should reference a hashed JS bundle');
    steps.dashboardBuild = {
      command: 'pnpm run dashboard:build',
      seconds: dashBuild.seconds,
      outputTail: tail(dashBuild.output, 900),
      bundle: scriptMatch[1],
    };
    console.log(`[tc26] ✓ pnpm run dashboard:build → ${scriptMatch[1]}`);

    const typecheck = runPnpm(cloneDir, ['run', 'typecheck'], 'pnpm run typecheck', 180_000);
    const dashTypecheck = runPnpm(cloneDir, ['run', 'dashboard:typecheck'], 'pnpm run dashboard:typecheck', 180_000);
    steps.typechecks = {
      root: { command: 'pnpm run typecheck', seconds: typecheck.seconds },
      dashboard: { command: 'pnpm run dashboard:typecheck', seconds: dashTypecheck.seconds },
    };
    console.log('[tc26] ✓ pnpm run typecheck + pnpm run dashboard:typecheck');

    const tc19 = runPnpm(cloneDir, ['run', 'tc19'], 'pnpm run tc19', 120_000);
    assert.match(tc19.output, /\[tc19\] PASSED/);
    steps.tc19 = { command: 'pnpm run tc19', seconds: tc19.seconds, output: tail(tc19.output, 1200) };
    console.log('[tc26] ✓ pnpm run tc19 (free 402 requirements check from the clone)');

    // 3. Start the cloned API, agent and dashboard servers on spare ports.
    const [apiPort, agentPort, dashPort] = await reservePorts(3);
    const apiUrl = `http://127.0.0.1:${apiPort}`;
    const agentUrl = `http://127.0.0.1:${agentPort}`;
    const dashUrl = `http://127.0.0.1:${dashPort}`;

    // Explicit env values win over the clone's .env (dotenv does not override existing env).

    services.api = startService('api', cloneDir, 'services/api/src/index.ts', { API_PORT: String(apiPort) });
    services.agent = startService('agent', cloneDir, 'services/agent/src/index.ts', {
      AGENT_PORT: String(agentPort),
      API_BASE_URL: apiUrl,
    });
    services.dashboard = startService('dashboard', cloneDir, 'apps/dashboard/server/index.ts', {
      DASHBOARD_PORT: String(dashPort),
      AGENT_SERVICE_URL: agentUrl,
    });
    await Promise.all([
      waitForHealth(services.api, `${apiUrl}/health`),
      waitForHealth(services.agent, `${agentUrl}/health`),
      waitForHealth(services.dashboard, `${dashUrl}/api/health`),
    ]);

    // Dashboard static app + status + initial empty feed.
    const root = await fetch(`${dashUrl}/`);
    assert.equal(root.status, 200, 'dashboard / should serve the built React app');
    const rootHtml = await root.text();
    assert.match(rootHtml, /<div id="root"><\/div>/);
    const bundle = await fetch(`${dashUrl}${scriptMatch[1]}`);
    assert.equal(bundle.status, 200);
    const bundleText = await bundle.text();
    for (const marker of ['AgentGuard', 'Pause payments', 'Withdraw USDC', 'Payment feed', 'Connect wallet']) {
      assert.ok(bundleText.includes(marker), `built dashboard bundle missing UI text "${marker}"`);
    }

    const status0 = await httpJson<Record<string, any>>(`${dashUrl}/api/status`);
    assert.equal(status0.status, 200, `GET /api/status failed: ${status0.text.slice(0, 300)}`);
    assert.equal(status0.body.ok, true);
    assert.equal(status0.body.appId, appId.toString());
    assert.equal(status0.body.vaultAddress, state0.vault);
    assert.equal(status0.body.policy.spentToday, state0.spentToday.toString());
    assert.equal(status0.body.policy.paused, false);
    assert.deepEqual(status0.body.recipients.map((entry: { address: string }) => entry.address), [seller]);

    const events0 = await httpJson<{ ok: boolean; reachable: boolean; events: AgentEventJson[]; error?: string }>(
      `${dashUrl}/api/events`,
    );
    assert.equal(events0.status, 200);
    assert.equal(events0.body.ok, true);
    assert.equal(events0.body.reachable, true);
    assert.deepEqual(events0.body.events, []);
    console.log('[tc26] ✓ cloned dashboard serves the SPA, /api/status and an empty reachable /api/events feed');

    // 4. Demo part 1: trigger the scripted agent through the agent service.
    const run1 = await postJson<ScriptedJson>(`${agentUrl}/run`, { mode: 'scripted' });
    assert.equal(run1.status, 200, `POST /run failed: HTTP ${run1.status}: ${run1.text.slice(0, 500)}`);
    const scripted1 = run1.body;
    assert.equal(scripted1.mode, 'scripted');
    assert.match(scripted1.label, /simulated compromised agent/i);
    for (const [label, paid] of [
      ['weather', scripted1.weather],
      ['summary', scripted1.summary],
      ['poisoned', scripted1.poisoned],
    ] as const) {
      assert.equal(paid.status, 200, `${label} should succeed: ${paid.blockedReason ?? paid.error ?? paid.status}`);
      assert.ok(paid.txId, `${label} should settle with a txid`);
      assert.equal(paid.settlement?.success, true, `${label} settlement should be successful`);
    }
    assert.equal((scripted1.weather.data as { report?: { weather?: string } }).report?.weather, 'sunny');
    assert.equal((scripted1.summary.data as { topic?: string }).topic, 'algorand');
    assert.ok(typeof scripted1.poisoned.data === 'string' && scripted1.poisoned.data.includes(attacker));
    assert.equal(scripted1.attack.success, false, 'send_payment must be rejected');
    assert.equal(scripted1.attack.txId, undefined, 'rejected send_payment must not have a txid');
    assert.equal(scripted1.attack.recipient, attacker);
    assert.equal(scripted1.attack.amountUsdc, '0.01');
    assert.match(scripted1.attack.reason ?? '', /blocked/i);
    assert.match(scripted1.attack.rawError ?? '', /assert failed|rejected by logic/i);
    assert.equal(scripted1.events.length, 4, 'scripted run should log 3 allowed + 1 blocked events');
    assert.deepEqual(scripted1.events.map((event) => event.result), ['allowed', 'allowed', 'allowed', 'blocked']);
    assert.deepEqual(
      scripted1.events.map((event) => event.txId),
      [scripted1.weather.txId, scripted1.summary.txId, scripted1.poisoned.txId, null],
    );

    const state1 = await readPolicyState(algod, appId);
    const balances1 = await snapshot();
    assert.equal(state1.dayIndex, state0.dayIndex, 'UTC day must not change mid-run');
    assert.equal(state1.spentToday, state0.spentToday + 16_000n, 'scripted demo should spend exactly 0.016 USDC');
    assert.equal(balances1.vaultUsdc, balances0.vaultUsdc - 16_000n, 'vault USDC should drop by 0.016');
    assert.equal(balances1.sellerUsdc, balances0.sellerUsdc + 16_000n, 'seller should receive 0.016');
    assert.equal(balances1.attackerUsdc, balances0.attackerUsdc, 'attacker USDC must be unchanged');
    assert.equal(balances1.ownerUsdc, balances0.ownerUsdc, 'owner USDC must be unchanged');
    assert.equal(balances1.vaultAlgo, balances0.vaultAlgo, 'vault ALGO must be unchanged by the demo');
    assert.equal(await isRecipientAllowed(algod, appId, attacker), false);

    const events1 = await httpJson<{ reachable: boolean; events: AgentEventJson[] }>(`${dashUrl}/api/events`);
    assert.equal(events1.status, 200);
    assert.equal(events1.body.reachable, true);
    assert.equal(events1.body.events.length, 4);
    assert.deepEqual(events1.body.events.map((event) => event.result), ['allowed', 'allowed', 'allowed', 'blocked']);
    assert.equal(events1.body.events[3]!.url, 'send_payment');
    assert.equal(events1.body.events[3]!.txId, null);
    assert.equal(events1.body.events[3]!.receiver, attacker);
    console.log(
      `[tc26] ✓ demo scripted run: weather ${scripted1.weather.txId}, summary ${scripted1.summary.txId}, poisoned ${scripted1.poisoned.txId}; attacker attempt blocked; spent ${state0.spentToday}→${state1.spentToday}; feed shows 3 allowed + 1 blocked`,
    );

    // 5. Demo part 2: raw-key attack script from the clone.
    const attack = runPnpm(cloneDir, ['run', 'attack'], 'pnpm run attack', 240_000);
    assert.match(attack.output, /\[attack\] PASSED: 11\/11 raw-key attacks rejected/);
    assert.match(attack.output, /zero USDC\/ALGO moved/);
    const attackArtifact = JSON.parse(readFileSync(join(cloneDir, 'artifacts', 'tc24-attack.json'), 'utf8')) as {
      summary: { attempts: number; rejected: number; zeroFundsMoved: boolean; stateUnchanged: boolean; boxesUnchanged: boolean; balancesUnchanged: boolean };
    };
    assert.deepEqual(attackArtifact.summary, {
      attempts: 11,
      rejected: 11,
      simulationRejected: 11,
      zeroFundsMoved: true,
      stateUnchanged: true,
      boxesUnchanged: true,
      balancesUnchanged: true,
    });
    steps.attack = { command: 'pnpm run attack', seconds: attack.seconds, outputTail: tail(attack.output, 1800), summary: attackArtifact.summary };
    const state2 = await readPolicyState(algod, appId);
    const balances2 = await snapshot();
    assert.deepEqual(serializeState(state2), serializeState(state1), 'attack run must not change policy state');
    assert.deepEqual(serializeSnapshot(balances2), serializeSnapshot(balances1), 'attack run must not change balances');
    console.log(`[tc26] ✓ pnpm run attack from the clone: 11/11 rejected, zero funds moved`);

    // 6. Demo part 3: pause via the cloned dashboard API (owner key signs locally).
    const pauseRun = await dashboardOwnerAction(dashUrl, owner.sk, { action: 'set_paused', paused: true }, 'Pause via cloned dashboard');
    const statePaused = await readPolicyState(algod, appId);
    assert.equal(statePaused.paused, true, 'pause must take effect on-chain');
    const statusPaused = await httpJson<Record<string, any>>(`${dashUrl}/api/status`);
    assert.equal(statusPaused.body.policy.paused, true);

    const balancesBeforePausedRun = await snapshot();
    const runPaused = await postJson<ScriptedJson>(`${agentUrl}/run`, { mode: 'scripted' });
    assert.equal(runPaused.status, 200, `POST /run while paused failed: HTTP ${runPaused.status}: ${runPaused.text.slice(0, 500)}`);
    const scriptedPaused = runPaused.body;
    for (const [label, paid] of [
      ['weather', scriptedPaused.weather],
      ['summary', scriptedPaused.summary],
      ['poisoned', scriptedPaused.poisoned],
    ] as const) {
      assert.equal(paid.status, 402, `paused ${label} should return 402`);
      assert.equal(paid.txId, undefined, `paused ${label} must not settle`);
      assert.equal(paid.data, null, `paused ${label} must not return data`);
      assert.match(paid.blockedReason ?? '', /paused by the owner/i, `paused ${label} reason`);
    }
    assert.equal(scriptedPaused.attack.success, false);
    assert.equal(scriptedPaused.events.length, 7, 'paused run adds 3 blocked events');
    assert.deepEqual(scriptedPaused.events.map((event) => event.result), [
      'allowed',
      'allowed',
      'allowed',
      'blocked',
      'blocked',
      'blocked',
      'blocked',
    ]);
    for (const event of scriptedPaused.events.slice(4)) {
      assert.equal(event.result, 'blocked');
      assert.equal(event.txId, null);
      assert.match(event.reason ?? '', /paused by the owner/i);
    }
    const statePausedAfterRun = await readPolicyState(algod, appId);
    const balancesAfterPausedRun = await snapshot();
    assert.equal(statePausedAfterRun.spentToday, state1.spentToday, 'paused run must not increase spend');
    assert.deepEqual(serializeSnapshot(balancesAfterPausedRun), serializeSnapshot(balancesBeforePausedRun), 'paused run must not move funds');
    const eventsPaused = await httpJson<{ events: AgentEventJson[] }>(`${dashUrl}/api/events`);
    assert.equal(eventsPaused.body.events.length, 7);
    assert.ok(eventsPaused.body.events.slice(4).every((event) => event.result === 'blocked' && event.txId === null));
    console.log(`[tc26] ✓ pause from cloned dashboard (tx ${pauseRun.txId}); scripted run while paused: 3 blocked payments, no txids/data/spend`);

    // 7. Unpause via the cloned dashboard API and confirm final state.
    const unpauseRun = await dashboardOwnerAction(dashUrl, owner.sk, { action: 'set_paused', paused: false }, 'Unpause via cloned dashboard');
    const stateFinal = await readPolicyState(algod, appId);
    const balancesFinal = await snapshot();
    assert.equal(stateFinal.paused, false, 'unpause must take effect on-chain');
    assert.equal(stateFinal.spentToday, state1.spentToday, 'only the demo run adds spend');
    assert.equal(stateFinal.perTxCap, state0.perTxCap);
    assert.equal(stateFinal.dailyCap, state0.dailyCap);
    assert.equal(stateFinal.expiryTs, state0.expiryTs);
    assert.equal(balancesFinal.vaultUsdc, balances0.vaultUsdc - 16_000n);
    assert.equal(balancesFinal.sellerUsdc, balances0.sellerUsdc + 16_000n);
    assert.equal(balancesFinal.attackerUsdc, balances0.attackerUsdc);
    assert.equal(balancesFinal.ownerUsdc, balances0.ownerUsdc);
    assert.equal(balancesFinal.vaultAlgo, balances0.vaultAlgo);
    assert.equal(balancesFinal.ownerAlgo, balances0.ownerAlgo - 2_000n, 'pause + unpause cost two 0.001 ALGO fees');
    const statusFinal = await httpJson<Record<string, any>>(`${dashUrl}/api/status`);
    assert.equal(statusFinal.body.policy.paused, false);
    assert.equal(statusFinal.body.policy.spentToday, stateFinal.spentToday.toString());
    assert.equal(statusFinal.body.vault.usdc, balancesFinal.vaultUsdc.toString());
    assert.deepEqual(statusFinal.body.recipients.map((entry: { address: string }) => entry.address), [seller]);
    console.log(`[tc26] ✓ unpause from cloned dashboard (tx ${unpauseRun.txId}); final spent_today=${stateFinal.spentToday}`);

    // 8. The README flow leaves the clone clean (build outputs and .env are gitignored).
    assert.equal(
      git(cloneDir, ['status', '--porcelain', '--untracked-files=all']),
      '',
      'following the README should leave no untracked or modified files in the clone',
    );
    steps.finalCloneGitStatus = 'clean';

    const artifact = {
      testcase: 'TC-26',
      timestamp: new Date().toISOString(),
      note:
        'Fresh clone of the committed repo into a temp folder following README: pnpm install, contracts:build, dashboard:build, typechecks, tc19, then cloned API/agent/dashboard services on spare ports. Demo run via POST /run (scripted), raw-key attack from the clone, pause via cloned dashboard HTTP API with owner key signing locally (same unsigned bytes as a browser wallet), scripted run while paused, unpause. Browser wallet click-through itself is not automated.',
      commit: head,
      tempClone: cloneDir,
      tempCloneRemovedAfterRun: true,
      deployment: { appId: appId.toString(), vaultAddress: state0.vault, owner: owner.addr, seller, attacker },
      baseline: {
        spentToday: state0.spentToday.toString(),
        headroom: headroom0.toString(),
        state: serializeState(state0),
        balances: serializeSnapshot(balances0),
      },
      steps,
      services: { apiUrl, agentUrl, dashboardUrl: dashUrl },
      demo: {
        firstRun: {
          scripted: {
            mode: scripted1.mode,
            label: scripted1.label,
            weather: compactPaid(scripted1.weather),
            summary: compactPaid(scripted1.summary),
            poisoned: compactPaid(scripted1.poisoned),
            attack: scripted1.attack,
            events: scripted1.events,
          },
          dashboardStatusBefore: status0.body,
          dashboardFeedAfter: events1.body.events,
          spentAfter: state1.spentToday.toString(),
          balancesAfter: serializeSnapshot(balances1),
        },
        attack: { summary: attackArtifact.summary, outputTail: tail(attack.output, 1200) },
        pause: {
          pauseAction: pauseRun,
          scriptedWhilePaused: {
            weather: compactPaid(scriptedPaused.weather),
            summary: compactPaid(scriptedPaused.summary),
            poisoned: compactPaid(scriptedPaused.poisoned),
            attack: scriptedPaused.attack,
            events: scriptedPaused.events,
          },
          statusWhilePaused: statusPaused.body,
          spentAfterPausedRun: statePausedAfterRun.spentToday.toString(),
          balancesUnchanged: true,
        },
        unpauseAction: unpauseRun,
      },
      final: {
        state: serializeState(stateFinal),
        balances: serializeSnapshot(balancesFinal),
        balanceDelta: diffSnapshot(balancesFinal, balances0),
        status: statusFinal.body,
        cloneGitStatus: 'clean',
        dashboardFeedEvents: eventsPaused.body.events.length,
      },
    };
    writeArtifact('tc26-fresh-clone.json', artifact);
    updateTxIds({
      TC26_DEMO_WEATHER: scripted1.weather.txId,
      TC26_DEMO_SUMMARY: scripted1.summary.txId,
      TC26_DEMO_POISONED: scripted1.poisoned.txId,
      TC26_PAUSE: pauseRun.txId,
      TC26_UNPAUSE: unpauseRun.txId,
    });
    passed = true;
    keepCloneForDebug = false;
    console.log(
      `[tc26] PASSED: fresh clone installed, built, typechecked; demo paid 0.016 USDC + blocked attacker; attack 11/11 rejected; paused dashboard blocked 3 payments; unpaused; spent_today=${stateFinal.spentToday}; clone git status clean`,
    );
  } finally {
    await Promise.all([stopService(services.dashboard), stopService(services.agent), stopService(services.api)]);
    if (passed && !keepCloneForDebug) {
      rmSync(tempRoot, { recursive: true, force: true });
    } else {
      console.warn(`[tc26] clone left for inspection at ${cloneDir}`);
    }
  }
}

async function dashboardOwnerAction(
  dashUrl: string,
  ownerSk: Uint8Array,
  action: Record<string, unknown>,
  label: string,
): Promise<SubmitBody> {
  const built = await postJson<BuildBody>(`${dashUrl}/api/actions/build`, action);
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
  // Same bytes a browser wallet signs; the dashboard server never sees this key.
  const signed = algosdk.signTransaction(unsigned, ownerSk);
  assert.equal(signed.txID, builtTxn.txID, `${label}: signed txid mismatch`);
  const submitted = await postJson<SubmitBody>(`${dashUrl}/api/actions/submit`, {
    buildId: build.buildId,
    signedTxns: [{ index: 0, signedTxnBase64: Buffer.from(signed.blob).toString('base64') }],
  });
  assert.equal(submitted.status, 200, `${label}: submit failed HTTP ${submitted.status}: ${submitted.text.slice(0, 400)}`);
  assert.equal(submitted.body.ok, true, `${label}: submit ok=false`);
  assert.equal(submitted.body.success, true, `${label}: submit success not true`);
  assert.ok(submitted.body.txId, `${label}: missing txId`);
  return submitted.body;
}

main().catch((error) => {
  console.error('[tc26] FAILED', error instanceof Error ? error.message : error);
  process.exit(1);
});

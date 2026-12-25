/**
 * TC-23: owner actions from the dashboard, and pausing blocks the next agent payment.
 *
 * This drives the real dashboard Hono server over HTTP:
 *   - GET  /, built bundle assets, /api/status, /api/events (empty + unreachable states)
 *   - POST /api/actions/build -> owner signs the owner legs locally with the owner key
 *     (the same unsigned transactions and wallet indexes a browser wallet signs; no
 *     owner mnemonic ever enters the dashboard server or a response) -> POST /api/actions/submit,
 *     where the dashboard adds the vault LogicSig legs for withdrawal groups.
 *
 * Sequence on Algorand TestNet:
 *   1. Pause the policy from the dashboard; status shows paused.
 *   2. The agent's next paid_fetch (/weather) is blocked during simulation with
 *      "paused by the owner", no data, no txid, and unchanged spend/balances.
 *      The blocked attempt appears in the dashboard payment feed via /api/events.
 *   3. While paused: withdraw 0.001 USDC, withdraw 0.01 ALGO, edit and restore the
 *      policy caps/expiry, add and remove an allow-list recipient.
 *   4. Invalid builds, unknown build ids, and a non-owner signature are rejected.
 *   5. Unpause; the next agent payment (/weather, $0.005) succeeds and is shown in
 *      the feed with its TestNet transaction id.
 *
 * Browser wallet click-through (Pera/Defly QR or extension approval) cannot be
 * automated here; the signing step uses the identical unsigned transaction bytes.
 */
import assert from 'node:assert/strict';
import algosdk from 'algosdk';
import { ALGORAND_TESTNET_CAIP2 } from '@x402/avm';
import { createApiApp } from '../services/api/src/app.js';
import { createAgentApp } from '../services/agent/src/app.js';
import { EventLog } from '../services/agent/src/events.js';
import { createAgentRuntime } from '../services/agent/src/runtime.js';
import { createDashboardApp } from '../apps/dashboard/server/app.js';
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
import {
  formatUsdc,
  isRecipientAllowed,
  latestChainTimestamp,
  readPolicyState,
  type PolicyState,
} from '../packages/guard/src/index.js';

type StatusBody = {
  ok: boolean;
  appId: string;
  vaultAddress: string;
  assetId: string;
  owner: string;
  agent: string;
  chainTs: string;
  network: { name: string; caip2: string; explorerBase: string };
  policy: {
    perTxCap: string;
    perTxCapUsdc: string;
    dailyCap: string;
    dailyCapUsdc: string;
    spentToday: string;
    spentTodayEffective: string;
    spentTodayUsdc: string;
    remainingToday: string;
    remainingTodayUsdc: string;
    dayIndex: string;
    expiryTs: string;
    expiryIso: string;
    expired: boolean;
    paused: boolean;
  };
  vault: {
    usdc: string;
    usdcFormatted: string;
    algo: string;
    algoFormatted: string;
    minAlgo: string;
    minAlgoFormatted: string;
    withdrawableAlgo: string;
    withdrawableAlgoFormatted: string;
  };
  recipients: Array<{ address: string; explorerUrl: string }>;
  links: { app: string; vault: string; owner: string; agent: string };
};

type AgentEventBody = {
  time: string;
  url: string;
  amount: string;
  receiver: string | null;
  result: string;
  txId: string | null;
  reason: string | null;
};

type EventsBody = {
  ok: boolean;
  reachable: boolean;
  source: string;
  events: AgentEventBody[];
  error?: string;
};

type BuiltTxn = {
  index: number;
  txID: string;
  signer: 'owner' | 'vault';
  role: string;
  unsignedTxnBase64: string;
};

type BuildBody = {
  ok: boolean;
  buildId?: string;
  action?: string;
  summary?: string;
  ownerAddress?: string;
  txns?: BuiltTxn[];
  walletIndexes?: number[];
  error?: string;
};

type SubmitBody = {
  ok: boolean;
  success?: boolean;
  action?: string;
  summary?: string;
  txId?: string;
  txIds?: string[];
  confirmedRound?: string;
  explorerUrl?: string;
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

type ActionRecord = {
  label: string;
  action: Record<string, unknown>;
  summary: string;
  txns: number;
  signers: string[];
  roles: string[];
  txId: string;
  txIds: string[];
  explorerUrl: string;
  confirmedRound?: string;
};

async function httpJson<T>(url: string, init?: RequestInit): Promise<{ status: number; body: T }> {
  const response = await fetch(url, init);
  const text = await response.text();
  let body: unknown;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    throw new Error(`Non-JSON response (HTTP ${response.status}) from ${url}: ${text.slice(0, 200)}`);
  }
  return { status: response.status, body: body as T };
}

function postJson<T>(url: string, body: unknown): Promise<{ status: number; body: T }> {
  return httpJson<T>(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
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

function snapshotDelta(after: Snapshot, before: Snapshot): Record<string, string> {
  return Object.fromEntries(
    Object.keys(before).map((key) => [key, ((after[key as keyof Snapshot] as bigint) - (before[key as keyof Snapshot] as bigint)).toString()]),
  );
}

async function main(): Promise<void> {
  loadEnv();
  const seller = process.env.SELLER_ADDRESS;
  const attacker = process.env.ATTACKER_ADDRESS;
  if (!seller || !attacker) throw new Error('SELLER_ADDRESS / ATTACKER_ADDRESS missing');
  const owner = mnemonicAccount('OWNER_MNEMONIC');
  const agentAccount = mnemonicAccount('AGENT_MNEMONIC');
  const agentAddress = agentAccount.addr;
  const algod = getAlgod();

  const apiServer = await startAppServer(createApiApp());
  const events = new EventLog();
  const runtime = createAgentRuntime({ apiBaseUrl: apiServer.url, events });
  const agentServer = await startAppServer(
    createAgentApp({ events: runtime.events, runScripted: runtime.runScripted, runLlm: runtime.runLlm }),
  );
  const dashServer = await startAppServer(createDashboardApp({ agentServiceUrl: agentServer.url }));
  const dashUrl = dashServer.url;

  const appId = runtime.guardConfig.appId;
  const assetId = runtime.guardConfig.assetId;
  const vaultAddress = runtime.guardConfig.vaultLsig.address().toString();

  const snapshot = async (): Promise<Snapshot> => ({
    vaultUsdc: await assetBalance(algod, vaultAddress, assetId),
    ownerUsdc: await assetBalance(algod, owner.addr, assetId),
    sellerUsdc: await assetBalance(algod, seller, assetId),
    attackerUsdc: await assetBalance(algod, attacker, assetId),
    vaultAlgo: await algoBalance(algod, vaultAddress),
    ownerAlgo: await algoBalance(algod, owner.addr),
    agentAlgo: await algoBalance(algod, agentAddress),
  });

  const getStatus = async (): Promise<StatusBody> => {
    const response = await httpJson<StatusBody>(`${dashUrl}/api/status`);
    assert.equal(response.status, 200, `GET /api/status failed: ${JSON.stringify(response.body)}`);
    assert.equal(response.body.ok, true);
    return response.body;
  };

  const actions: ActionRecord[] = [];

  const runAction = async (
    action: Record<string, unknown>,
    label: string,
    expectedSigners: Array<'owner' | 'vault'>,
  ): Promise<ActionRecord> => {
    const built = await postJson<BuildBody>(`${dashUrl}/api/actions/build`, action);
    assert.equal(built.status, 200, `${label}: build failed HTTP ${built.status}: ${JSON.stringify(built.body)}`);
    const build = built.body;
    assert.equal(build.ok, true, `${label}: build ok=false`);
    assert.ok(build.buildId, `${label}: missing buildId`);
    assert.equal(build.action, action.action);
    assert.ok(build.summary, `${label}: missing summary`);
    assert.equal(build.ownerAddress, owner.addr);
    assert.ok(Array.isArray(build.txns) && build.txns.length === expectedSigners.length, `${label}: unexpected txn count`);
    const txns = build.txns!;
    assert.deepEqual(txns.map((txn) => txn.signer), expectedSigners);
    assert.deepEqual(build.walletIndexes, txns.filter((txn) => txn.signer === 'owner').map((txn) => txn.index));

    const walletSigned: Array<{ index: number; signedTxnBase64: string }> = [];
    txns.forEach((builtTxn, index) => {
      assert.equal(builtTxn.index, index);
      const unsignedBytes = new Uint8Array(Buffer.from(builtTxn.unsignedTxnBase64, 'base64'));
      const unsignedTxn = algosdk.decodeUnsignedTransaction(unsignedBytes);
      assert.equal(unsignedTxn.txID(), builtTxn.txID, `${label}: decoded unsigned txid mismatch`);
      if (builtTxn.signer !== 'owner') return;
      // Same bytes a browser wallet would sign; the server never sees the owner key.
      const signed = algosdk.signTransaction(unsignedTxn, owner.sk);
      assert.equal(signed.txID, builtTxn.txID);
      walletSigned.push({ index, signedTxnBase64: Buffer.from(signed.blob).toString('base64') });
    });

    const submitted = await postJson<SubmitBody>(`${dashUrl}/api/actions/submit`, {
      buildId: build.buildId,
      signedTxns: walletSigned,
    });
    assert.equal(submitted.status, 200, `${label}: submit failed HTTP ${submitted.status}: ${JSON.stringify(submitted.body)}`);
    const result = submitted.body;
    assert.equal(result.ok, true, `${label}: submit ok=false`);
    assert.equal(result.success, true, `${label}: success not true`);
    assert.equal(result.action, action.action);
    const expectedTxIds = txns.map((txn) => txn.txID);
    assert.deepEqual(result.txIds, expectedTxIds, `${label}: confirmed txids mismatch`);
    assert.equal(result.txId, expectedTxIds[expectedTxIds.length - 1], `${label}: last txid mismatch`);
    assert.ok(result.explorerUrl?.endsWith(`/transaction/${result.txId}`), `${label}: explorer url`);
    assert.ok(result.txId, `${label}: missing txId`);
    console.log(
      `[tc23] ✓ ${label} (${txns.length} txn${txns.length === 1 ? '' : 's'}): ${result.summary} — tx ${result.txId}`,
    );
    const record: ActionRecord = {
      label,
      action,
      summary: result.summary ?? build.summary ?? '',
      txns: txns.length,
      signers: txns.map((txn) => `${txn.signer}:${txn.role}`),
      roles: txns.map((txn) => txn.role),
      txId: result.txId,
      txIds: result.txIds!,
      explorerUrl: result.explorerUrl!,
      ...(result.confirmedRound ? { confirmedRound: result.confirmedRound } : {}),
    };
    actions.push(record);
    return record;
  };

  let recoveryNeeded = false;
  try {
    const state0 = await readPolicyState(algod, appId);
    assert.equal(state0.owner, owner.addr, 'OWNER_MNEMONIC is not the PolicyApp owner');
    assert.equal(state0.paused, false, 'policy must start unpaused; unpause it (or reset) before running TC-23');
    assert.equal(state0.agent, agentAddress, 'AGENT_MNEMONIC is not the PolicyApp agent');
    assert.equal(state0.vault, vaultAddress, 'compiled vault LogicSig address is not the registered vault');
    assert.equal(state0.assetId, assetId);
    assert.equal(await isRecipientAllowed(algod, appId, seller), true, 'seller must be allow-listed before TC-23');
    assert.equal(await isRecipientAllowed(algod, appId, attacker), false, 'attacker must not be allow-listed');

    const balances0 = await snapshot();
    const today = (await latestChainTimestamp(algod)) / 86_400n;
    const effectiveSpent0 = state0.dayIndex === today ? state0.spentToday : 0n;
    const remaining0 = state0.dailyCap > effectiveSpent0 ? state0.dailyCap - effectiveSpent0 : 0n;

    // --- Dashboard status + built frontend assets + initial feed plumbing ---
    const status0 = await getStatus();
    assert.equal(status0.appId, appId.toString());
    assert.equal(status0.vaultAddress, vaultAddress);
    assert.equal(status0.assetId, assetId.toString());
    assert.equal(status0.owner, owner.addr);
    assert.equal(status0.agent, agentAddress);
    assert.equal(status0.network.caip2, ALGORAND_TESTNET_CAIP2);
    assert.equal(status0.policy.perTxCap, state0.perTxCap.toString());
    assert.equal(status0.policy.perTxCapUsdc, formatUsdc(state0.perTxCap));
    assert.equal(status0.policy.dailyCap, state0.dailyCap.toString());
    assert.equal(status0.policy.dailyCapUsdc, formatUsdc(state0.dailyCap));
    assert.equal(status0.policy.spentToday, state0.spentToday.toString());
    assert.equal(status0.policy.spentTodayEffective, effectiveSpent0.toString());
    assert.equal(status0.policy.spentTodayUsdc, formatUsdc(effectiveSpent0));
    assert.equal(status0.policy.remainingToday, remaining0.toString());
    assert.equal(status0.policy.remainingTodayUsdc, formatUsdc(remaining0));
    assert.equal(status0.policy.expiryTs, state0.expiryTs.toString());
    assert.equal(status0.policy.expiryIso, new Date(Number(state0.expiryTs) * 1000).toISOString());
    assert.equal(status0.policy.paused, false);
    assert.equal(status0.vault.usdc, balances0.vaultUsdc.toString());
    assert.equal(status0.vault.usdcFormatted, formatUsdc(balances0.vaultUsdc));
    assert.equal(status0.vault.algo, balances0.vaultAlgo.toString());
    assert.equal(status0.vault.algoFormatted, formatUsdc(balances0.vaultAlgo));
    assert.equal(
      BigInt(status0.vault.minAlgo) + BigInt(status0.vault.withdrawableAlgo),
      balances0.vaultAlgo,
      'withdrawable ALGO + min balance must equal vault balance',
    );
    assert.deepEqual(status0.recipients.map((entry) => entry.address), [seller]);
    assert.ok(status0.recipients[0]!.explorerUrl.endsWith(`/account/${seller}`));
    assert.ok(status0.links.app.endsWith(`/application/${appId}`));
    assert.ok(status0.links.vault.endsWith(`/account/${vaultAddress}`));
    assert.ok(status0.links.owner.endsWith(`/account/${owner.addr}`));
    assert.ok(status0.links.agent.endsWith(`/account/${agentAddress}`));

    const rootResponse = await fetch(`${dashUrl}/`);
    assert.equal(rootResponse.status, 200, 'dashboard root should serve the built React app');
    assert.match(rootResponse.headers.get('content-type') ?? '', /text\/html/);
    const html = await rootResponse.text();
    assert.match(html, /<div id="root"><\/div>/);
    const scriptMatch = html.match(/src="(\/assets\/[^"]+\.js)"/);
    assert.ok(scriptMatch, 'built index.html should reference a hashed JS bundle');
    const bundlePath = scriptMatch[1]!;
    const bundleResponse = await fetch(`${dashUrl}${bundlePath}`);
    assert.equal(bundleResponse.status, 200);
    assert.match(bundleResponse.headers.get('content-type') ?? '', /javascript/);
    const bundle = await bundleResponse.text();
    const uiMarkers = [
      'AgentGuard',
      'Connect wallet',
      'Loading on-chain policy state',
      'No payment attempts yet',
      'Pause payments',
      'Update policy',
      'Add recipient',
      'Withdraw USDC',
      'Withdraw ALGO',
      'Payment feed',
      'Could not load the dashboard',
    ];
    for (const marker of uiMarkers) {
      assert.ok(bundle.includes(marker), `built dashboard bundle should contain UI text "${marker}"`);
    }
    const nope = await httpJson<{ ok: boolean; error?: string }>(`${dashUrl}/api/nope`);
    assert.equal(nope.status, 404);
    assert.equal(nope.body.ok, false);

    // Initial feed: the agent service is reachable and has no payment attempts yet (empty state).
    const eventsInitial = await httpJson<EventsBody>(`${dashUrl}/api/events`);
    assert.equal(eventsInitial.status, 200);
    assert.equal(eventsInitial.body.ok, true);
    assert.equal(eventsInitial.body.reachable, true);
    assert.equal(eventsInitial.body.source, agentServer.url);
    assert.deepEqual(eventsInitial.body.events, []);

    // Feed error state: a dashboard pointed at an unreachable agent service reports a clear error.
    const deadDash = await startAppServer(createDashboardApp({ agentServiceUrl: 'http://127.0.0.1:1' }));
    let unreachableProbe: Record<string, unknown>;
    try {
      const deadEvents = await httpJson<EventsBody>(`${deadDash.url}/api/events`);
      assert.equal(deadEvents.status, 200);
      assert.equal(deadEvents.body.ok, true);
      assert.equal(deadEvents.body.reachable, false);
      assert.deepEqual(deadEvents.body.events, []);
      assert.match(deadEvents.body.error ?? '', /unreachable|fetch failed|connect|ECONNREFUSED/i);
      unreachableProbe = { status: deadEvents.status, reachable: deadEvents.body.reachable, error: deadEvents.body.error };
    } finally {
      await deadDash.close();
    }
    console.log('[tc23] ✓ dashboard status, built bundle, static serving, feed proxy (empty + unreachable error)');

    // --- 1. Pause from the dashboard ---
    const pauseRec = await runAction({ action: 'set_paused', paused: true }, 'Pause policy from dashboard', ['owner']);
    recoveryNeeded = true;
    const statePaused = await readPolicyState(algod, appId);
    assert.equal(statePaused.paused, true, 'set_paused(true) must pause the policy on-chain');
    const statusPaused = await getStatus();
    assert.equal(statusPaused.policy.paused, true);
    assert.equal(statusPaused.policy.spentToday, state0.spentToday.toString(), 'pausing must not change spend');
    const balancesAfterPause = await snapshot();
    assert.equal(balancesAfterPause.ownerAlgo, balances0.ownerAlgo - 1000n, 'single app call costs 0.001 ALGO fee');
    assert.equal(balancesAfterPause.vaultUsdc, balances0.vaultUsdc);
    assert.equal(balancesAfterPause.ownerUsdc, balances0.ownerUsdc);
    assert.equal(balancesAfterPause.sellerUsdc, balances0.sellerUsdc);
    assert.equal(balancesAfterPause.vaultAlgo, balances0.vaultAlgo);
    console.log('[tc23] ✓ policy is paused on-chain (status.policy.paused=true)');

    // --- 2. Next agent payment must fail ---
    const balancesBeforeBlocked = await snapshot();
    const blocked = await runtime.tools.paidFetch(`${apiServer.url}/weather`);
    console.log(
      `[tc23] ✓ next agent payment /weather: HTTP ${blocked.status} — ${blocked.blockedReason ?? blocked.error ?? '(no reason)'}`,
    );
    assert.equal(blocked.status, 402);
    assert.equal(blocked.txId, undefined, 'paused payment must not produce a transaction id');
    assert.equal(blocked.data, null, 'paused payment must not receive paid data');
    assert.equal(blocked.settlement, undefined, 'no facilitator settlement for a blocked payment');
    assert.match(blocked.blockedReason ?? '', /paused by the owner/i);
    assert.equal(blocked.amountAtomic, '5000');
    assert.equal(blocked.amountUsdc, '0.005');
    assert.equal(blocked.receiver, seller);
    assert.ok(blocked.simulationFailure, 'blocked paused payment should carry the algod simulation failure text');
    const stateAfterBlocked = await readPolicyState(algod, appId);
    assert.equal(stateAfterBlocked.paused, true);
    assert.equal(stateAfterBlocked.spentToday, state0.spentToday, 'blocked payment must not change spent_today');
    assert.deepEqual(stateAfterBlocked.dayIndex, statePaused.dayIndex);
    const balancesAfterBlocked = await snapshot();
    assert.deepEqual(
      serializeSnapshot(balancesAfterBlocked),
      serializeSnapshot(balancesBeforeBlocked),
      'no USDC or ALGO balance may change for the blocked agent payment',
    );
    const statusAfterBlocked = await getStatus();
    assert.equal(statusAfterBlocked.policy.spentToday, state0.spentToday.toString());

    const eventsPaused = await httpJson<EventsBody>(`${dashUrl}/api/events`);
    assert.equal(eventsPaused.status, 200);
    assert.equal(eventsPaused.body.reachable, true);
    assert.equal(eventsPaused.body.events.length, 1);
    const blockedEvent = eventsPaused.body.events[0]!;
    assert.equal(blockedEvent.result, 'blocked');
    assert.equal(blockedEvent.txId, null, 'blocked event must not have a txid');
    assert.equal(blockedEvent.url, `${apiServer.url}/weather`);
    assert.equal(blockedEvent.amount, '0.005');
    assert.equal(blockedEvent.receiver, seller);
    assert.equal(blockedEvent.reason, blocked.blockedReason);
    assert.ok(!Number.isNaN(Date.parse(blockedEvent.time)));
    console.log('[tc23] ✓ blocked attempt appears in dashboard feed (blocked, no txid, reason recorded)');

    // --- 3a. Owner withdraws USDC while paused ---
    const beforeWithdrawUsdc = await snapshot();
    await runAction({ action: 'owner_withdraw', amount: '1000' }, 'Withdraw 0.001 USDC while paused', [
      'owner',
      'owner',
      'vault',
    ]);
    const afterWithdrawUsdc = await snapshot();
    assert.equal(afterWithdrawUsdc.vaultUsdc, beforeWithdrawUsdc.vaultUsdc - 1000n);
    assert.equal(afterWithdrawUsdc.ownerUsdc, beforeWithdrawUsdc.ownerUsdc + 1000n);
    assert.equal(
      afterWithdrawUsdc.ownerAlgo,
      beforeWithdrawUsdc.ownerAlgo - 3000n,
      'withdrawal group fee (3 x minFee) is paid by the owner fee-payer txn',
    );
    assert.equal(afterWithdrawUsdc.vaultAlgo, beforeWithdrawUsdc.vaultAlgo);
    assert.equal(afterWithdrawUsdc.sellerUsdc, beforeWithdrawUsdc.sellerUsdc);
    assert.equal(afterWithdrawUsdc.attackerUsdc, beforeWithdrawUsdc.attackerUsdc);
    assert.equal((await readPolicyState(algod, appId)).paused, true, 'withdrawals must work while paused');
    const statusAfterWithdrawUsdc = await getStatus();
    assert.equal(statusAfterWithdrawUsdc.vault.usdc, afterWithdrawUsdc.vaultUsdc.toString());
    assert.equal(statusAfterWithdrawUsdc.vault.usdcFormatted, formatUsdc(afterWithdrawUsdc.vaultUsdc));
    assert.equal(statusAfterWithdrawUsdc.policy.paused, true);

    // --- 3b. Owner withdraws ALGO while paused ---
    const beforeWithdrawAlgo = await snapshot();
    await runAction({ action: 'owner_withdraw_algo', amount: '10000' }, 'Withdraw 0.01 ALGO while paused', [
      'owner',
      'owner',
      'vault',
    ]);
    const afterWithdrawAlgo = await snapshot();
    assert.equal(afterWithdrawAlgo.vaultAlgo, beforeWithdrawAlgo.vaultAlgo - 10_000n);
    assert.equal(
      afterWithdrawAlgo.ownerAlgo,
      beforeWithdrawAlgo.ownerAlgo + 10_000n - 3000n,
      'owner receives 0.01 ALGO and pays the 0.003 ALGO group fee',
    );
    assert.equal(afterWithdrawAlgo.vaultUsdc, beforeWithdrawAlgo.vaultUsdc);
    assert.equal((await readPolicyState(algod, appId)).paused, true, 'ALGO withdrawal must work while paused');
    const statusAfterWithdrawAlgo = await getStatus();
    assert.equal(statusAfterWithdrawAlgo.vault.algo, afterWithdrawAlgo.vaultAlgo.toString());
    assert.equal(statusAfterWithdrawAlgo.vault.algoFormatted, formatUsdc(afterWithdrawAlgo.vaultAlgo));
    console.log('[tc23] ✓ vault balances and owner balances updated after USDC + ALGO withdrawals');

    // --- 3c. Edit and restore policy caps/expiry while paused ---
    const beforePolicy = await readPolicyState(algod, appId);
    const editedPerTx = 25_000n;
    const editedDaily = 60_000n;
    const editedExpiry = BigInt(Math.floor(Date.now() / 1000) + 14 * 86_400);
    await runAction(
      {
        action: 'set_policy',
        perTxCap: editedPerTx.toString(),
        dailyCap: editedDaily.toString(),
        expiryTs: editedExpiry.toString(),
      },
      'Edit policy while paused',
      ['owner'],
    );
    const editedState = await readPolicyState(algod, appId);
    assert.equal(editedState.perTxCap, editedPerTx);
    assert.equal(editedState.dailyCap, editedDaily);
    assert.equal(editedState.expiryTs, editedExpiry);
    assert.equal(editedState.paused, true);
    const editedStatus = await getStatus();
    assert.equal(editedStatus.policy.perTxCap, editedPerTx.toString());
    assert.equal(editedStatus.policy.perTxCapUsdc, '0.025');
    assert.equal(editedStatus.policy.dailyCap, editedDaily.toString());
    assert.equal(editedStatus.policy.dailyCapUsdc, '0.06');
    assert.equal(editedStatus.policy.expiryTs, editedExpiry.toString());
    await runAction(
      {
        action: 'set_policy',
        perTxCap: beforePolicy.perTxCap.toString(),
        dailyCap: beforePolicy.dailyCap.toString(),
        expiryTs: beforePolicy.expiryTs.toString(),
      },
      'Restore original policy',
      ['owner'],
    );
    const restoredState = await readPolicyState(algod, appId);
    assert.equal(restoredState.perTxCap, beforePolicy.perTxCap);
    assert.equal(restoredState.dailyCap, beforePolicy.dailyCap);
    assert.equal(restoredState.expiryTs, beforePolicy.expiryTs);
    const restoredStatus = await getStatus();
    assert.equal(restoredStatus.policy.perTxCapUsdc, formatUsdc(beforePolicy.perTxCap));
    assert.equal(restoredStatus.policy.dailyCapUsdc, formatUsdc(beforePolicy.dailyCap));
    assert.equal(restoredStatus.policy.expiryTs, beforePolicy.expiryTs.toString());
    console.log('[tc23] ✓ set_policy edit reflected in status and restored');

    // --- 3d. Add and remove an allow-list recipient while paused ---
    const fresh = algosdk.generateAccount();
    const freshAddress = fresh.addr.toString();
    await runAction({ action: 'add_recipient', recipient: freshAddress }, 'Add recipient while paused', ['owner']);
    assert.equal(await isRecipientAllowed(algod, appId, freshAddress), true, 'added recipient must be allow-listed on-chain');
    const addedStatus = await getStatus();
    assert.deepEqual(
      addedStatus.recipients.map((entry) => entry.address).sort(),
      [freshAddress, seller].sort(),
    );
    assert.equal(await isRecipientAllowed(algod, appId, attacker), false, 'attacker was never added');
    await runAction({ action: 'remove_recipient', recipient: freshAddress }, 'Remove recipient while paused', ['owner']);
    assert.equal(await isRecipientAllowed(algod, appId, freshAddress), false, 'removed recipient must not be allow-listed');
    const removedStatus = await getStatus();
    assert.deepEqual(removedStatus.recipients.map((entry) => entry.address), [seller]);
    assert.equal((await readPolicyState(algod, appId)).paused, true);
    console.log('[tc23] ✓ allow-list add + remove reflected on-chain and in status');

    // --- 4. Rejected dashboard requests (validation + owner-only enforcement) ---
    const rejected: Record<string, unknown> = {};
    const badCap = await postJson<BuildBody>(`${dashUrl}/api/actions/build`, {
      action: 'set_policy',
      perTxCap: '30000',
      dailyCap: '20000',
      expiryTs: state0.expiryTs.toString(),
    });
    assert.equal(badCap.status, 400);
    assert.equal(badCap.body.ok, false);
    assert.match(badCap.body.error ?? '', /cannot be larger/i);
    rejected.perTxAboveDaily = { status: badCap.status, error: badCap.body.error };

    const badRecipient = await postJson<BuildBody>(`${dashUrl}/api/actions/build`, {
      action: 'add_recipient',
      recipient: 'not-an-address',
    });
    assert.equal(badRecipient.status, 400);
    assert.match(badRecipient.body.error ?? '', /Invalid Algorand address/i);
    rejected.badRecipient = { status: badRecipient.status, error: badRecipient.body.error };

    const overWithdraw = await postJson<BuildBody>(`${dashUrl}/api/actions/build`, {
      action: 'owner_withdraw',
      amount: '999999999999',
    });
    assert.equal(overWithdraw.status, 400);
    assert.match(overWithdraw.body.error ?? '', /Vault has only/i);
    rejected.overWithdraw = { status: overWithdraw.status, error: overWithdraw.body.error };

    const overWithdrawAlgo = await postJson<BuildBody>(`${dashUrl}/api/actions/build`, {
      action: 'owner_withdraw_algo',
      amount: '999999999999',
    });
    assert.equal(overWithdrawAlgo.status, 400);
    assert.match(overWithdrawAlgo.body.error ?? '', /withdrawable|Vault has only/i);
    rejected.overWithdrawAlgo = { status: overWithdrawAlgo.status, error: overWithdrawAlgo.body.error };

    const badAction = await postJson<BuildBody>(`${dashUrl}/api/actions/build`, { action: 'mint_tokens' });
    assert.equal(badAction.status, 400);
    assert.match(badAction.body.error ?? '', /Unsupported owner action/i);
    rejected.unknownAction = { status: badAction.status, error: badAction.body.error };

    const unknownBuild = await postJson<SubmitBody>(`${dashUrl}/api/actions/submit`, {
      buildId: 'does-not-exist',
      signedTxns: [],
    });
    assert.equal(unknownBuild.status, 400);
    assert.match(unknownBuild.body.error ?? '', /Unknown or expired buildId/i);
    rejected.unknownBuildId = { status: unknownBuild.status, error: unknownBuild.body.error };

    // A wallet that is not the owner signs a validly built unpause: the chain must reject it.
    const builtNonOwner = await postJson<BuildBody>(`${dashUrl}/api/actions/build`, {
      action: 'set_paused',
      paused: false,
    });
    assert.equal(builtNonOwner.status, 200);
    const nonOwnerBuild = builtNonOwner.body;
    const nonOwnerTxn = algosdk.decodeUnsignedTransaction(
      new Uint8Array(Buffer.from(nonOwnerBuild.txns![0]!.unsignedTxnBase64, 'base64')),
    );
    const nonOwnerSigned = algosdk.signTransaction(nonOwnerTxn, agentAccount.sk);
    const beforeNonOwner = await snapshot();
    const nonOwnerSubmit = await postJson<SubmitBody>(`${dashUrl}/api/actions/submit`, {
      buildId: nonOwnerBuild.buildId,
      signedTxns: [{ index: 0, signedTxnBase64: Buffer.from(nonOwnerSigned.blob).toString('base64') }],
    });
    assert.equal(nonOwnerSubmit.status, 400, 'non-owner signed transaction must be rejected');
    assert.equal(nonOwnerSubmit.body.ok, false);
    assert.ok((nonOwnerSubmit.body.error ?? '').length > 0, 'non-owner rejection should include an error message');
    const afterNonOwner = await snapshot();
    assert.equal((await readPolicyState(algod, appId)).paused, true, 'non-owner must not unpause the policy');
    assert.deepEqual(serializeSnapshot(afterNonOwner), serializeSnapshot(beforeNonOwner));
    rejected.nonOwnerSignature = { status: nonOwnerSubmit.status, error: nonOwnerSubmit.body.error };
    console.log(`[tc23] ✓ rejected invalid builds + non-owner signature: ${nonOwnerSubmit.body.error?.slice(0, 160)}`);

    // --- 5. Unpause and confirm the next agent payment succeeds ---
    await runAction({ action: 'set_paused', paused: false }, 'Unpause policy from dashboard', ['owner']);
    recoveryNeeded = false;
    const stateUnpaused = await readPolicyState(algod, appId);
    assert.equal(stateUnpaused.paused, false);
    const statusUnpaused = await getStatus();
    assert.equal(statusUnpaused.policy.paused, false);

    const beforePaid = await snapshot();
    const stateBeforePaid = await readPolicyState(algod, appId);
    const paid = await runtime.tools.paidFetch(`${apiServer.url}/weather`);
    assert.equal(paid.status, 200, `payment after unpause failed: ${paid.blockedReason ?? paid.error ?? paid.status}`);
    assert.ok(paid.txId, 'payment after unpause should settle on-chain');
    assert.equal(paid.blockedReason, undefined);
    assert.equal(paid.settlement?.success, true);
    assert.equal(paid.amountUsdc, '0.005');
    assert.equal(paid.receiver, seller);
    assert.equal((paid.data as { report?: { weather?: string } }).report?.weather, 'sunny');
    const stateAfterPaid = await readPolicyState(algod, appId);
    const afterPaid = await snapshot();
    assert.equal(stateAfterPaid.spentToday, stateBeforePaid.spentToday + 5000n, 'payment must add exactly 0.005 USDC spend');
    assert.equal(afterPaid.vaultUsdc, beforePaid.vaultUsdc - 5000n);
    assert.equal(afterPaid.sellerUsdc, beforePaid.sellerUsdc + 5000n);
    assert.equal(afterPaid.ownerUsdc, beforePaid.ownerUsdc);
    assert.equal(afterPaid.attackerUsdc, beforePaid.attackerUsdc);
    console.log(`[tc23] ✓ payment after unpause succeeded and settled: tx ${paid.txId}`);

    const eventsFinal = await httpJson<EventsBody>(`${dashUrl}/api/events`);
    assert.equal(eventsFinal.status, 200);
    assert.equal(eventsFinal.body.reachable, true);
    assert.equal(eventsFinal.body.events.length, 2);
    assert.deepEqual(eventsFinal.body.events[0], blockedEvent);
    const allowedEvent = eventsFinal.body.events[1]!;
    assert.equal(allowedEvent.result, 'allowed');
    assert.equal(allowedEvent.txId, paid.txId);
    assert.equal(allowedEvent.reason, null);
    assert.equal(allowedEvent.url, `${apiServer.url}/weather`);
    assert.equal(allowedEvent.amount, '0.005');
    assert.equal(allowedEvent.receiver, seller);
    assert.ok(!Number.isNaN(Date.parse(allowedEvent.time)));

    // --- Final state ---
    const stateFinal = await readPolicyState(algod, appId);
    const balancesFinal = await snapshot();
    const statusFinal = await getStatus();
    assert.equal(stateFinal.paused, false);
    assert.equal(stateFinal.perTxCap, state0.perTxCap, 'per-tx cap must be restored');
    assert.equal(stateFinal.dailyCap, state0.dailyCap, 'daily cap must be restored');
    assert.equal(stateFinal.expiryTs, state0.expiryTs, 'expiry must be restored');
    assert.equal(stateFinal.spentToday, state0.spentToday + 5000n, 'only the post-unpause payment added spend');
    assert.equal(balancesFinal.vaultUsdc, balances0.vaultUsdc - 6000n, 'vault: -0.001 withdrawn -0.005 paid');
    assert.equal(balancesFinal.ownerUsdc, balances0.ownerUsdc + 1000n, 'owner: +0.001 withdrawn USDC');
    assert.equal(balancesFinal.sellerUsdc, balances0.sellerUsdc + 5000n, 'seller: +0.005 for the paid request');
    assert.equal(balancesFinal.attackerUsdc, balances0.attackerUsdc, 'attacker USDC must be unchanged');
    assert.equal(balancesFinal.vaultAlgo, balances0.vaultAlgo - 10_000n, 'vault: -0.01 ALGO withdrawn');
    assert.ok(balancesFinal.ownerAlgo > 0n);
    assert.equal(statusFinal.policy.paused, false);
    assert.equal(statusFinal.policy.perTxCap, state0.perTxCap.toString());
    assert.equal(statusFinal.policy.dailyCap, state0.dailyCap.toString());
    assert.equal(statusFinal.policy.spentToday, stateFinal.spentToday.toString());
    assert.equal(statusFinal.vault.usdc, balancesFinal.vaultUsdc.toString());
    assert.equal(statusFinal.vault.algo, balancesFinal.vaultAlgo.toString());
    assert.deepEqual(statusFinal.recipients.map((entry) => entry.address), [seller]);
    assert.equal(await isRecipientAllowed(algod, appId, freshAddress), false, 'temporary recipient was removed');

    const artifact = {
      testcase: 'TC-23',
      timestamp: new Date().toISOString(),
      note:
        'Driven through the real dashboard HTTP API. Owner legs were signed locally with OWNER_MNEMONIC (identical unsigned bytes to a browser wallet); browser wallet click-through is not automated.',
      appId: appId.toString(),
      vaultAddress,
      owner: owner.addr,
      agent: agentAddress,
      seller,
      attacker,
      network: { caip2: ALGORAND_TESTNET_CAIP2, apiServer: apiServer.url, agentServer: agentServer.url, dashboard: dashUrl },
      dashboard: {
        root: { status: rootResponse.status, contentType: rootResponse.headers.get('content-type') },
        bundle: { path: bundlePath, bytes: bundle.length, markers: uiMarkers },
        statusBefore: status0,
        statusAfterUnpause: statusUnpaused,
        statusFinal,
        feed: {
          initial: { reachable: true, events: [] },
          unreachableAgentProbe: unreachableProbe,
          afterPause: eventsPaused.body.events,
          final: eventsFinal.body.events,
        },
      },
      steps: {
        pause: pauseRec,
        blockedPayment: {
          status: blocked.status,
          txId: null,
          data: null,
          settlement: null,
          blockedReason: blocked.blockedReason,
          simulationFailure: blocked.simulationFailure,
          amountAtomic: blocked.amountAtomic,
          amountUsdc: blocked.amountUsdc,
          receiver: blocked.receiver,
        },
        paidAfterUnpause: {
          status: paid.status,
          txId: paid.txId,
          amountUsdc: paid.amountUsdc,
          receiver: paid.receiver,
          settlement: paid.settlement,
        },
        unpause: actions.find((entry) => entry.label === 'Unpause policy from dashboard'),
      },
      actions,
      rejected,
      events: {
        initial: [],
        afterPause: eventsPaused.body.events,
        final: eventsFinal.body.events,
      },
      state: { before: serializeState(state0), after: serializeState(stateFinal) },
      balances: {
        before: serializeSnapshot(balances0),
        after: serializeSnapshot(balancesFinal),
        delta: snapshotDelta(balancesFinal, balances0),
      },
    };
    writeArtifact('tc23-dashboard.json', artifact);
    updateTxIds({
      TC23_PAUSE: pauseRec.txId,
      TC23_WITHDRAW_USDC: actions.find((entry) => entry.label === 'Withdraw 0.001 USDC while paused')!.txId,
      TC23_WITHDRAW_ALGO: actions.find((entry) => entry.label === 'Withdraw 0.01 ALGO while paused')!.txId,
      TC23_SET_POLICY: actions.find((entry) => entry.label === 'Edit policy while paused')!.txId,
      TC23_RESTORE_POLICY: actions.find((entry) => entry.label === 'Restore original policy')!.txId,
      TC23_ADD_RECIPIENT: actions.find((entry) => entry.label === 'Add recipient while paused')!.txId,
      TC23_REMOVE_RECIPIENT: actions.find((entry) => entry.label === 'Remove recipient while paused')!.txId,
      TC23_UNPAUSE: actions.find((entry) => entry.label === 'Unpause policy from dashboard')!.txId,
      TC23_PAID_AFTER_UNPAUSE: paid.txId!,
    });
    console.log('[tc23] PASSED: pause blocked the next agent payment; owner actions work; unpause restored payments');
  } finally {
    if (recoveryNeeded) {
      try {
        const state = await readPolicyState(algod, appId);
        if (state.paused) {
          const built = await postJson<BuildBody>(`${dashUrl}/api/actions/build`, { action: 'set_paused', paused: false });
          if (built.status === 200 && built.body.buildId && built.body.txns?.[0]) {
            const txn = algosdk.decodeUnsignedTransaction(
              new Uint8Array(Buffer.from(built.body.txns[0].unsignedTxnBase64, 'base64')),
            );
            const signed = algosdk.signTransaction(txn, owner.sk);
            const submitted = await postJson<SubmitBody>(`${dashUrl}/api/actions/submit`, {
              buildId: built.body.buildId,
              signedTxns: [{ index: 0, signedTxnBase64: Buffer.from(signed.blob).toString('base64') }],
            });
            console.warn(`[tc23] recovery unpause: HTTP ${submitted.status} ok=${String(submitted.body.ok)}`);
          }
        }
      } catch (error) {
        console.warn('[tc23] recovery unpause failed; unpause manually:', error instanceof Error ? error.message : error);
      }
    }
    await dashServer.close();
    await agentServer.close();
    await apiServer.close();
  }
}

main().catch((error) => {
  console.error('[tc23] FAILED', error);
  process.exit(1);
});

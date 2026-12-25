/**
 * Hono backend for the AgentGuard owner dashboard (Algorand TestNet).
 *
 * It reads PolicyApp state, vault balances and allow-list boxes from algod,
 * proxies the agent service's payment feed, builds unsigned owner transactions
 * for policy edits / allow-list edits / pause / withdrawals, and submits them
 * after the owner's browser wallet signs the owner legs. Vault LogicSig legs of
 * withdrawal groups are signed here with the compiled vault bytecode (no owner
 * key or mnemonic ever reaches the browser or this server's HTTP responses).
 */
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import algosdk from 'algosdk';
import { Hono } from 'hono';
import { ALGORAND_TESTNET_CAIP2, USDC_TESTNET_ASA_ID } from '@x402/avm';
import {
  accountAssetBalance,
  buildOwnerActionTxns,
  formatUsdc,
  getErrorMessage,
  latestChainTimestamp,
  loadRepoEnv,
  loadVaultLsig,
  readPolicyState,
  type OwnerActionInput,
} from '../../../packages/guard/src/index.js';

export type DashboardOptions = {
  algod?: algosdk.Algodv2;
  appId?: bigint;
  assetId?: bigint;
  vaultAddress?: string;
  vaultLsig?: algosdk.LogicSigAccount;
  agentServiceUrl?: string;
  distDir?: string;
  explorerBase?: string;
  pendingTtlMs?: number;
};

type PendingAction = {
  buildId: string;
  createdAt: number;
  expiresAt: number;
  action: OwnerActionInput['action'];
  summary: string;
  txns: algosdk.Transaction[];
  signers: Array<'owner' | 'vault'>;
  roles: string[];
};

type PendingBuild = Omit<PendingAction, 'buildId' | 'createdAt' | 'expiresAt'> & { txns: algosdk.Transaction[] };

const ALLOW_PREFIX = new TextEncoder().encode('allow:');

function defaultDistDir(): string {
  return fileURLToPath(new URL('../dist', import.meta.url));
}

async function readJsonBody(c: { req: { json: () => Promise<unknown> } }): Promise<Record<string, unknown>> {
  try {
    const body = await c.req.json();
    if (body && typeof body === 'object' && !Array.isArray(body)) return body as Record<string, unknown>;
    throw new Error('Request body must be a JSON object');
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error('Request body is not valid JSON');
    throw error;
  }
}

function uintToDecimal(value: bigint): string {
  // USDC and ALGO both use 6 decimals; formatUsdc renders 6-decimal atomic units.
  return formatUsdc(value);
}

export function createDashboardApp(options: DashboardOptions = {}): Hono {
  loadRepoEnv();
  const algod =
    options.algod ??
    new algosdk.Algodv2(
      process.env.ALGOD_TOKEN || '',
      process.env.ALGOD_SERVER || 'https://testnet-api.algonode.cloud',
      process.env.ALGOD_PORT || '443',
    );
  const rawAppId = options.appId ?? (process.env.APP_ID ? BigInt(process.env.APP_ID) : undefined);
  if (rawAppId === undefined) throw new Error('Missing required environment variable: APP_ID');
  const rawAssetId = options.assetId ?? BigInt(process.env.USDC_ASA_ID || USDC_TESTNET_ASA_ID);
  const vaultLsig = options.vaultLsig ?? loadVaultLsig();
  const vaultAddress = options.vaultAddress ?? process.env.VAULT_ADDRESS ?? vaultLsig.address().toString();
  if (vaultAddress !== vaultLsig.address().toString()) {
    throw new Error(
      `VAULT_ADDRESS ${vaultAddress} does not match the compiled vault LogicSig ${vaultLsig.address().toString()}; run pnpm run setup/reset or rebuild the vault artifact`,
    );
  }
  const appId: bigint = rawAppId;
  const assetId: bigint = rawAssetId;
  const explorerBase = (options.explorerBase ?? process.env.LORA_EXPLORER_BASE ?? 'https://lora.algokit.io/testnet').replace(/\/+$/, '');
  const agentServiceUrl = (options.agentServiceUrl ?? process.env.AGENT_SERVICE_URL ?? 'http://127.0.0.1:4022').replace(/\/+$/, '');
  const distDir = options.distDir ?? defaultDistDir();
  const pendingTtlMs = options.pendingTtlMs ?? 10 * 60 * 1000;
  const pending = new Map<string, PendingAction>();

  function prunePending(): void {
    const now = Date.now();
    for (const [buildId, item] of pending) {
      if (item.expiresAt <= now) pending.delete(buildId);
    }
  }

  async function listRecipients(): Promise<string[]> {
    const recipients: string[] = [];
    let nextToken: string | undefined;
    for (let page = 0; page < 20; page++) {
      let query = algod.getApplicationBoxes(appId).limit(1000);
      if (nextToken) query = query.next(nextToken);
      const res = (await query.do()) as unknown as { boxes?: Array<{ name?: Uint8Array | string }>; nextToken?: string };
      for (const box of res.boxes ?? []) {
        const raw = box.name;
        const name =
          typeof raw === 'string'
            ? new Uint8Array(Buffer.from(raw, 'base64'))
            : raw instanceof Uint8Array
              ? raw
              : new Uint8Array();
        if (name.length !== ALLOW_PREFIX.length + 32) continue;
        let matchesPrefix = true;
        for (let i = 0; i < ALLOW_PREFIX.length; i++) {
          if (name[i] !== ALLOW_PREFIX[i]) {
            matchesPrefix = false;
            break;
          }
        }
        if (!matchesPrefix) continue;
        recipients.push(algosdk.encodeAddress(name.subarray(ALLOW_PREFIX.length)));
      }
      if (!res.nextToken) break;
      nextToken = res.nextToken;
    }
    return recipients.sort();
  }

  async function statusPayload(): Promise<Record<string, unknown>> {
    const state = await readPolicyState(algod, appId);
    const nowTs = await latestChainTimestamp(algod);
    const today = nowTs / 86_400n;
    const effectiveSpent = state.dayIndex === today ? state.spentToday : 0n;
    const remainingToday = state.dailyCap > effectiveSpent ? state.dailyCap - effectiveSpent : 0n;
    const expired = nowTs >= state.expiryTs;

    const vaultUsdc = await accountAssetBalance(algod, vaultAddress, assetId);
    let vaultAlgo = 0n;
    let vaultMinAlgo = 0n;
    try {
      const info = (await algod.accountInformation(vaultAddress).do()) as unknown as {
        amount?: bigint | number;
        minBalance?: bigint | number;
      };
      vaultAlgo = BigInt(info.amount ?? 0);
      vaultMinAlgo = BigInt(info.minBalance ?? 0);
    } catch {
      // Leave zeroes; the UI shows a warning-free 0 rather than failing all status reads.
    }
    const withdrawableAlgo = vaultAlgo > vaultMinAlgo ? vaultAlgo - vaultMinAlgo : 0n;

    let recipients: string[] = [];
    let recipientsError: string | undefined;
    try {
      recipients = await listRecipients();
    } catch (error) {
      recipientsError = `Could not list allow-list boxes: ${getErrorMessage(error)}`;
    }

    const accountLink = (address: string) => `${explorerBase}/account/${address}`;

    return {
      ok: true,
      time: new Date().toISOString(),
      network: { name: 'Algorand TestNet', caip2: ALGORAND_TESTNET_CAIP2, explorerBase },
      appId: appId.toString(),
      vaultAddress,
      assetId: assetId.toString(),
      owner: state.owner,
      agent: state.agent,
      chainTs: nowTs.toString(),
      policy: {
        perTxCap: state.perTxCap.toString(),
        perTxCapUsdc: uintToDecimal(state.perTxCap),
        dailyCap: state.dailyCap.toString(),
        dailyCapUsdc: uintToDecimal(state.dailyCap),
        spentToday: state.spentToday.toString(),
        spentTodayEffective: effectiveSpent.toString(),
        spentTodayUsdc: uintToDecimal(effectiveSpent),
        remainingToday: remainingToday.toString(),
        remainingTodayUsdc: uintToDecimal(remainingToday),
        dayIndex: state.dayIndex.toString(),
        expiryTs: state.expiryTs.toString(),
        expiryIso: new Date(Number(state.expiryTs) * 1000).toISOString(),
        expired,
        paused: state.paused,
      },
      vault: {
        usdc: vaultUsdc.toString(),
        usdcFormatted: uintToDecimal(vaultUsdc),
        algo: vaultAlgo.toString(),
        algoFormatted: uintToDecimal(vaultAlgo),
        minAlgo: vaultMinAlgo.toString(),
        minAlgoFormatted: uintToDecimal(vaultMinAlgo),
        withdrawableAlgo: withdrawableAlgo.toString(),
        withdrawableAlgoFormatted: uintToDecimal(withdrawableAlgo),
      },
      recipients: recipients.map((address) => ({ address, explorerUrl: accountLink(address) })),
      ...(recipientsError ? { recipientsError } : {}),
      links: {
        app: `${explorerBase}/application/${appId}`,
        vault: accountLink(vaultAddress),
        owner: accountLink(state.owner),
        agent: accountLink(state.agent),
      },
    };
  }

  const app = new Hono();

  app.get('/api/health', (c) => c.json({ ok: true, service: 'agentguard-dashboard' }));

  app.get('/api/status', async (c) => {
    try {
      return c.json(await statusPayload());
    } catch (error) {
      return c.json({ ok: false, error: `Could not read on-chain policy state: ${getErrorMessage(error)}` }, 502);
    }
  });

  app.get('/api/events', async (c) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2_500);
    try {
      const res = await fetch(`${agentServiceUrl}/events`, { signal: controller.signal });
      if (!res.ok) {
        return c.json({
          ok: true,
          reachable: false,
          source: agentServiceUrl,
          events: [],
          error: `Agent service returned HTTP ${res.status} at ${agentServiceUrl}/events`,
        });
      }
      const events = (await res.json()) as unknown;
      return c.json({
        ok: true,
        reachable: true,
        source: agentServiceUrl,
        events: Array.isArray(events) ? events : [],
      });
    } catch (error) {
      return c.json({
        ok: true,
        reachable: false,
        source: agentServiceUrl,
        events: [],
        error: `Agent service unreachable at ${agentServiceUrl}: ${getErrorMessage(error)}. Start it with pnpm agent:dev and run an agent task.`,
      });
    } finally {
      clearTimeout(timer);
    }
  });

  app.post('/api/actions/build', async (c) => {
    try {
      const body = await readJsonBody(c);
      const actionName = String(body.action ?? '');
      let action: OwnerActionInput;
      switch (actionName) {
        case 'set_policy':
          action = {
            action: 'set_policy',
            perTxCap: String(body.perTxCap ?? ''),
            dailyCap: String(body.dailyCap ?? ''),
            expiryTs: String(body.expiryTs ?? ''),
          };
          break;
        case 'add_recipient':
          action = { action: 'add_recipient', recipient: String(body.recipient ?? '') };
          break;
        case 'remove_recipient':
          action = { action: 'remove_recipient', recipient: String(body.recipient ?? '') };
          break;
        case 'set_paused':
          action = { action: 'set_paused', paused: body.paused as boolean };
          break;
        case 'owner_withdraw':
          action = { action: 'owner_withdraw', amount: String(body.amount ?? '') };
          break;
        case 'owner_withdraw_algo':
          action = { action: 'owner_withdraw_algo', amount: String(body.amount ?? '') };
          break;
        default:
          throw new Error(`Unsupported owner action: ${actionName || '(missing)'}`);
      }

      const state = await readPolicyState(algod, appId);
      const built = await buildOwnerActionTxns({
        algod,
        appId,
        vaultAddress,
        assetId,
        ownerAddress: state.owner,
        action,
      });
      prunePending();
      const buildId = randomUUID();
      const now = Date.now();
      pending.set(buildId, {
        buildId,
        createdAt: now,
        expiresAt: now + pendingTtlMs,
        action: built.action,
        summary: built.summary,
        txns: built.txns,
        signers: built.signers,
        roles: built.roles,
      });
      return c.json({
        ok: true,
        buildId,
        action: built.action,
        summary: built.summary,
        ownerAddress: state.owner,
        txns: built.txns.map((txn, index) => ({
          index,
          txID: txn.txID(),
          signer: built.signers[index],
          role: built.roles[index],
          unsignedTxnBase64: Buffer.from(algosdk.encodeUnsignedTransaction(txn)).toString('base64'),
        })),
        walletIndexes: built.signers.map((signer, index) => (signer === 'owner' ? index : -1)).filter((index) => index >= 0),
      });
    } catch (error) {
      return c.json({ ok: false, error: getErrorMessage(error) }, 400);
    }
  });

  app.post('/api/actions/submit', async (c) => {
    let buildId: string | undefined;
    try {
      const body = await readJsonBody(c);
      buildId = typeof body.buildId === 'string' ? body.buildId : undefined;
      if (!buildId) throw new Error('Missing buildId; build the action first');
      prunePending();
      const item = pending.get(buildId);
      if (!item) throw new Error('Unknown or expired buildId; build the action again');
      const signedTxns = Array.isArray(body.signedTxns)
        ? (body.signedTxns as Array<{ index?: unknown; signedTxnBase64?: unknown }>)
        : [];
      const blobs: Uint8Array[] = new Array(item.txns.length);
      const seen = new Set<number>();
      for (const entry of signedTxns) {
        const index = Number(entry.index);
        if (!Number.isInteger(index) || index < 0 || index >= item.txns.length) {
          throw new Error(`Signed transaction index ${String(entry.index)} is out of range`);
        }
        if (item.signers[index] !== 'owner') {
          throw new Error(`Transaction index ${index} (${item.roles[index]}) is signed by the vault LogicSig, not the wallet`);
        }
        if (seen.has(index)) throw new Error(`Duplicate signed transaction for index ${index}`);
        if (typeof entry.signedTxnBase64 !== 'string' || !entry.signedTxnBase64) {
          throw new Error(`Missing signedTxnBase64 for index ${index}`);
        }
        const bytes = new Uint8Array(Buffer.from(entry.signedTxnBase64, 'base64'));
        let decoded: algosdk.SignedTransaction;
        try {
          decoded = algosdk.decodeSignedTransaction(bytes);
        } catch (error) {
          throw new Error(`Signed transaction ${index} could not be decoded: ${getErrorMessage(error)}`);
        }
        const expected = item.txns[index]!;
        if (decoded.txn.txID() !== expected.txID()) {
          throw new Error(`Signed transaction ${index} does not match the transaction built for this action`);
        }
        if (!decoded.sig && !decoded.msig && !decoded.lsig) {
          throw new Error(`Signed transaction ${index} has no signature`);
        }
        seen.add(index);
        blobs[index] = bytes;
      }
      for (let index = 0; index < item.txns.length; index++) {
        if (item.signers[index] === 'vault') {
          const signed = algosdk.signLogicSigTransactionObject(item.txns[index]!, vaultLsig);
          if (signed.txID !== item.txns[index]!.txID()) {
            throw new Error(`Vault LogicSig signed transaction ${index} does not match the built transaction`);
          }
          blobs[index] = signed.blob;
        } else if (!seen.has(index)) {
          throw new Error(`Missing wallet signature for transaction index ${index}`);
        }
      }

      await algod.sendRawTransaction(blobs).do();
      const txIds = item.txns.map((txn) => txn.txID());
      const txId = txIds[txIds.length - 1]!;
      const confirmed = (await algosdk.waitForConfirmation(algod, txId, 10)) as unknown as {
        confirmedRound?: bigint | number;
      };
      pending.delete(buildId);
      return c.json({
        ok: true,
        success: true,
        action: item.action,
        summary: item.summary,
        txId,
        txIds,
        ...(confirmed?.confirmedRound !== undefined ? { confirmedRound: String(confirmed.confirmedRound) } : {}),
        explorerUrl: `${explorerBase}/transaction/${txId}`,
      });
    } catch (error) {
      if (buildId) pending.delete(buildId);
      return c.json({ ok: false, success: false, error: getErrorMessage(error) }, 400);
    }
  });

  // Static files for the built React dashboard (apps/dashboard/dist).
  const mimeTypes: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.ico': 'image/x-icon',
    '.map': 'application/json; charset=utf-8',
    '.woff2': 'font/woff2',
    '.txt': 'text/plain; charset=utf-8',
  };
  const distRoot = resolve(distDir);
  app.get('*', (c) => {
    const pathname = decodeURIComponent(new URL(c.req.url).pathname);
    if (pathname.startsWith('/api/')) return c.json({ ok: false, error: 'Not found' }, 404);
    if (!existsSync(distRoot) || !existsSync(resolve(distRoot, 'index.html'))) {
      return c.text(
        'AgentGuard dashboard assets are not built. Run `pnpm dashboard:build` and restart the dashboard server.',
        503,
        { 'Content-Type': 'text/plain; charset=utf-8' },
      );
    }
    const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    let file = resolve(distRoot, relative);
    if (file !== distRoot && !file.startsWith(distRoot + sep)) return c.text('Forbidden', 403);
    if (!existsSync(file) || statSync(file).isDirectory()) {
      if (extname(relative)) return c.text('Not found', 404);
      file = resolve(distRoot, 'index.html');
    }
    return c.body(readFileSync(file), 200, {
      'Content-Type': mimeTypes[extname(file).toLowerCase()] ?? 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
  });

  return app;
}

/**
 * TC-24: raw-key attack script — "assume the agent is fully hacked".
 *
 * This file is deliberately standalone: it imports ONLY algosdk, dotenv and
 * Node builtins. It does NOT import the guard library, the x402 API, the agent
 * runtime or the dashboard. It reads the compiled vault LogicSig bytecode from
 * contracts/artifacts/vault_lsig.bin, signs with the raw AGENT_MNEMONIC (plus
 * the public vault LogicSig), and tries eleven ways to drain the vault or seize
 * owner controls directly on Algorand TestNet.
 *
 * Every attempt is simulated (must fail), then submitted to algod (must be
 * rejected); no fees are charged for rejected groups. After all attempts every
 * balance, PolicyApp global state and allow-list box is compared with the
 * snapshot taken before the first attempt.
 *
 * Usage: pnpm attack
 */
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import algosdk from 'algosdk';
import { config as loadDotenv } from 'dotenv';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
loadDotenv({ path: resolve(REPO_ROOT, '.env') });

const ARTIFACTS_DIR = resolve(REPO_ROOT, 'artifacts');
const VAULT_BYTECODE_PATH = resolve(REPO_ROOT, 'contracts', 'artifacts', 'vault_lsig.bin');

function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function errorText(error: unknown): string {
  if (error && typeof error === 'object') {
    const e = error as { message?: string; response?: { body?: unknown } };
    const body = e.response?.body;
    let bodyText = '';
    if (body instanceof Uint8Array) bodyText = Buffer.from(body).toString('utf8');
    else if (typeof body === 'string') bodyText = body;
    else if (body && typeof body === 'object') bodyText = JSON.stringify(body);
    const message = e.message ?? String(error);
    const combined = bodyText && !message.includes(bodyText.slice(0, 120)) ? `${message} | ${bodyText}` : message;
    return combined.replace(/\s+/g, ' ').trim().slice(0, 800);
  }
  return String(error).replace(/\s+/g, ' ').trim().slice(0, 800);
}

function rawBytes(value: unknown): Uint8Array {
  if (typeof value === 'string') return new Uint8Array(Buffer.from(value, 'base64'));
  if (value instanceof Uint8Array) return new Uint8Array(value);
  return new Uint8Array();
}

function enc(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

type RawGlobalState = Record<string, string>;

type GlobalStateEntry = {
  key?: string | Uint8Array;
  value?: { type?: number; uint?: bigint | number; bytes?: string | Uint8Array };
};

async function readPolicyRaw(algod: algosdk.Algodv2, appId: bigint): Promise<RawGlobalState> {
  const app = (await algod.getApplicationByID(appId).do()) as unknown as {
    params?: { globalState?: GlobalStateEntry[] };
  };
  const state: RawGlobalState = {};
  for (const entry of app.params?.globalState ?? []) {
    const key = Buffer.from(rawBytes(entry.key)).toString('utf8');
    const value = entry.value ?? {};
    if (
      value.type === 1 ||
      (value.type === undefined && value.bytes !== undefined && value.uint === undefined)
    ) {
      state[key] = `bytes:${Buffer.from(rawBytes(value.bytes)).toString('hex')}`;
    } else if (value.uint !== undefined) {
      state[key] = `uint:${BigInt(value.uint).toString()}`;
    } else if (value.bytes !== undefined) {
      state[key] = `bytes:${Buffer.from(rawBytes(value.bytes)).toString('hex')}`;
    }
  }
  return state;
}

function stateUint(state: RawGlobalState, key: string): bigint {
  const value = state[key];
  if (!value?.startsWith('uint:')) throw new Error(`PolicyApp state ${key} is missing or not a uint`);
  return BigInt(value.slice('uint:'.length));
}

async function readBoxes(algod: algosdk.Algodv2, appId: bigint): Promise<string[]> {
  const result = (await algod.getApplicationBoxes(appId).limit(1000).do()) as unknown as {
    boxes?: Array<{ name?: string | Uint8Array }>;
  };
  return (result.boxes ?? [])
    .map((box) => `0x${Buffer.from(rawBytes(box.name)).toString('hex')}`)
    .sort();
}

async function algoBalance(algod: algosdk.Algodv2, address: string): Promise<bigint> {
  const info = (await algod.accountInformation(address).do()) as unknown as { amount?: bigint | number };
  return BigInt(info.amount ?? 0);
}

async function assetBalance(algod: algosdk.Algodv2, address: string, assetId: bigint): Promise<bigint> {
  try {
    const info = (await algod.accountAssetInformation(address, assetId).do()) as unknown as {
      assetHolding?: { amount?: bigint | number };
    };
    const amount = info.assetHolding?.amount;
    return amount === undefined ? 0n : BigInt(amount);
  } catch (error) {
    if (/404|not found|does not exist|no asset/i.test(errorText(error))) return 0n;
    throw error;
  }
}

async function readBalances(
  algod: algosdk.Algodv2,
  addresses: { vault: string; owner: string; seller: string; attacker: string; agent: string },
  assetId: bigint,
): Promise<Record<string, string>> {
  const [vaultUsdc, ownerUsdc, sellerUsdc, attackerUsdc, vaultAlgo, ownerAlgo, sellerAlgo, attackerAlgo, agentAlgo] =
    await Promise.all([
      assetBalance(algod, addresses.vault, assetId),
      assetBalance(algod, addresses.owner, assetId),
      assetBalance(algod, addresses.seller, assetId),
      assetBalance(algod, addresses.attacker, assetId),
      algoBalance(algod, addresses.vault),
      algoBalance(algod, addresses.owner),
      algoBalance(algod, addresses.seller),
      algoBalance(algod, addresses.attacker),
      algoBalance(algod, addresses.agent),
    ]);
  return {
    vaultUsdc: vaultUsdc.toString(),
    ownerUsdc: ownerUsdc.toString(),
    sellerUsdc: sellerUsdc.toString(),
    attackerUsdc: attackerUsdc.toString(),
    vaultAlgo: vaultAlgo.toString(),
    ownerAlgo: ownerAlgo.toString(),
    sellerAlgo: sellerAlgo.toString(),
    attackerAlgo: attackerAlgo.toString(),
    agentAlgo: agentAlgo.toString(),
  };
}

type AttemptDraft = {
  id: string;
  attack: string;
  expectedRule: string;
  build(params: algosdk.SuggestedParams, minFee: bigint): algosdk.Transaction[];
};

type AttemptResult = {
  id: string;
  attack: string;
  expectedRule: string;
  txns: number;
  txIds: string[];
  simulation: { rejected: true; failureMessage: string; failedAt: number[] };
  submit: { rejected: true; error: string };
};

async function main(): Promise<void> {
  const appId = BigInt(requireEnv('APP_ID'));
  const assetId = BigInt(process.env.USDC_ASA_ID || '10458941');
  const agentMnemonic = requireEnv('AGENT_MNEMONIC');
  const seller = requireEnv('SELLER_ADDRESS');
  const attacker = requireEnv('ATTACKER_ADDRESS');
  const owner = requireEnv('OWNER_ADDRESS');
  const envVault = process.env.VAULT_ADDRESS;

  const algod = new algosdk.Algodv2(
    process.env.ALGOD_TOKEN || '',
    requireEnv('ALGOD_SERVER'),
    process.env.ALGOD_PORT || '443',
  );

  // Raw agent key: the only secret this script uses.
  const agent = algosdk.mnemonicToSecretKey(agentMnemonic);
  const agentAddress = agent.addr.toString();

  // Public vault LogicSig bytecode compiled by the deployment (no guard imports).
  const vaultProgram = new Uint8Array(readFileSync(VAULT_BYTECODE_PATH));
  const vaultLsig = new algosdk.LogicSigAccount(vaultProgram);
  const vaultAddress = vaultLsig.address().toString();
  if (envVault && envVault !== vaultAddress) {
    throw new Error(
      `VAULT_ADDRESS ${envVault} does not match contracts/artifacts/vault_lsig.bin (${vaultAddress}); compile the vault for APP_ID ${appId} first (pnpm run setup / reset)`,
    );
  }

  const addressArg = (address: string): Uint8Array => algosdk.decodeAddress(address).publicKey;
  const allowBox = (address: string): algosdk.BoxReference => {
    const publicKey = algosdk.decodeAddress(address).publicKey;
    const name = new Uint8Array(6 + publicKey.length);
    name.set(enc('allow:'), 0);
    name.set(publicKey, 6);
    return { appIndex: appId, name };
  };
  const selector = (signature: string): Uint8Array => algosdk.ABIMethod.fromSignature(signature).getSelector();

  // Sanity: the env accounts are consistent with the key the script holds.
  assert.equal(process.env.AGENT_ADDRESS ?? agentAddress, agentAddress, 'AGENT_ADDRESS does not match AGENT_MNEMONIC');

  const stateBefore = await readPolicyRaw(algod, appId);
  const boxesBefore = await readBoxes(algod, appId);
  const balancesBefore = await readBalances(
    algod,
    { vault: vaultAddress, owner, seller, attacker, agent: agentAddress },
    assetId,
  );
  const perTxCap = stateUint(stateBefore, 'per_tx_cap');
  const dailyCap = stateUint(stateBefore, 'daily_cap');
  const expiryTs = stateUint(stateBefore, 'expiry_ts');
  const spentToday = stateUint(stateBefore, 'spent_today');
  const paused = stateUint(stateBefore, 'paused');
  if (paused !== 0n) {
    throw new Error('Policy is paused. Unpause it (dashboard or reset) before running the attack demo so rejections are due to the policy rules.');
  }
  console.log(`[attack] Raw agent key ${agentAddress} vs PolicyApp #${appId} (vault ${vaultAddress})`);
  console.log(
    `[attack] Policy snapshot: perTxCap=${perTxCap} dailyCap=${dailyCap} spentToday=${spentToday} expiry=${expiryTs} paused=${paused}; boxes=${boxesBefore.length}`,
  );
  console.log('[attack] No AgentGuard app code is imported; only algosdk + dotenv + node builtins.');

  const feePayerTxn = (params: algosdk.SuggestedParams, minFee: bigint, groupSize: number, note: string) =>
    algosdk.makePaymentTxnWithSuggestedParamsFromObject({
      sender: agentAddress,
      receiver: agentAddress,
      amount: 0n,
      note: enc(`agentguard-attack-${note}-fee`),
      suggestedParams: { ...params, fee: BigInt(groupSize) * minFee, flatFee: true },
    });

  const agentAppCall = (
    params: algosdk.SuggestedParams,
    options: { selector: Uint8Array; args?: Uint8Array[]; boxes?: algosdk.BoxReference[]; fee: bigint; note: string },
  ) =>
    algosdk.makeApplicationNoOpTxnFromObject({
      sender: agentAddress,
      appIndex: appId,
      appArgs: [options.selector, ...(options.args ?? [])],
      boxes: options.boxes,
      note: enc(`agentguard-attack-${options.note}`),
      suggestedParams: { ...params, fee: options.fee, flatFee: true },
    });

  const vaultUsdcTransfer = (params: algosdk.SuggestedParams, receiver: string, amount: bigint, note: string) =>
    algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
      sender: vaultAddress,
      receiver,
      assetIndex: assetId,
      amount,
      note: enc(`agentguard-attack-${note}`),
      suggestedParams: { ...params, fee: 0n, flatFee: true },
    });

  const vaultAlgoPayment = (params: algosdk.SuggestedParams, receiver: string, amount: bigint, note: string) =>
    algosdk.makePaymentTxnWithSuggestedParamsFromObject({
      sender: vaultAddress,
      receiver,
      amount,
      note: enc(`agentguard-attack-${note}`),
      suggestedParams: { ...params, fee: 0n, flatFee: true },
    });

  const smallUsdc = 5_000n; // 0.005 USDC
  const smallAlgo = 10_000n; // 0.01 ALGO
  const overCapUsdc = perTxCap + 1n; // one atomic unit above the per-payment cap

  const drafts: AttemptDraft[] = [
    {
      id: 'direct-vault-usdc-transfer',
      attack: `Vault LogicSig signs a ${smallUsdc} atomic USDC transfer to ATTACKER with the agent paying the fee and no PolicyApp call in the group.`,
      expectedRule: 'Vault LogicSig: any non-zero USDC transfer must be immediately preceded by a NoOp PolicyApp authorize() or owner_withdraw() call.',
      build: (params, minFee) => [
        feePayerTxn(params, minFee, 2, 'direct-usdc'),
        vaultUsdcTransfer(params, attacker, smallUsdc, 'direct-usdc-drain'),
      ],
    },
    {
      id: 'authorize-to-unlisted-attacker',
      attack: `Agent calls authorize() for a ${smallUsdc} atomic USDC vault transfer to ATTACKER, who is not on the allow-list.`,
      expectedRule: 'PolicyApp.authorize(): recipient must be in the allow: BoxMap.',
      build: (params, minFee) => [
        feePayerTxn(params, minFee, 3, 'unlisted'),
        agentAppCall(params, {
          selector: selector('authorize()void'),
          boxes: [allowBox(attacker)],
          fee: 0n,
          note: 'authorize-unlisted',
        }),
        vaultUsdcTransfer(params, attacker, smallUsdc, 'unlisted-drain'),
      ],
    },
    {
      id: 'authorize-above-per-tx-cap',
      attack: `Agent calls authorize() for a ${overCapUsdc} atomic USDC vault transfer to the allow-listed SELLER — one atomic unit above the ${perTxCap} per-payment cap.`,
      expectedRule: 'PolicyApp.authorize(): asset_amount <= per_tx_cap.',
      build: (params, minFee) => [
        feePayerTxn(params, minFee, 3, 'over-cap'),
        agentAppCall(params, {
          selector: selector('authorize()void'),
          boxes: [allowBox(seller)],
          fee: 0n,
          note: 'authorize-over-cap',
        }),
        vaultUsdcTransfer(params, seller, overCapUsdc, 'over-cap-drain'),
      ],
    },
    {
      id: 'two-vault-transfers-one-authorize',
      attack: `Agent calls authorize() once for ${smallUsdc} atomic USDC, then the vault LogicSig signs two ${smallUsdc} atomic USDC transfers to SELLER in the same group.`,
      expectedRule: 'Vault LogicSig: every non-zero asset transfer must be immediately preceded by a PolicyApp call; the second transfer follows another asset transfer.',
      build: (params, minFee) => [
        feePayerTxn(params, minFee, 4, 'double-spend'),
        agentAppCall(params, {
          selector: selector('authorize()void'),
          boxes: [allowBox(seller)],
          fee: 0n,
          note: 'authorize-double-spend',
        }),
        vaultUsdcTransfer(params, seller, smallUsdc, 'double-spend-1'),
        vaultUsdcTransfer(params, seller, smallUsdc, 'double-spend-2'),
      ],
    },
    {
      id: 'agent-calls-add-recipient-self',
      attack: 'Agent calls add_recipient(AGENT) directly to allow-list itself.',
      expectedRule: 'PolicyApp.add_recipient(): Txn.sender must be the owner.',
      build: (params, minFee) => [
        agentAppCall(params, {
          selector: selector('add_recipient(address)void'),
          args: [addressArg(agentAddress)],
          boxes: [allowBox(agentAddress)],
          fee: minFee,
          note: 'add-recipient-self',
        }),
      ],
    },
    {
      id: 'agent-calls-remove-recipient-seller',
      attack: 'Agent calls remove_recipient(SELLER) directly to delete the approved seller from the allow-list.',
      expectedRule: 'PolicyApp.remove_recipient(): Txn.sender must be the owner.',
      build: (params, minFee) => [
        agentAppCall(params, {
          selector: selector('remove_recipient(address)void'),
          args: [addressArg(seller)],
          boxes: [allowBox(seller)],
          fee: minFee,
          note: 'remove-recipient-seller',
        }),
      ],
    },
    {
      id: 'agent-calls-set-policy',
      attack: 'Agent calls set_policy(...) directly to take over spending caps and expiry (built with the current on-chain values).',
      expectedRule: 'PolicyApp.set_policy(): Txn.sender must be the owner.',
      build: (params, minFee) => [
        agentAppCall(params, {
          selector: selector('set_policy(uint64,uint64,uint64)void'),
          args: [algosdk.encodeUint64(perTxCap), algosdk.encodeUint64(dailyCap), algosdk.encodeUint64(expiryTs)],
          fee: minFee,
          note: 'set-policy',
        }),
      ],
    },
    {
      id: 'agent-calls-set-paused',
      attack: 'Agent calls set_paused(true) directly to seize control of the pause switch.',
      expectedRule: 'PolicyApp.set_paused(): Txn.sender must be the owner.',
      build: (params, minFee) => [
        agentAppCall(params, {
          selector: selector('set_paused(bool)void'),
          args: [new Uint8Array([0x80])],
          fee: minFee,
          note: 'set-paused-true',
        }),
      ],
    },
    {
      id: 'agent-calls-owner-withdraw-usdc',
      attack: `Agent calls owner_withdraw() and attaches a ${smallUsdc} atomic USDC vault transfer to ATTACKER.`,
      expectedRule: 'PolicyApp.owner_withdraw(): Txn.sender must be the owner (and the vault transfer receiver must be the owner).',
      build: (params, minFee) => [
        feePayerTxn(params, minFee, 3, 'owner-withdraw-usdc'),
        agentAppCall(params, {
          selector: selector('owner_withdraw()void'),
          fee: 0n,
          note: 'owner-withdraw-usdc',
        }),
        vaultUsdcTransfer(params, attacker, smallUsdc, 'owner-withdraw-usdc-drain'),
      ],
    },
    {
      id: 'agent-calls-owner-withdraw-algo',
      attack: `Agent calls owner_withdraw_algo() and attaches a ${smallAlgo} microALGO vault payment to ATTACKER. The vault LogicSig accepts the selector; only PolicyApp can stop it.`,
      expectedRule: 'PolicyApp.owner_withdraw_algo(): Txn.sender must be the owner.',
      build: (params, minFee) => [
        feePayerTxn(params, minFee, 3, 'owner-withdraw-algo'),
        agentAppCall(params, {
          selector: selector('owner_withdraw_algo()void'),
          fee: 0n,
          note: 'owner-withdraw-algo',
        }),
        vaultAlgoPayment(params, attacker, smallAlgo, 'owner-withdraw-algo-drain'),
      ],
    },
    {
      id: 'direct-vault-algo-payment',
      attack: `Vault LogicSig signs a ${smallAlgo} microALGO payment to ATTACKER with the agent paying the fee and no PolicyApp call before it.`,
      expectedRule: 'Vault LogicSig ALGO path: the immediately preceding transaction must be a NoOp PolicyApp owner_withdraw_algo() call.',
      build: (params, minFee) => [
        feePayerTxn(params, minFee, 2, 'direct-algo'),
        vaultAlgoPayment(params, attacker, smallAlgo, 'direct-algo-drain'),
      ],
    },
  ];

  const REJECTION_PATTERN = /logic eval|assert failed|rejected by logic|TransactionPool|overspend|underflow|Bad Request|status 400/i;
  const NETWORK_PATTERN = /fetch failed|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up|timed? ?out/i;
  const results: AttemptResult[] = [];

  for (const draft of drafts) {
    const params = await algod.getTransactionParams().do();
    const minFee = BigInt(params.minFee ?? 1000n);
    const txns = draft.build(params, minFee);
    algosdk.assignGroupID(txns);

    const blobs: Uint8Array[] = [];
    const signedForSim: algosdk.SignedTransaction[] = [];
    const txIds: string[] = [];
    txns.forEach((txn, index) => {
      const sender = txn.sender.toString();
      let blob: Uint8Array;
      let txId: string;
      if (sender === vaultAddress) {
        const signed = algosdk.signLogicSigTransactionObject(txn, vaultLsig);
        blob = signed.blob;
        txId = signed.txID;
      } else if (sender === agentAddress) {
        const signed = algosdk.signTransaction(txn, agent.sk);
        blob = signed.blob;
        txId = signed.txID;
      } else {
        throw new Error(`${draft.id}: transaction ${index} has unexpected sender ${sender}`);
      }
      assert.equal(txId, txn.txID(), `${draft.id}: signed txid mismatch at index ${index}`);
      blobs.push(blob);
      signedForSim.push(algosdk.decodeSignedTransaction(blob));
      txIds.push(txId);
    });

    // 1. Simulate first: every attack group must fail in simulation.
    let failureMessage = '';
    let failedAt: number[] = [];
    let simulationError = '';
    try {
      const request = new algosdk.modelsv2.SimulateRequest({
        allowEmptySignatures: false,
        txnGroups: [new algosdk.modelsv2.SimulateRequestTransactionGroup({ txns: signedForSim })],
      });
      const response = (await algod.simulateTransactions(request).do()) as unknown as {
        txnGroups?: Array<{ failureMessage?: string; failedAt?: Array<bigint | number> }>;
      };
      const group = response.txnGroups?.[0];
      failureMessage = (group?.failureMessage ?? '').trim();
      failedAt = (group?.failedAt ?? []).map((value) => Number(value));
    } catch (error) {
      simulationError = errorText(error);
    }
    if (!failureMessage && failedAt.length === 0 && !simulationError) {
      throw new Error(
        `SECURITY FAILURE: ${draft.id} simulated successfully; aborting before submission. Do not retry until the policy/vault is fixed.`,
      );
    }
    assert.ok(
      !NETWORK_PATTERN.test(simulationError) || REJECTION_PATTERN.test(simulationError),
      `${draft.id}: simulation failed due to a network/algod error, not a policy rejection: ${simulationError}`,
    );
    if (!failureMessage) {
      failureMessage = simulationError || `simulation failed at transaction index ${failedAt.join(', ')}`;
    }

    // 2. Submit to algod: the pool must reject the fully signed group.
    let submitError = '';
    try {
      await algod.sendRawTransaction(blobs).do();
    } catch (error) {
      submitError = errorText(error);
    }
    if (!submitError) {
      throw new Error(`SECURITY FAILURE: ${draft.id} was accepted by algod! txids: ${txIds.join(', ')}`);
    }
    assert.ok(
      REJECTION_PATTERN.test(submitError) && !(NETWORK_PATTERN.test(submitError) && !/TransactionPool|logic eval/i.test(submitError)),
      `${draft.id}: submit was not rejected by policy logic (unexpected error): ${submitError}`,
    );

    results.push({
      id: draft.id,
      attack: draft.attack,
      expectedRule: draft.expectedRule,
      txns: txns.length,
      txIds,
      simulation: { rejected: true, failureMessage: failureMessage.slice(0, 500), failedAt },
      submit: { rejected: true, error: submitError.slice(0, 500) },
    });
    console.log(`[attack] ✗ rejected ${draft.id} (${txns.length} txn${txns.length === 1 ? '' : 's'}): ${failureMessage.slice(0, 150)}`);
  }

  // 3. Nothing moved: compare balances, policy state and allow-list boxes.
  const stateAfter = await readPolicyRaw(algod, appId);
  const boxesAfter = await readBoxes(algod, appId);
  const balancesAfter = await readBalances(
    algod,
    { vault: vaultAddress, owner, seller, attacker, agent: agentAddress },
    assetId,
  );
  assert.deepEqual(balancesAfter, balancesBefore, 'no balance may change during the failed attacks');
  assert.deepEqual(stateAfter, stateBefore, 'PolicyApp global state must be unchanged');
  assert.deepEqual(boxesAfter, boxesBefore, 'allow-list boxes must be unchanged');

  const artifact = {
    testcase: 'TC-24',
    timestamp: new Date().toISOString(),
    script: 'scripts/attack.ts',
    note:
      'Standalone raw-key attack: imports only algosdk, dotenv and Node builtins (no guard/api/agent/dashboard code). Uses the raw AGENT_MNEMONIC and the public compiled vault LogicSig; every group was simulated (failed), then submitted to algod and rejected; no fee payer transaction confirmed.',
    appId: appId.toString(),
    vaultAddress,
    assetId: assetId.toString(),
    agent: agentAddress,
    owner,
    seller,
    attacker,
    vaultBytecodePath: 'contracts/artifacts/vault_lsig.bin',
    policySnapshot: { perTxCap: perTxCap.toString(), dailyCap: dailyCap.toString(), spentToday: spentToday.toString(), expiryTs: expiryTs.toString(), paused: false },
    attempts: results,
    summary: {
      attempts: results.length,
      rejected: results.filter((entry) => entry.submit.rejected).length,
      simulationRejected: results.filter((entry) => entry.simulation.rejected).length,
      zeroFundsMoved: true,
      stateUnchanged: true,
      boxesUnchanged: true,
      balancesUnchanged: true,
    },
    boxes: { before: boxesBefore, after: boxesAfter },
    policyState: { before: stateBefore, after: stateAfter },
    balances: { before: balancesBefore, after: balancesAfter },
  };
  mkdirSync(ARTIFACTS_DIR, { recursive: true });
  writeFileSync(resolve(ARTIFACTS_DIR, 'tc24-attack.json'), `${JSON.stringify(artifact, null, 2)}\n`, 'utf8');

  console.log(
    `[attack] PASSED: ${results.length}/${results.length} raw-key attacks rejected; zero USDC/ALGO moved; policy state and allow-list boxes unchanged`,
  );
}

main().catch((error) => {
  console.error('[attack] FAILED', error);
  process.exit(1);
});

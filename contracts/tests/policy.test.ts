/**
 * Phase 2 contract tests (TC-03 to TC-17 plus TC-13b) against AlgoKit LocalNet.
 *
 * Run with: pnpm contracts:test
 * Requires `algokit localnet start` (Docker). No mocks: every case submits real
 * transactions to LocalNet and checks rejection / balances / app state.
 */
import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import algosdk from 'algosdk';
import { readAppGlobalState } from '../../scripts/lib/chain.js';
import {
  Fixture,
  SIG,
  algod,
  allowBox,
  allowBoxName,
  appNoOpTxn,
  boxExists,
  createAsa,
  deployExtraPolicyApp,
  ensureTestArtifacts,
  expectRejected,
  feePayerTxn,
  getParams,
  guardedPaymentGroup,
  keySigner,
  latestBlockTimestamp,
  lsigSigner,
  submitGroup,
  submitGuardedPayment,
  submitSingle,
  vaultAssetTxn,
  vaultPaymentTxn,
} from './harness.js';

before(async () => {
  // Clear any devmode timestamp offset left over from an interrupted run.
  await algod.setBlockOffsetTimestamp(0).do();
});

test('TC-03: non-owner cannot change policy, recipients or pause', async () => {
  const f = await Fixture.create();
  const before = await f.state();
  const expiry = f.expiryTimestamp(30n * 86_400n);

  for (const caller of [f.attacker, f.agent]) {
    const p = await getParams();
    const txn = appNoOpTxn(
      caller,
      f.appId,
      SIG.setPolicy,
      [
        algosdk.encodeUint64(999_999n),
        algosdk.encodeUint64(999_999n),
        algosdk.encodeUint64(expiry),
      ],
      p,
    );
    await expectRejected('non-owner set_policy', () => submitSingle(txn, keySigner(caller)));
  }
  for (const caller of [f.attacker, f.agent]) {
    const p = await getParams();
    const txn = appNoOpTxn(caller, f.appId, SIG.addRecipient, [algosdk.decodeAddress(caller.addr).publicKey], p);
    await expectRejected('non-owner add_recipient', () => submitSingle(txn, keySigner(caller)));
  }
  // Attacker tries to remove the seller from the allow-list.
  {
    const p = await getParams();
    const txn = appNoOpTxn(f.attacker, f.appId, SIG.removeRecipient, [algosdk.decodeAddress(f.seller.addr).publicKey], p);
    await expectRejected('non-owner remove_recipient', () => submitSingle(txn, keySigner(f.attacker)));
  }
  // Attacker tries to pause the policy.
  {
    const p = await getParams();
    const txn = appNoOpTxn(f.attacker, f.appId, SIG.setPaused, [new Uint8Array([0x80])], p);
    await expectRejected('non-owner set_paused', () => submitSingle(txn, keySigner(f.attacker)));
  }

  assert.deepEqual(await f.state(), before);
  assert.equal(await boxExists(f.appId, allowBoxName(f.seller.addr)), true);
  assert.equal(await boxExists(f.appId, allowBoxName(f.attacker.addr)), false);
  assert.equal(await boxExists(f.appId, allowBoxName(f.agent.addr)), false);
});

test('TC-04: second set_vault and app update/delete are rejected', async () => {
  const f = await Fixture.create();
  const before = await f.state();
  const attackerBefore = await f.asa(f.attacker.addr);

  await expectRejected('second set_vault', () =>
    f.ownerCall(SIG.setVault, [algosdk.decodeAddress(f.attacker.addr).publicKey]),
  );

  const programs = await ensureTestArtifacts();
  {
    const p = await getParams();
    const updateTxn = algosdk.makeApplicationUpdateTxnFromObject({
      sender: f.owner.addr,
      appIndex: f.appId,
      approvalProgram: programs.approvalProgram,
      clearProgram: programs.clearProgram,
      suggestedParams: p,
    });
    await expectRejected('app update', () => submitSingle(updateTxn, keySigner(f.owner)));
  }
  {
    const p = await getParams();
    const deleteTxn = algosdk.makeApplicationDeleteTxnFromObject({
      sender: f.owner.addr,
      appIndex: f.appId,
      suggestedParams: p,
    });
    await expectRejected('app delete', () => submitSingle(deleteTxn, keySigner(f.owner)));
  }
  {
    const p = await getParams();
    const clearTxn = algosdk.makeApplicationClearStateTxnFromObject({
      sender: f.owner.addr,
      appIndex: f.appId,
      suggestedParams: p,
    });
    await expectRejected('app clear state', () => submitSingle(clearTxn, keySigner(f.owner)));
  }

  // The app still exists with identical state and nobody could redirect the vault.
  const stillThere = await algod.getApplicationByID(f.appId).do();
  assert.ok(stillThere);
  assert.deepEqual(await f.state(), before);
  assert.equal(await f.asa(f.attacker.addr), attackerBefore);
});

test('TC-05 / TC-06: per-payment cap boundary', async () => {
  const f = await Fixture.create({ perTxCap: 20_000n, dailyCap: 50_000n });
  const sellerBefore = await f.asa(f.seller.addr);
  const vaultBefore = await f.asa(f.vaultAddr);

  // Exactly at the cap succeeds.
  await submitGuardedPayment(f, { amount: 20_000n });
  assert.equal(await f.spent(), 20_000n);
  assert.equal((await f.asa(f.seller.addr)) - sellerBefore, 20_000n);
  assert.equal(vaultBefore - (await f.asa(f.vaultAddr)), 20_000n);

  // One atomic unit above the cap fails and changes nothing.
  const sellerMid = await f.asa(f.seller.addr);
  const vaultMid = await f.asa(f.vaultAddr);
  await expectRejected('amount one unit above per-tx cap', () =>
    submitGuardedPayment(f, { amount: 20_001n }),
  );
  assert.equal(await f.spent(), 20_000n);
  assert.equal(await f.asa(f.seller.addr), sellerMid);
  assert.equal(await f.asa(f.vaultAddr), vaultMid);
});

test('TC-07: daily cap reached exactly, then one more payment is rejected', async () => {
  const f = await Fixture.create({ perTxCap: 20_000n, dailyCap: 50_000n });
  const sellerBefore = await f.asa(f.seller.addr);
  const vaultBefore = await f.asa(f.vaultAddr);

  await submitGuardedPayment(f, { amount: 20_000n });
  assert.equal(await f.spent(), 20_000n);
  await submitGuardedPayment(f, { amount: 20_000n });
  assert.equal(await f.spent(), 40_000n);
  await submitGuardedPayment(f, { amount: 10_000n });
  assert.equal(await f.spent(), 50_000n);
  assert.equal((await f.asa(f.seller.addr)) - sellerBefore, 50_000n);
  assert.equal(vaultBefore - (await f.asa(f.vaultAddr)), 50_000n);

  // Even a tiny payment is now over the daily cap.
  await expectRejected('payment one over the daily cap', () =>
    submitGuardedPayment(f, { amount: 1_000n }),
  );
  assert.equal(await f.spent(), 50_000n);
  assert.equal((await f.asa(f.seller.addr)) - sellerBefore, 50_000n);
  assert.equal(vaultBefore - (await f.asa(f.vaultAddr)), 50_000n);
});

test('TC-08: daily spend resets on a new UTC day (controlled LocalNet time)', async () => {
  const f = await Fixture.create({
    perTxCap: 20_000n,
    dailyCap: 50_000n,
    expiryOffsetSec: 30n * 86_400n,
  });

  // Spend 40,000 today: only 10,000 remains under the daily cap.
  await submitGuardedPayment(f, { amount: 20_000n });
  await submitGuardedPayment(f, { amount: 20_000n });
  assert.equal(await f.spent(), 40_000n);
  const dayBefore = await f.dayIndex();

  // Advance LocalNet's devmode block timestamp into the next UTC day. On this
  // LocalNet, the first block after setBlockOffsetTimestamp(o) gets timestamp
  // (previous block timestamp + o).
  const tsBefore = await latestBlockTimestamp();
  const targetDay = tsBefore / 86_400n + 1n;
  const targetTs = targetDay * 86_400n + 300n;
  const offset = targetTs - tsBefore;

  await algod.setBlockOffsetTimestamp(offset).do();
  try {
    // First produce the day-advancing block with a plain zero-amount payment.
    // (LocalNet evaluates the next transaction against the latest confirmed
    // block timestamp, so the new day has to be confirmed in a block first.)
    {
      const p = await getParams();
      const bump = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
        sender: f.sponsor.addr,
        receiver: f.sponsor.addr,
        amount: 0n,
        suggestedParams: p,
      });
      await submitSingle(bump, keySigner(f.sponsor));
    }
    assert.equal(await latestBlockTimestamp(), targetTs);
    await algod.setBlockOffsetTimestamp(0).do();

    // A 20,000 payment exceeds the old remaining 10,000; it only succeeds
    // because authorize() detected the new UTC day and reset spent_today.
    await submitGuardedPayment(f, { amount: 20_000n });
    assert.equal(await f.spent(), 20_000n);
    assert.equal(await f.dayIndex(), targetDay);
    assert.equal(await latestBlockTimestamp(), targetTs);
    assert.notEqual(await f.dayIndex(), dayBefore);
  } finally {
    await algod.setBlockOffsetTimestamp(0).do();
  }
});

test('TC-09: recipient not allow-listed, or removed, is rejected', async () => {
  const f = await Fixture.create();
  const sellerBefore = await f.asa(f.seller.addr);
  const attackerBefore = await f.asa(f.attacker.addr);
  const vaultBefore = await f.asa(f.vaultAddr);
  assert.equal(await boxExists(f.appId, allowBoxName(f.attacker.addr)), false);

  // Not on the allow-list (box does not exist) -> rejected.
  await expectRejected('payment to non-allow-listed recipient', () =>
    submitGuardedPayment(f, { receiver: f.attacker.addr, amount: 5_000n }),
  );
  // Without the box reference -> also rejected.
  {
    const { txns, signers } = await guardedPaymentGroup(f, {
      receiver: f.attacker.addr,
      amount: 5_000n,
      boxes: [],
    });
    await expectRejected('non-allow-listed recipient without box ref', () => submitGroup(txns, signers));
  }
  assert.equal(await f.spent(), 0n);
  assert.equal(await f.asa(f.attacker.addr), attackerBefore);
  assert.equal(await f.asa(f.vaultAddr), vaultBefore);

  // A valid payment to the allow-listed seller works.
  await submitGuardedPayment(f, { amount: 10_000n });
  assert.equal(await f.spent(), 10_000n);
  assert.equal((await f.asa(f.seller.addr)) - sellerBefore, 10_000n);

  // Remove the seller from the allow-list; the next payment is rejected.
  await f.removeRecipient(f.seller.addr);
  assert.equal(await boxExists(f.appId, allowBoxName(f.seller.addr)), false);
  const sellerMid = await f.asa(f.seller.addr);
  const vaultMid = await f.asa(f.vaultAddr);
  await expectRejected('payment to removed recipient', () =>
    submitGuardedPayment(f, { amount: 5_000n }),
  );
  assert.equal(await f.spent(), 10_000n);
  assert.equal(await f.asa(f.seller.addr), sellerMid);
  assert.equal(await f.asa(f.vaultAddr), vaultMid);
});

test('TC-10: paused policy rejects payments; unpausing restores them', async () => {
  const f = await Fixture.create();
  const sellerBefore = await f.asa(f.seller.addr);
  const vaultBefore = await f.asa(f.vaultAddr);

  await f.setPaused(true);
  assert.equal(await f.paused(), 1n);
  await expectRejected('payment while paused', () => submitGuardedPayment(f, { amount: 10_000n }));
  assert.equal(await f.spent(), 0n);
  assert.equal(await f.asa(f.seller.addr), sellerBefore);
  assert.equal(await f.asa(f.vaultAddr), vaultBefore);

  await f.setPaused(false);
  assert.equal(await f.paused(), 0n);
  await submitGuardedPayment(f, { amount: 10_000n });
  assert.equal(await f.spent(), 10_000n);
  assert.equal((await f.asa(f.seller.addr)) - sellerBefore, 10_000n);
});

test('TC-11: expired policy rejects payments until owner extends expiry', async () => {
  const f = await Fixture.create();
  const sellerBefore = await f.asa(f.seller.addr);
  const vaultBefore = await f.asa(f.vaultAddr);

  await f.setPolicy(20_000n, 50_000n, 1n);
  await expectRejected('payment after expiry', () => submitGuardedPayment(f, { amount: 10_000n }));
  assert.equal(await f.spent(), 0n);
  assert.equal(await f.asa(f.seller.addr), sellerBefore);
  assert.equal(await f.asa(f.vaultAddr), vaultBefore);

  await f.setPolicy(20_000n, 50_000n, f.expiryTimestamp(7n * 86_400n));
  await submitGuardedPayment(f, { amount: 10_000n });
  assert.equal(await f.spent(), 10_000n);
});

test('TC-12: authorize rejects non-agent callers, wrong asset and wrong sender', async () => {
  const f = await Fixture.create();
  const otherAsaId = await createAsa(f.seller, 'OTHER');
  const sellerBefore = await f.asa(f.seller.addr);
  const vaultBefore = await f.asa(f.vaultAddr);

  // Non-agent callers (attacker and even the owner) cannot authorize.
  for (const caller of [f.attacker, f.owner]) {
    const { txns, signers } = await guardedPaymentGroup(f, { amount: 5_000n, caller });
    await expectRejected('authorize called by non-agent', () => submitGroup(txns, signers));
  }

  // Agent calls authorize, but the next txn transfers a different asset.
  {
    const p = await getParams();
    const fee = feePayerTxn(f.sponsor, 3000n, p);
    const appCall = appNoOpTxn(f.agent, f.appId, SIG.authorize, [], p, {
      fee: 0n,
      boxes: [allowBox(f.appId, f.seller.addr)],
    });
    const wrongAssetXfer = algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
      sender: f.seller.addr,
      receiver: f.seller.addr,
      assetIndex: otherAsaId,
      amount: 1n,
      suggestedParams: { ...p, fee: 0n, flatFee: true },
    });
    await expectRejected('authorize with a different asset', () =>
      submitGroup(
        [fee, appCall, wrongAssetXfer],
        [keySigner(f.sponsor), keySigner(f.agent), keySigner(f.seller)],
      ),
    );
  }

  // Agent calls authorize, but the next txn's sender is not the vault.
  {
    const p = await getParams();
    const fee = feePayerTxn(f.sponsor, 3000n, p);
    const appCall = appNoOpTxn(f.agent, f.appId, SIG.authorize, [], p, {
      fee: 0n,
      boxes: [allowBox(f.appId, f.seller.addr)],
    });
    const wrongSenderXfer = algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
      sender: f.seller.addr,
      receiver: f.seller.addr,
      assetIndex: f.asaId,
      amount: 1n,
      suggestedParams: { ...p, fee: 0n, flatFee: true },
    });
    await expectRejected('authorize with a non-vault sender', () =>
      submitGroup(
        [fee, appCall, wrongSenderXfer],
        [keySigner(f.sponsor), keySigner(f.agent), keySigner(f.seller)],
      ),
    );
  }

  assert.equal(await f.spent(), 0n);
  assert.equal(await f.asa(f.seller.addr), sellerBefore);
  assert.equal(await f.asa(f.vaultAddr), vaultBefore);
});

test('TC-13: owner withdraws USDC even while paused and expired; non-owner rejected', async () => {
  const f = await Fixture.create({ vaultUsdc: 1_000_000n });
  await f.setPaused(true);
  await f.setPolicy(20_000n, 50_000n, 1n); // also expired
  assert.equal(await f.paused(), 1n);

  const ownerBefore = await f.asa(f.owner.addr);
  const vaultBefore = await f.asa(f.vaultAddr);
  const attackerBefore = await f.asa(f.attacker.addr);
  const sellerBefore = await f.asa(f.seller.addr);

  // A normal agent payment is blocked while paused.
  await expectRejected('agent payment while paused', () => submitGuardedPayment(f, { amount: 5_000n }));

  // Non-owner attacker tries owner_withdraw -> rejected.
  {
    const { txns, signers } = await guardedPaymentGroup(f, {
      caller: f.attacker,
      signature: SIG.ownerWithdraw,
      receiver: f.attacker.addr,
      amount: 10_000n,
    });
    await expectRejected('attacker calls owner_withdraw', () => submitGroup(txns, signers));
  }
  // Owner tries to withdraw to a non-owner receiver -> rejected.
  {
    const { txns, signers } = await guardedPaymentGroup(f, {
      caller: f.owner,
      signature: SIG.ownerWithdraw,
      receiver: f.attacker.addr,
      amount: 10_000n,
    });
    await expectRejected('owner_withdraw to non-owner receiver', () => submitGroup(txns, signers));
  }

  // Owner withdraws to themselves while paused + expired -> succeeds.
  {
    const { txns, signers } = await guardedPaymentGroup(f, {
      caller: f.owner,
      signature: SIG.ownerWithdraw,
      receiver: f.owner.addr,
      amount: 333_333n,
    });
    await submitGroup(txns, signers);
  }
  assert.equal((await f.asa(f.owner.addr)) - ownerBefore, 333_333n);
  assert.equal(vaultBefore - (await f.asa(f.vaultAddr)), 333_333n);
  assert.equal(await f.asa(f.attacker.addr), attackerBefore);
  assert.equal(await f.asa(f.seller.addr), sellerBefore);
  assert.equal(await f.paused(), 1n);
  assert.equal(await f.spent(), 0n);
});

test('TC-13b: owner withdraws ALGO even while paused and expired; non-owner rejected', async () => {
  const f = await Fixture.create();
  await f.setPaused(true);
  await f.setPolicy(20_000n, 50_000n, 1n); // also expired
  assert.equal(await f.paused(), 1n);

  const ownerBefore = await f.algo(f.owner.addr);
  const vaultBefore = await f.algo(f.vaultAddr);
  const attackerBefore = await f.algo(f.attacker.addr);

  async function withdrawAlgoGroup(caller: { addr: string; sk: Uint8Array }, receiver: string, amount: bigint) {
    const p = await getParams();
    const txns = [
      feePayerTxn(f.sponsor, 3000n, p),
      appNoOpTxn(caller, f.appId, SIG.ownerWithdrawAlgo, [], p, { fee: 0n }),
      vaultPaymentTxn(f, receiver, amount, p),
    ];
    return { txns, signers: [keySigner(f.sponsor), keySigner(caller), lsigSigner(f.vaultLsig)] };
  }

  // Non-owner attacker tries -> rejected.
  {
    const { txns, signers } = await withdrawAlgoGroup(f.attacker, f.attacker.addr, 500_000n);
    await expectRejected('attacker calls owner_withdraw_algo', () => submitGroup(txns, signers));
  }
  // Owner tries to send ALGO to a non-owner receiver -> rejected.
  {
    const { txns, signers } = await withdrawAlgoGroup(f.owner, f.attacker.addr, 500_000n);
    await expectRejected('owner_withdraw_algo to non-owner receiver', () => submitGroup(txns, signers));
  }
  // Owner withdraws ALGO to themselves -> succeeds.
  {
    const { txns, signers } = await withdrawAlgoGroup(f.owner, f.owner.addr, 500_000n);
    await submitGroup(txns, signers);
  }

  assert.equal((await f.algo(f.owner.addr)) - ownerBefore, 500_000n);
  assert.equal(vaultBefore - (await f.algo(f.vaultAddr)), 500_000n);
  assert.equal(await f.algo(f.attacker.addr), attackerBefore);
  assert.equal(await f.paused(), 1n);
});

test('TC-14: vault USDC transfer or ALGO payment with no app call is rejected', async () => {
  const f = await Fixture.create();
  const sellerBefore = await f.asa(f.seller.addr);
  const vaultUsdcBefore = await f.asa(f.vaultAddr);
  const vaultAlgoBefore = await f.algo(f.vaultAddr);
  const ownerAlgoBefore = await f.algo(f.owner.addr);

  // (a) USDC: fee payer + vault axfer, no app call.
  {
    const p = await getParams();
    await expectRejected('vault USDC transfer with no app call', () =>
      submitGroup(
        [feePayerTxn(f.sponsor, 2000n, p), vaultAssetTxn(f, f.seller.addr, 5_000n, p)],
        [keySigner(f.sponsor), lsigSigner(f.vaultLsig)],
      ),
    );
  }
  // (b) USDC: a plain payment sits between fee payer and vault transfer (not an app call).
  {
    const p = await getParams();
    const filler = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
      sender: f.owner.addr,
      receiver: f.owner.addr,
      amount: 0n,
      suggestedParams: { ...p, fee: 0n, flatFee: true },
    });
    await expectRejected('vault USDC transfer preceded by non-app txn', () =>
      submitGroup(
        [feePayerTxn(f.sponsor, 3000n, p), filler, vaultAssetTxn(f, f.seller.addr, 5_000n, p)],
        [keySigner(f.sponsor), keySigner(f.owner), lsigSigner(f.vaultLsig)],
      ),
    );
  }
  // (c) ALGO: fee payer + vault payment, no app call.
  {
    const p = await getParams();
    await expectRejected('vault ALGO payment with no app call', () =>
      submitGroup(
        [feePayerTxn(f.sponsor, 2000n, p), vaultPaymentTxn(f, f.owner.addr, 500_000n, p)],
        [keySigner(f.sponsor), lsigSigner(f.vaultLsig)],
      ),
    );
  }

  assert.equal(await f.spent(), 0n);
  assert.equal(await f.asa(f.seller.addr), sellerBefore);
  assert.equal(await f.asa(f.vaultAddr), vaultUsdcBefore);
  assert.equal(await f.algo(f.vaultAddr), vaultAlgoBefore);
  assert.equal(await f.algo(f.owner.addr), ownerAlgoBefore);
});

test('TC-15: one authorize with two vault transfers is rejected', async () => {
  const f = await Fixture.create();
  const sellerBefore = await f.asa(f.seller.addr);
  const vaultBefore = await f.asa(f.vaultAddr);

  const p = await getParams();
  const fee = feePayerTxn(f.sponsor, 4000n, p);
  const appCall = appNoOpTxn(f.agent, f.appId, SIG.authorize, [], p, {
    fee: 0n,
    boxes: [allowBox(f.appId, f.seller.addr)],
  });
  const first = vaultAssetTxn(f, f.seller.addr, 5_000n, p);
  const second = vaultAssetTxn(f, f.seller.addr, 5_000n, p);

  await expectRejected('one authorize followed by two vault transfers', () =>
    submitGroup(
      [fee, appCall, first, second],
      [keySigner(f.sponsor), keySigner(f.agent), lsigSigner(f.vaultLsig), lsigSigner(f.vaultLsig)],
    ),
  );

  assert.equal(await f.spent(), 0n);
  assert.equal(await f.asa(f.seller.addr), sellerBefore);
  assert.equal(await f.asa(f.vaultAddr), vaultBefore);
});

test('TC-16: rekey, asset close-out and non-zero vault fees are rejected', async () => {
  const f = await Fixture.create();
  const vaultUsdcBefore = await f.asa(f.vaultAddr);
  const vaultAlgoBefore = await f.algo(f.vaultAddr);
  const sellerBefore = await f.asa(f.seller.addr);
  const ownerAlgoBefore = await f.algo(f.owner.addr);

  // Rekey on a USDC payment.
  {
    const { txns, signers } = await guardedPaymentGroup(f, {
      amount: 5_000n,
      transfer: { rekeyTo: f.attacker.addr },
    });
    await expectRejected('vault USDC transfer with rekey', () => submitGroup(txns, signers));
  }
  // Asset close-out on a USDC payment.
  {
    const { txns, signers } = await guardedPaymentGroup(f, {
      amount: 5_000n,
      transfer: { closeTo: f.attacker.addr },
    });
    await expectRejected('vault USDC transfer with asset close-out', () => submitGroup(txns, signers));
  }
  // Non-zero fee paid by the vault on a USDC payment.
  {
    const { txns, signers } = await guardedPaymentGroup(f, {
      amount: 5_000n,
      transfer: { fee: 2_000n },
    });
    await expectRejected('vault USDC transfer with non-zero fee', () => submitGroup(txns, signers));
  }
  // Rekey on an ALGO withdrawal.
  {
    const p = await getParams();
    const txns = [
      feePayerTxn(f.sponsor, 3000n, p),
      appNoOpTxn(f.owner, f.appId, SIG.ownerWithdrawAlgo, [], p, { fee: 0n }),
      vaultPaymentTxn(f, f.owner.addr, 500_000n, p, { rekeyTo: f.attacker.addr }),
    ];
    await expectRejected('vault ALGO withdrawal with rekey', () =>
      submitGroup(txns, [keySigner(f.sponsor), keySigner(f.owner), lsigSigner(f.vaultLsig)]),
    );
  }
  // Non-zero fee on an ALGO withdrawal.
  {
    const p = await getParams();
    const txns = [
      feePayerTxn(f.sponsor, 3000n, p),
      appNoOpTxn(f.owner, f.appId, SIG.ownerWithdrawAlgo, [], p, { fee: 0n }),
      vaultPaymentTxn(f, f.owner.addr, 500_000n, p, { fee: 1_000n }),
    ];
    await expectRejected('vault ALGO withdrawal with non-zero fee', () =>
      submitGroup(txns, [keySigner(f.sponsor), keySigner(f.owner), lsigSigner(f.vaultLsig)]),
    );
  }
  // Close-remainder on an ALGO withdrawal.
  {
    const p = await getParams();
    const txns = [
      feePayerTxn(f.sponsor, 3000n, p),
      appNoOpTxn(f.owner, f.appId, SIG.ownerWithdrawAlgo, [], p, { fee: 0n }),
      vaultPaymentTxn(f, f.owner.addr, 500_000n, p, { closeTo: f.attacker.addr }),
    ];
    await expectRejected('vault ALGO withdrawal with close remainder', () =>
      submitGroup(txns, [keySigner(f.sponsor), keySigner(f.owner), lsigSigner(f.vaultLsig)]),
    );
  }

  assert.equal(await f.spent(), 0n);
  assert.equal(await f.asa(f.vaultAddr), vaultUsdcBefore);
  assert.equal(await f.asa(f.seller.addr), sellerBefore);
  assert.equal(await f.algo(f.vaultAddr), vaultAlgoBefore);
  assert.equal(await f.algo(f.owner.addr), ownerAlgoBefore);
});

test('TC-17: call to a different app ID in the group is rejected', async () => {
  const f = await Fixture.create();
  // Deploy a second PolicyApp (B) configured with the same agent, same vault
  // address and same allow-list, so B.authorize() itself would approve.
  const appB = await deployExtraPolicyApp(f, f.owner, f.agent, {
    vault: f.vaultAddr,
    recipients: [f.seller.addr],
    perTxCap: 20_000n,
    dailyCap: 50_000n,
  });
  assert.notEqual(appB, f.appId);

  const vaultBefore = await f.asa(f.vaultAddr);
  const sellerBefore = await f.asa(f.seller.addr);

  // The vault LogicSig was compiled with APP_ID = f.appId, so app B may not authorize it.
  const { txns, signers } = await guardedPaymentGroup(f, {
    amount: 5_000n,
    appId: appB,
    boxes: [allowBox(appB, f.seller.addr)],
  });
  await expectRejected('group calling a different PolicyApp app id', () => submitGroup(txns, signers));

  assert.equal(await f.spent(), 0n);
  assert.equal((await readAppGlobalState(algod, appB)).spent_today?.uint ?? 0n, 0n);
  assert.equal(await f.asa(f.vaultAddr), vaultBefore);
  assert.equal(await f.asa(f.seller.addr), sellerBefore);
});

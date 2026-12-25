import { useEffect, useState, type FormEvent } from 'react';
import algosdk from 'algosdk';
import type { DashboardStatus } from './api';
import {
  localInputToTs,
  parseDecimalToAtomic,
  truncateAddress,
  tsToLocalInput,
} from './format';

export type RunAction = (
  actionOrFactory: Record<string, unknown> | (() => Record<string, unknown>),
  label: string,
) => Promise<boolean>;

type Props = {
  status: DashboardStatus;
  connected: boolean;
  isOwner: boolean;
  busyLabel: string | null;
  runAction: RunAction;
};

export function Actions({ status, connected, isOwner, busyLabel, runAction }: Props) {
  const { policy, vault } = status;
  const canAct = connected && isOwner && !busyLabel;

  const [perTx, setPerTx] = useState(policy.perTxCapUsdc);
  const [daily, setDaily] = useState(policy.dailyCapUsdc);
  const [expiry, setExpiry] = useState(tsToLocalInput(policy.expiryTs));
  const [newRecipient, setNewRecipient] = useState('');
  const [withdrawUsdc, setWithdrawUsdc] = useState('');
  const [withdrawAlgo, setWithdrawAlgo] = useState('');

  // Reflect on-chain values after a successful action or an external change.
  useEffect(() => {
    setPerTx(policy.perTxCapUsdc);
    setDaily(policy.dailyCapUsdc);
    setExpiry(tsToLocalInput(policy.expiryTs));
  }, [policy.perTxCapUsdc, policy.dailyCapUsdc, policy.expiryTs]);

  function handlePolicySubmit(event: FormEvent) {
    event.preventDefault();
    void runAction(() => {
      const perTxCap = parseDecimalToAtomic(perTx, 6, 'Per-payment cap');
      const dailyCap = parseDecimalToAtomic(daily, 6, 'Daily cap');
      if (BigInt(perTxCap) > BigInt(dailyCap)) {
        throw new Error('Per-payment cap cannot be larger than the daily cap');
      }
      const expiryTs = localInputToTs(expiry);
      return { action: 'set_policy', perTxCap, dailyCap, expiryTs };
    }, 'Update policy');
  }

  function handleAddRecipient(event: FormEvent) {
    event.preventDefault();
    void runAction(
      () => {
        const recipient = newRecipient.trim();
        if (!algosdk.isValidAddress(recipient)) {
          throw new Error('Enter a valid 58-character Algorand address');
        }
        if (status.recipients.some((entry) => entry.address === recipient)) {
          throw new Error('That address is already on the allow-list');
        }
        return { action: 'add_recipient', recipient };
      },
      'Add recipient',
    ).then((ok) => {
      if (ok) setNewRecipient('');
    });
  }

  function handleRemoveRecipient(recipient: string) {
    void runAction({ action: 'remove_recipient', recipient }, `Remove ${truncateAddress(recipient)}`);
  }

  function handlePauseToggle() {
    void runAction(
      { action: 'set_paused', paused: !policy.paused },
      policy.paused ? 'Unpause policy' : 'Pause policy',
    );
  }

  function handleWithdrawUsdc(event: FormEvent) {
    event.preventDefault();
    void runAction(
      () => ({ action: 'owner_withdraw', amount: parseDecimalToAtomic(withdrawUsdc, 6, 'USDC withdrawal amount') }),
      'Withdraw USDC',
    ).then((ok) => {
      if (ok) setWithdrawUsdc('');
    });
  }

  function handleWithdrawAlgo(event: FormEvent) {
    event.preventDefault();
    void runAction(
      () => ({ action: 'owner_withdraw_algo', amount: parseDecimalToAtomic(withdrawAlgo, 6, 'ALGO withdrawal amount') }),
      'Withdraw ALGO',
    ).then((ok) => {
      if (ok) setWithdrawAlgo('');
    });
  }

  return (
    <div className="actions">
      {!connected && (
        <div className="banner banner-info">
          Connect the policy owner&apos;s wallet to edit the policy, manage recipients, pause payments or withdraw from the vault.
          Read-only view: everything below reflects live TestNet state.
        </div>
      )}
      {connected && !isOwner && (
        <div className="banner banner-warn">
          The connected wallet is not the PolicyApp owner. Actions are disabled; switch to the owner account in your wallet.
        </div>
      )}

      <section className="panel">
        <div className="panel-head">
          <div>
            <h2>Policy &amp; pause</h2>
            <p className="panel-desc">Owner-only calls to PolicyApp. Pausing blocks all new agent payments immediately.</p>
          </div>
          <button
            type="button"
            className={`btn ${policy.paused ? 'btn-primary' : 'btn-danger'}`}
            disabled={!canAct}
            onClick={handlePauseToggle}
          >
            {policy.paused ? 'Unpause payments' : 'Pause payments'}
          </button>
        </div>
        <form className="form-grid" onSubmit={handlePolicySubmit}>
          <label className="field">
            <span>Per-payment cap (USDC)</span>
            <input
              type="text"
              inputMode="decimal"
              value={perTx}
              onChange={(event) => setPerTx(event.target.value)}
              disabled={!canAct}
              placeholder="0.02"
            />
            <span className="field-hint">Current: ${policy.perTxCapUsdc}</span>
          </label>
          <label className="field">
            <span>Daily cap (USDC)</span>
            <input
              type="text"
              inputMode="decimal"
              value={daily}
              onChange={(event) => setDaily(event.target.value)}
              disabled={!canAct}
              placeholder="0.05"
            />
            <span className="field-hint">Current: ${policy.dailyCapUsdc}</span>
          </label>
          <label className="field">
            <span>Policy expiry (local time)</span>
            <input
              type="datetime-local"
              value={expiry}
              onChange={(event) => setExpiry(event.target.value)}
              disabled={!canAct}
            />
            <span className="field-hint">Current: {new Date(Number(policy.expiryTs) * 1000).toLocaleString()}</span>
          </label>
          <div className="form-actions">
            <button type="submit" className="btn btn-primary" disabled={!canAct}>
              Update policy
            </button>
          </div>
        </form>
      </section>

      <section className="panel">
        <div className="panel-head">
          <div>
            <h2>Allow-list recipients</h2>
            <p className="panel-desc">The vault only pays addresses on this on-chain list (`allow:&lt;address&gt;` boxes).</p>
          </div>
        </div>
        {status.recipients.length === 0 ? (
          <div className="empty-state">No recipients are allow-listed. The agent cannot pay anyone until one is added.</div>
        ) : (
          <ul className="recipient-list">
            {status.recipients.map((entry) => (
              <li key={entry.address}>
                <a href={entry.explorerUrl} target="_blank" rel="noreferrer" className="mono" title={entry.address}>
                  {truncateAddress(entry.address, 10, 10)}
                </a>
                <code className="recipient-full">{entry.address}</code>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  disabled={!canAct}
                  onClick={() => handleRemoveRecipient(entry.address)}
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>
        )}
        <form className="inline-form" onSubmit={handleAddRecipient}>
          <input
            type="text"
            className="mono"
            placeholder="Algorand address to allow"
            value={newRecipient}
            onChange={(event) => setNewRecipient(event.target.value)}
            disabled={!canAct}
            spellCheck={false}
            autoComplete="off"
          />
          <button type="submit" className="btn btn-primary" disabled={!canAct}>
            Add recipient
          </button>
        </form>
      </section>

      <section className="panel">
        <div className="panel-head">
          <div>
            <h2>Withdraw from vault</h2>
            <p className="panel-desc">
              Owner withdrawals pay the policy owner and work even while paused or expired. Vault holds ${vault.usdcFormatted} USDC
              and {vault.algoFormatted} ALGO ({vault.withdrawableAlgoFormatted} ALGO withdrawable above the {vault.minAlgoFormatted}{' '}
              ALGO minimum).
            </p>
          </div>
        </div>
        <div className="withdraw-grid">
          <form className="withdraw-card" onSubmit={handleWithdrawUsdc}>
            <h3>Withdraw USDC</h3>
            <p className="field-hint">
              Available: ${vault.usdcFormatted} USDC (atomic {vault.usdc})
            </p>
            <div className="inline-form">
              <input
                type="text"
                inputMode="decimal"
                placeholder="0.01"
                value={withdrawUsdc}
                onChange={(event) => setWithdrawUsdc(event.target.value)}
                disabled={!canAct}
                aria-label="USDC amount to withdraw"
              />
              <button type="submit" className="btn btn-primary" disabled={!canAct || BigInt(vault.usdc) === 0n}>
                Withdraw USDC
              </button>
            </div>
            {withdrawUsdc.trim() && /^\d+(\.\d{1,6})?$/.test(withdrawUsdc.trim()) ? (
              <span className="field-hint">Atomic: {parseSafeAtomic(withdrawUsdc)} USDC units</span>
            ) : null}
          </form>
          <form className="withdraw-card" onSubmit={handleWithdrawAlgo}>
            <h3>Withdraw ALGO</h3>
            <p className="field-hint">
              Withdrawable: {vault.withdrawableAlgoFormatted} ALGO (atomic {vault.withdrawableAlgo}); {vault.minAlgoFormatted} ALGO
              stays locked as the vault minimum balance.
            </p>
            <div className="inline-form">
              <input
                type="text"
                inputMode="decimal"
                placeholder="0.01"
                value={withdrawAlgo}
                onChange={(event) => setWithdrawAlgo(event.target.value)}
                disabled={!canAct}
                aria-label="ALGO amount to withdraw"
              />
              <button type="submit" className="btn btn-primary" disabled={!canAct || BigInt(vault.withdrawableAlgo) === 0n}>
                Withdraw ALGO
              </button>
            </div>
            {withdrawAlgo.trim() && /^\d+(\.\d{1,6})?$/.test(withdrawAlgo.trim()) ? (
              <span className="field-hint">Atomic: {parseSafeAtomic(withdrawAlgo)} microALGO</span>
            ) : null}
          </form>
        </div>
      </section>
    </div>
  );
}

function parseSafeAtomic(value: string): string {
  try {
    return parseDecimalToAtomic(value, 6, 'Amount');
  } catch {
    return '—';
  }
}

import type { DashboardStatus } from './api';
import { formatIsoLocal, formatTs, truncateAddress } from './format';

type Props = {
  status: DashboardStatus;
  statusError: string | null;
  onRefresh: () => void;
};

export function Overview({ status, statusError, onRefresh }: Props) {
  const { policy, vault } = status;
  const spent = BigInt(policy.spentTodayEffective);
  const dailyCap = BigInt(policy.dailyCap);
  const usedPct = dailyCap > 0n ? Number((spent * 1000n) / dailyCap) / 10 : 0;
  const statusLabel = policy.paused ? 'Paused' : policy.expired ? 'Expired' : 'Active';
  const statusClass = policy.paused ? 'paused' : policy.expired ? 'expired' : 'active';

  return (
    <section className="overview" aria-label="Vault and policy status">
      {statusError && (
        <div className="banner banner-warn" role="status">
          Could not refresh on-chain state: {statusError}. Showing the last known state.
          <button type="button" className="link-btn" onClick={onRefresh}>
            Retry now
          </button>
        </div>
      )}
      {policy.paused && (
        <div className="banner banner-danger" role="status">
          Policy is paused. Every new agent payment is blocked on-chain until the owner unpauses it. Withdrawals still work while
          paused.
        </div>
      )}
      {!policy.paused && policy.expired && (
        <div className="banner banner-danger" role="status">
          Policy expired on {formatIsoLocal(policy.expiryIso)}. New agent payments are blocked until the owner sets a new expiry.
        </div>
      )}
      {status.recipientsError && (
        <div className="banner banner-warn" role="status">
          {status.recipientsError}
        </div>
      )}

      <div className="stat-grid">
        <article className="stat-card">
          <div className="stat-label">Vault balance</div>
          <div className="stat-value">${vault.usdcFormatted} <span className="stat-unit">USDC</span></div>
          <div className="stat-sub">
            {vault.algoFormatted} ALGO for fees &amp; ALGO withdrawals
          </div>
        </article>

        <article className="stat-card">
          <div className="stat-label">Per-payment cap</div>
          <div className="stat-value">${policy.perTxCapUsdc} <span className="stat-unit">USDC</span></div>
          <div className="stat-sub">Maximum for a single agent payment</div>
        </article>

        <article className="stat-card stat-card-wide">
          <div className="stat-label">Spent today (UTC day)</div>
          <div className="stat-value">
            ${policy.spentTodayUsdc} <span className="stat-unit">of ${policy.dailyCapUsdc} USDC</span>
          </div>
          <div
            className="progress"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.min(100, Math.max(0, usedPct))}
            aria-label="Daily cap used"
          >
            <div
              className={`progress-fill ${usedPct >= 90 ? 'progress-danger' : usedPct >= 60 ? 'progress-warn' : ''}`}
              style={{ width: `${Math.min(100, Math.max(0, usedPct))}%` }}
            />
          </div>
          <div className="stat-sub">
            ${policy.remainingTodayUsdc} USDC remaining today · caps reset at 00:00 UTC (not a rolling 24 hours)
          </div>
        </article>

        <article className="stat-card">
          <div className="stat-label">Policy status</div>
          <div className="stat-value">
            <span className={`status-pill status-${statusClass}`}>{statusLabel}</span>
          </div>
          <div className="stat-sub">
            Expires {formatIsoLocal(policy.expiryIso)}
            <br />
            Chain time {formatTs(status.chainTs)}
          </div>
        </article>
      </div>

      <div className="identity-row">
        <div className="identity">
          <span className="identity-label">PolicyApp</span>
          <a className="mono" href={status.links.app} target="_blank" rel="noreferrer">
            App #{status.appId}
          </a>
        </div>
        <div className="identity">
          <span className="identity-label">Vault</span>
          <a className="mono" href={status.links.vault} target="_blank" rel="noreferrer" title={status.vaultAddress}>
            {truncateAddress(status.vaultAddress)}
          </a>
        </div>
        <div className="identity">
          <span className="identity-label">Owner</span>
          <a className="mono" href={status.links.owner} target="_blank" rel="noreferrer" title={status.owner}>
            {truncateAddress(status.owner)}
          </a>
        </div>
        <div className="identity">
          <span className="identity-label">Agent</span>
          <a className="mono" href={status.links.agent} target="_blank" rel="noreferrer" title={status.agent}>
            {truncateAddress(status.agent)}
          </a>
        </div>
        <div className="identity">
          <span className="identity-label">Asset</span>
          <span className="mono">USDC ASA {status.assetId}</span>
        </div>
        <button type="button" className="btn btn-ghost btn-sm" onClick={onRefresh}>
          Refresh
        </button>
      </div>
    </section>
  );
}

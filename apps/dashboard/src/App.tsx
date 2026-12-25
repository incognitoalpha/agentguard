import { useCallback, useEffect, useState } from 'react';
import algosdk from 'algosdk';
import { useWallet } from '@txnlab/use-wallet-react';
import { WalletBar } from './WalletBar';
import { Overview } from './Overview';
import { Actions, type RunAction } from './Actions';
import { Feed } from './Feed';
import {
  buildAction,
  errorMessage,
  fetchEvents,
  fetchStatus,
  submitAction,
  type AgentEvent,
  type DashboardStatus,
} from './api';
import { base64ToBytes, bytesToBase64, truncateAddress } from './format';

const POLL_MS = 5000;

type Feedback = {
  kind: 'success' | 'error';
  message: string;
  txId?: string;
  explorerUrl?: string;
};

export default function App() {
  const { activeAddress, signTransactions } = useWallet();

  const [status, setStatus] = useState<DashboardStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [statusLoading, setStatusLoading] = useState(true);

  const [events, setEvents] = useState<AgentEvent[]>([]);
  const [eventsError, setEventsError] = useState<string | null>(null);
  const [eventsReachable, setEventsReachable] = useState(false);
  const [eventsSource, setEventsSource] = useState('http://127.0.0.1:4022');
  const [eventsLoading, setEventsLoading] = useState(true);

  const [busyLabel, setBusyLabel] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);

  const refreshStatus = useCallback(async () => {
    try {
      const next = await fetchStatus();
      setStatus(next);
      setStatusError(null);
    } catch (error) {
      setStatusError(errorMessage(error));
    } finally {
      setStatusLoading(false);
    }
  }, []);

  const refreshEvents = useCallback(async () => {
    try {
      const next = await fetchEvents();
      setEvents(next.events);
      setEventsReachable(next.reachable);
      setEventsSource(next.source);
      setEventsError(next.error ?? null);
    } catch (error) {
      setEventsError(errorMessage(error));
    } finally {
      setEventsLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshStatus();
    void refreshEvents();
    const timer = setInterval(() => {
      void refreshStatus();
      void refreshEvents();
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [refreshStatus, refreshEvents]);

  const runAction: RunAction = useCallback(
    async (actionOrFactory, label) => {
      if (busyLabel) return false;
      setFeedback(null);

      let action: Record<string, unknown>;
      try {
        action = typeof actionOrFactory === 'function' ? actionOrFactory() : actionOrFactory;
      } catch (error) {
        setFeedback({ kind: 'error', message: errorMessage(error) });
        return false;
      }

      if (!activeAddress) {
        setFeedback({ kind: 'error', message: 'Connect the policy owner wallet before making changes.' });
        return false;
      }

      setBusyLabel(`${label}: building transaction…`);
      try {
        const built = await buildAction(action);
        if (built.ownerAddress !== activeAddress) {
          throw new Error(
            `Connected wallet ${truncateAddress(activeAddress)} is not the policy owner (${truncateAddress(built.ownerAddress)}). ` +
              'Switch to the owner account in your wallet and try again.',
          );
        }

        const txns = built.txns.map((txn) => algosdk.decodeUnsignedTransaction(base64ToBytes(txn.unsignedTxnBase64)));
        setBusyLabel(`${label}: confirm in your wallet…`);
        const signed = await signTransactions(txns, built.walletIndexes);

        const signedTxns: Array<{ index: number; signedTxnBase64: string }> = [];
        for (const index of built.walletIndexes) {
          const blob = signed[index];
          if (!blob) {
            throw new Error(`Wallet did not return a signature for transaction ${index} (signing may have been cancelled).`);
          }
          signedTxns.push({ index, signedTxnBase64: bytesToBase64(blob) });
        }

        setBusyLabel(`${label}: submitting to TestNet…`);
        const submitted = await submitAction(built.buildId, signedTxns);
        setFeedback({
          kind: 'success',
          message: `${submitted.summary} — confirmed${submitted.confirmedRound ? ` in round ${submitted.confirmedRound}` : ''}.`,
          txId: submitted.txId,
          explorerUrl: submitted.explorerUrl,
        });
        await refreshStatus();
        return true;
      } catch (error) {
        setFeedback({ kind: 'error', message: errorMessage(error) });
        return false;
      } finally {
        setBusyLabel(null);
      }
    },
    [activeAddress, busyLabel, refreshStatus, signTransactions],
  );

  const isOwner = Boolean(activeAddress && status && activeAddress === status.owner);

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark" aria-hidden="true">
            AG
          </div>
          <div>
            <h1>AgentGuard</h1>
            <p>On-chain spending firewall for AI agents · Algorand TestNet</p>
          </div>
        </div>
        <WalletBar ownerAddress={status?.owner} />
      </header>

      {!status && statusLoading && (
        <div className="state-card" role="status">
          <div className="spinner" aria-hidden="true" />
          <div>
            <strong>Loading on-chain policy state…</strong>
            <p>Reading PolicyApp state, vault balances and allow-list from Algorand TestNet.</p>
          </div>
        </div>
      )}

      {!status && !statusLoading && statusError && (
        <div className="state-card state-error" role="alert">
          <div>
            <strong>Could not load the dashboard</strong>
            <p>{statusError}</p>
            <button type="button" className="btn btn-primary" onClick={() => void refreshStatus()}>
              Retry
            </button>
          </div>
        </div>
      )}

      {status && (
        <main className="content">
          <Overview status={status} statusError={statusError} onRefresh={() => void refreshStatus()} />

          {feedback && (
            <div className={`banner banner-${feedback.kind === 'success' ? 'success' : 'danger'} feedback`} role={feedback.kind === 'error' ? 'alert' : 'status'}>
              <div>
                <strong>{feedback.kind === 'success' ? 'Confirmed on-chain' : 'Action failed'}:</strong> {feedback.message}
                {feedback.txId && feedback.explorerUrl ? (
                  <>
                    {' '}
                    <a href={feedback.explorerUrl} target="_blank" rel="noreferrer" className="mono">
                      {feedback.txId}
                    </a>
                  </>
                ) : null}
              </div>
              <button type="button" className="btn btn-ghost btn-sm" aria-label="Dismiss message" onClick={() => setFeedback(null)}>
                Dismiss
              </button>
            </div>
          )}

          {busyLabel && (
            <div className="banner banner-info feedback" role="status">
              <div className="inline-spinner">
                <span className="spinner spinner-sm" aria-hidden="true" />
                <span>{busyLabel}</span>
              </div>
            </div>
          )}

          <div className="dashboard-grid">
            <div className="col-main">
              <Actions
                status={status}
                connected={Boolean(activeAddress)}
                isOwner={isOwner}
                busyLabel={busyLabel}
                runAction={runAction}
              />
            </div>
            <div className="col-side">
              <Feed
                events={events}
                eventsError={eventsError}
                reachable={eventsReachable}
                source={eventsSource}
                loading={eventsLoading}
                explorerBase={status.network.explorerBase}
                onRefresh={() => void refreshEvents()}
              />
            </div>
          </div>

          <footer className="footer">
            <span>
              TestNet prototype — unaudited, not production ready. Caps reset at 00:00 UTC. An approved seller can still overcharge
              within the caps or deliver bad data. The owner mnemonic never enters this browser; owner actions are signed by your
              wallet.
            </span>
          </footer>
        </main>
      )}
    </div>
  );
}

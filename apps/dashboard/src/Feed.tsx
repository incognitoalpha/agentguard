import type { AgentEvent } from './api';
import { formatEventTime, truncateMiddle } from './format';

type Props = {
  events: AgentEvent[];
  eventsError: string | null;
  reachable: boolean;
  source: string;
  loading: boolean;
  explorerBase: string | undefined;
  onRefresh: () => void;
};

const FALLBACK_EXPLORER = 'https://lora.algokit.io/testnet';

export function Feed({ events, eventsError, reachable, source, loading, explorerBase, onRefresh }: Props) {
  const base = explorerBase ?? FALLBACK_EXPLORER;
  const ordered = [...events].reverse();
  const allowed = events.filter((event) => event.result === 'allowed').length;
  const blocked = events.filter((event) => event.result !== 'allowed').length;

  return (
    <section className="panel feed-panel">
      <div className="panel-head">
        <div>
          <h2>Payment feed</h2>
          <p className="panel-desc">Agent payment attempts from the agent service event log, newest first. Every row links to TestNet.</p>
        </div>
        <button type="button" className="btn btn-ghost btn-sm" onClick={onRefresh}>
          Refresh
        </button>
      </div>

      <div className="feed-meta">
        <span className="tag tag-ok">{allowed} allowed</span>
        <span className="tag tag-blocked">{blocked} blocked</span>
        <span className={`feed-source ${reachable ? 'feed-source-ok' : 'feed-source-warn'}`}>
          {reachable ? 'Agent service connected' : 'Agent service not reachable'} · <span className="mono">{source}</span>
        </span>
      </div>

      {eventsError && (
        <div className="banner banner-warn" role="status">
          {eventsError}
        </div>
      )}

      {loading && events.length === 0 && !eventsError ? (
        <div className="empty-state">Loading payment feed…</div>
      ) : ordered.length === 0 ? (
        <div className="empty-state">
          <strong>No payment attempts yet.</strong>
          <span>
            Start the paid API and agent, then run <code>pnpm agent:scripted</code> (or <code>pnpm agent:llm</code>) and refresh this
            feed. Allowed payments and blocked attempts both appear here.
          </span>
        </div>
      ) : (
        <div className="table-wrap">
          <table className="feed-table">
            <thead>
              <tr>
                <th>Time</th>
                <th>Attempt</th>
                <th>Amount</th>
                <th>Result</th>
                <th>Transaction</th>
                <th>Reason</th>
              </tr>
            </thead>
            <tbody>
              {ordered.map((event, index) => {
                const isAllowed = event.result === 'allowed';
                return (
                  <tr key={`${event.time}-${event.url}-${event.txId ?? index}`} className={isAllowed ? 'row-allowed' : 'row-blocked'}>
                    <td className="nowrap" title={event.time}>
                      {formatEventTime(event.time)}
                    </td>
                    <td>
                      <div className="attempt-url" title={event.url}>
                        {truncateMiddle(event.url, 40)}
                      </div>
                      {event.receiver ? (
                        <div className="attempt-receiver mono" title={event.receiver}>
                          → {truncateMiddle(event.receiver, 28)}
                        </div>
                      ) : null}
                    </td>
                    <td className="nowrap">{event.amount} USDC</td>
                    <td>
                      <span className={`tag ${isAllowed ? 'tag-ok' : 'tag-blocked'}`}>{isAllowed ? 'Allowed' : 'Blocked'}</span>
                    </td>
                    <td>
                      {event.txId ? (
                        <a className="mono" href={`${base}/transaction/${event.txId}`} target="_blank" rel="noreferrer" title={event.txId}>
                          {event.txId.slice(0, 8)}…{event.txId.slice(-6)}
                        </a>
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </td>
                    <td className="reason-cell">{event.reason ?? <span className="muted">Paid via guarded vault</span>}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

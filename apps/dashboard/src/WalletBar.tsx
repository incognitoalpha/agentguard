import { useState } from 'react';
import { useWallet, type Wallet } from '@txnlab/use-wallet-react';
import { errorMessage } from './api';
import { truncateAddress } from './format';

export function WalletBar({ ownerAddress }: { ownerAddress?: string }) {
  const { wallets, activeAddress, activeWallet, isReady } = useWallet();
  const [menuOpen, setMenuOpen] = useState(false);
  const [connectingId, setConnectingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const isOwner = Boolean(activeAddress && ownerAddress && activeAddress === ownerAddress);

  async function connect(wallet: Wallet) {
    setConnectingId(wallet.id);
    setError(null);
    try {
      if (wallet.isConnected) {
        wallet.setActive();
      } else {
        await wallet.connect();
      }
      setMenuOpen(false);
    } catch (err) {
      setError(`Could not connect ${wallet.metadata.name}: ${errorMessage(err)}`);
    } finally {
      setConnectingId(null);
    }
  }

  async function disconnect() {
    setError(null);
    try {
      await (activeWallet ?? undefined)?.disconnect();
    } catch (err) {
      setError(`Could not disconnect: ${errorMessage(err)}`);
    }
  }

  return (
    <div className="wallet-bar">
      {activeAddress ? (
        <>
          <div className="wallet-chip" title={activeAddress}>
            <span className={`dot ${isOwner ? 'dot-ok' : 'dot-warn'}`} />
            <span className="mono">{truncateAddress(activeAddress)}</span>
            <span className={`tag ${isOwner ? 'tag-ok' : 'tag-warn'}`}>{isOwner ? 'Owner wallet' : 'Not policy owner'}</span>
          </div>
          <button type="button" className="btn btn-ghost" onClick={() => void disconnect()}>
            Disconnect
          </button>
        </>
      ) : (
        <div className="wallet-connect">
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => {
              setError(null);
              setMenuOpen((open) => !open);
            }}
            disabled={!isReady}
          >
            {isReady ? 'Connect wallet' : 'Loading wallets…'}
          </button>
          {menuOpen && (
            <div className="wallet-menu" role="dialog" aria-label="Choose a wallet">
              <div className="wallet-menu-head">
                <strong>Connect an Algorand wallet</strong>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => setMenuOpen(false)}>
                  Close
                </button>
              </div>
              <p className="hint">
                TestNet only. The wallet must hold the <strong>owner</strong> account of the policy. Pera and Defly show a QR code or
                deep link; Lute and Kibisis are browser extensions.
              </p>
              <ul className="wallet-list">
                {wallets.map((wallet) => (
                  <li key={wallet.id}>
                    <button
                      type="button"
                      className="wallet-option"
                      disabled={connectingId !== null}
                      onClick={() => void connect(wallet)}
                    >
                      {wallet.metadata.icon ? <img src={wallet.metadata.icon} alt="" width={24} height={24} /> : null}
                      <span>{wallet.metadata.name}</span>
                      <span className="wallet-option-state">
                        {connectingId === wallet.id ? 'Connecting…' : wallet.isConnected ? 'Connected — use' : 'Connect'}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
      {error && (
        <div className="wallet-error" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}

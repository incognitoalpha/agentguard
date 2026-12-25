import { WalletManager } from '@txnlab/use-wallet-react';
import { pera } from '@perawallet/use-wallet-pera';
import { defly } from '@txnlab/use-wallet-defly';
import { lute } from '@galaxypay/use-wallet-lute';
import { kibisis } from '@txnlab/use-wallet-kibisis';

/**
 * Browser wallets only. The owner mnemonic is never present in the browser:
 * owner transactions are built by the dashboard server and signed in the
 * wallet (Pera, Defly, Lute, Kibisis); vault LogicSig legs are signed
 * server-side with the public vault bytecode.
 */
export const walletManager = new WalletManager({
  wallets: [pera(), defly(), lute(), kibisis()],
  defaultNetwork: 'testnet',
  options: { persistNetwork: true },
});

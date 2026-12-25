/**
 * Phase 2 TestNet deployment (`pnpm setup`).
 *
 * Compiles PolicyApp from source, deploys it, funds its box balance, compiles
 * the vault LogicSig, funds it, opts it into USDC with a fee-pooled group,
 * registers the vault, funds it with USDC, allow-lists SELLER and sets the
 * demo policy (0.02 USDC per payment, 0.05 USDC per day, 7 days).
 */
import { loadEnv } from './lib/chain.js';
import { deployFresh } from './lib/deploy.js';

async function main(): Promise<void> {
  loadEnv();
  await deployFresh({ mode: 'setup' });
}

main().catch((error) => {
  console.error('[setup] FAILED', error);
  process.exit(1);
});

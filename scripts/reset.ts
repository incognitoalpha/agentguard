/**
 * Fresh demo deployment with zero spend (`pnpm reset`).
 *
 * Reclaims USDC and withdrawable ALGO from the previous Phase 2 vault back to
 * OWNER, then runs the same fresh deployment as `pnpm setup`: new PolicyApp,
 * new vault LogicSig, zero `spent_today`, fresh 7-day expiry.
 */
import { loadEnv } from './lib/chain.js';
import { deployFresh, reclaimPreviousDeployment } from './lib/deploy.js';

async function main(): Promise<void> {
  loadEnv();
  const reclaimed = await reclaimPreviousDeployment();
  for (const note of reclaimed.notes) console.log(`[reset] ${note}`);
  await deployFresh({ mode: 'reset', reclaimed });
}

main().catch((error) => {
  console.error('[reset] FAILED', error);
  process.exit(1);
});

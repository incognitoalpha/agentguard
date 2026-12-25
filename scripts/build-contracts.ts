/**
 * Compiles the Algorand Python contracts into contracts/artifacts/ (gitignored).
 *
 * Needed after a fresh clone (or `git clean`) before running the API, agent,
 * dashboard, attack script or test-case scripts against an existing deployment.
 * `pnpm run setup` / `pnpm run reset` also compile from source when deploying.
 *
 *   pnpm run contracts:build
 *
 * - Always compiles contracts/policy_app.py → PolicyApp.{approval,clear}.bin.
 * - If APP_ID is set in .env, compiles contracts/vault_lsig.py with that
 *   APP_ID / USDC_ASA_ID, verifies its address against VAULT_ADDRESS (when set)
 *   and only then replaces contracts/artifacts/vault_lsig.bin.
 * - With no APP_ID (brand-new clone before deploy) only PolicyApp is compiled;
 *   `pnpm run setup` compiles the vault for the new APP_ID.
 */
import { cpSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  CONTRACT_ARTIFACTS_DIR,
  compilePolicyApp,
  compileVaultLsigTo,
  loadEnv,
} from './lib/chain.js';

const VAULT_TMP_OUT = 'artifacts/.vault-build';

function build(): void {
  loadEnv();

  console.log('[contracts:build] compiling contracts/policy_app.py -> contracts/artifacts/');
  const policy = compilePolicyApp('artifacts');
  console.log(
    `[contracts:build] PolicyApp approval ${policy.approvalProgram.length} bytes, clear ${policy.clearProgram.length} bytes`,
  );

  const appIdText = process.env.APP_ID?.trim();
  if (!appIdText) {
    console.log(
      '[contracts:build] APP_ID is not set; skipped vault_lsig.bin. Run `pnpm run setup` to deploy and compile the vault, or set APP_ID and re-run.',
    );
    return;
  }
  const appId = BigInt(appIdText);
  const assetId = BigInt(process.env.USDC_ASA_ID?.trim() || USDC_FALLBACK);
  const expected = process.env.VAULT_ADDRESS?.trim();
  const tmpAbs = resolve(CONTRACT_ARTIFACTS_DIR, '.vault-build');
  rmSync(tmpAbs, { recursive: true, force: true });
  try {
    const lsig = compileVaultLsigTo(appId, assetId, VAULT_TMP_OUT);
    const address = lsig.address().toString();
    if (expected && expected !== address) {
      throw new Error(
        `compiled vault ${address} does not match VAULT_ADDRESS ${expected}; check APP_ID / USDC_ASA_ID in .env (or run \`pnpm run setup\` / \`pnpm run reset\`). Existing contracts/artifacts/vault_lsig.bin was left untouched.`,
      );
    }
    mkdirSync(CONTRACT_ARTIFACTS_DIR, { recursive: true });
    for (const name of readdirSync(tmpAbs)) {
      cpSync(resolve(tmpAbs, name), resolve(CONTRACT_ARTIFACTS_DIR, name));
    }
    console.log(
      `[contracts:build] vault_lsig.bin compiled for APP_ID=${appId} USDC_ASA_ID=${assetId}: address ${address}${expected ? ' (matches VAULT_ADDRESS)' : ''}`,
    );
  } finally {
    rmSync(tmpAbs, { recursive: true, force: true });
  }
}

const USDC_FALLBACK = '10458941';

try {
  build();
} catch (error) {
  console.error('[contracts:build] FAILED', error instanceof Error ? error.message : error);
  process.exit(1);
}

import algosdk from 'algosdk';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { findRepoRoot } from './env.js';

export function vaultBytecodePath(): string {
  return resolve(findRepoRoot(), 'contracts/artifacts/vault_lsig.bin');
}

export function loadVaultLsig(bytecodePath = vaultBytecodePath()): algosdk.LogicSigAccount {
  let program: Uint8Array;
  try {
    program = new Uint8Array(readFileSync(bytecodePath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(
        `Vault LogicSig bytecode is missing at ${bytecodePath}. Run \`pnpm run contracts:build\` to compile it for the APP_ID in .env, or \`pnpm run setup\` / \`pnpm run reset\` to deploy.`,
      );
    }
    throw error;
  }
  return new algosdk.LogicSigAccount(program);
}

export function getVaultAddress(lsig: algosdk.LogicSigAccount): string {
  return lsig.address().toString();
}

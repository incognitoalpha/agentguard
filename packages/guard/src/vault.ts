import algosdk from 'algosdk';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { findRepoRoot } from './env.js';

export function vaultBytecodePath(): string {
  return resolve(findRepoRoot(), 'contracts/artifacts/vault_lsig.bin');
}

export function loadVaultLsig(bytecodePath = vaultBytecodePath()): algosdk.LogicSigAccount {
  const program = new Uint8Array(readFileSync(bytecodePath));
  return new algosdk.LogicSigAccount(program);
}

export function getVaultAddress(lsig: algosdk.LogicSigAccount): string {
  return lsig.address().toString();
}

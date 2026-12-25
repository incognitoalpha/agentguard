import algosdk from 'algosdk';
import { config } from 'dotenv';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export function findRepoRoot(start = process.cwd()): string {
  let dir = resolve(start);
  for (;;) {
    if (
      existsSync(resolve(dir, 'pnpm-workspace.yaml')) ||
      existsSync(resolve(dir, '.env.example'))
    ) {
      return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`Could not find repo root from ${start}`);
    dir = parent;
  }
}

export function loadRepoEnv(): void {
  config({ path: resolve(findRepoRoot(), '.env') });
}

export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

export function getAlgodClient(): algosdk.Algodv2 {
  const server = process.env.ALGOD_SERVER || 'https://testnet-api.algonode.cloud';
  const port = process.env.ALGOD_PORT || '443';
  const token = process.env.ALGOD_TOKEN || '';
  return new algosdk.Algodv2(token, server, port);
}

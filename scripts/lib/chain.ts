import algosdk from 'algosdk';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { findRepoRoot, loadRepoEnv, requireEnv } from '../../packages/guard/src/env.js';

export const REPO_ROOT = findRepoRoot();
export const ARTIFACTS_DIR = resolve(REPO_ROOT, 'artifacts');
export const CONTRACT_ARTIFACTS_DIR = resolve(REPO_ROOT, 'contracts', 'artifacts');

export function loadEnv(): void {
  loadRepoEnv();
}

export function getAlgod(): algosdk.Algodv2 {
  const server = requireEnv('ALGOD_SERVER');
  const port = process.env.ALGOD_PORT || '443';
  const token = process.env.ALGOD_TOKEN || '';
  return new algosdk.Algodv2(token, server, port);
}

export function getIndexer(): algosdk.Indexer {
  const server = requireEnv('INDEXER_SERVER');
  const port = process.env.INDEXER_PORT || '443';
  const token = process.env.INDEXER_TOKEN || '';
  return new algosdk.Indexer(token, server, port);
}

export function decodeSelector(signature: string): Uint8Array {
  return algosdk.ABIMethod.fromSignature(signature).getSelector();
}

export function addressArg(addr: string): Uint8Array {
  return algosdk.decodeAddress(addr).publicKey;
}

export function mnemonicAccount(envName: string): { addr: string; sk: Uint8Array } {
  const mnemonic = requireEnv(envName);
  const account = algosdk.mnemonicToSecretKey(mnemonic);
  return { addr: account.addr.toString(), sk: account.sk };
}

export async function confirm(algod: algosdk.Algodv2, txId: string): Promise<Record<string, unknown>> {
  return (await algosdk.waitForConfirmation(algod, txId, 10)) as unknown as Record<string, unknown>;
}

export async function sendSigned(
  algod: algosdk.Algodv2,
  signed: Uint8Array | Uint8Array[],
  waitForTxId: string,
): Promise<Record<string, unknown>> {
  await algod.sendRawTransaction(signed).do();
  return confirm(algod, waitForTxId);
}

export async function algoBalance(algod: algosdk.Algodv2, addr: string): Promise<bigint> {
  const info = await algod.accountInformation(addr).do();
  return BigInt((info as unknown as { amount: bigint | number }).amount ?? 0);
}

/** Returns 0 when the account is not opted into the ASA. */
export async function assetBalance(algod: algosdk.Algodv2, addr: string, assetId: bigint): Promise<bigint> {
  try {
    const info = await algod.accountAssetInformation(addr, assetId).do();
    const holding = (info as unknown as { assetHolding?: { amount?: bigint | number } }).assetHolding;
    return holding?.amount === undefined ? 0n : BigInt(holding.amount);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/404|not found|does not exist|no asset/i.test(message)) return 0n;
    throw error;
  }
}

export async function isOptedIn(algod: algosdk.Algodv2, addr: string, assetId: bigint): Promise<boolean> {
  try {
    const info = await algod.accountAssetInformation(addr, assetId).do();
    return Boolean((info as unknown as { assetHolding?: unknown }).assetHolding);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/404|not found|does not exist|no asset/i.test(message)) return false;
    throw error;
  }
}

export function algokitEnvPath(): string {
  return [
    process.env.Path || process.env.PATH || '',
    'C:\\Users\\sarth\\AppData\\Roaming\\Python\\Python312\\Scripts',
    'C:\\Users\\sarth\\.local\\bin',
  ].join(';');
}

/** Compiles contracts/policy_app.py into contracts/<outDir> (default contracts/artifacts). */
export function compilePolicyApp(outDir = 'artifacts'): { approvalProgram: Uint8Array; clearProgram: Uint8Array } {
  const absOut = resolve(REPO_ROOT, 'contracts', outDir);
  mkdirSync(absOut, { recursive: true });
  const envPath = algokitEnvPath();
  execFileSync(
    'algokit',
    ['compile', 'py', 'contracts/policy_app.py', '--out-dir', outDir, '--output-bytecode'],
    { cwd: REPO_ROOT, env: { ...process.env, Path: envPath, PATH: envPath }, stdio: 'pipe' },
  );
  const approval = resolve(absOut, 'PolicyApp.approval.bin');
  const clear = resolve(absOut, 'PolicyApp.clear.bin');
  if (!existsSync(approval) || !existsSync(clear)) {
    throw new Error(`PolicyApp compile finished but approval/clear bytecode is missing in ${absOut}`);
  }
  return {
    approvalProgram: new Uint8Array(readFileSync(approval)),
    clearProgram: new Uint8Array(readFileSync(clear)),
  };
}

/** Compiles contracts/policy_app.py into contracts/artifacts/ if not already built. */
export function compilePolicyAppIfMissing(): void {
  const approval = resolve(CONTRACT_ARTIFACTS_DIR, 'PolicyApp.approval.bin');
  const clear = resolve(CONTRACT_ARTIFACTS_DIR, 'PolicyApp.clear.bin');
  if (existsSync(approval) && existsSync(clear)) return;
  compilePolicyApp('artifacts');
}

/**
 * Compiles contracts/vault_lsig.py with the real APP_ID / USDC_ASA_ID template
 * values into contracts/<outDir>/vault_lsig.bin and returns the LogicSig.
 * NOTE: algokit resolves --out-dir relative to the contract's directory.
 */
export function compileVaultLsigTo(appId: bigint, usdcAsaId: bigint, outDir = 'artifacts'): algosdk.LogicSigAccount {
  const absOut = resolve(REPO_ROOT, 'contracts', outDir);
  mkdirSync(absOut, { recursive: true });
  const envPath = algokitEnvPath();
  execFileSync(
    'algokit',
    [
      'compile',
      'py',
      'contracts/vault_lsig.py',
      '--out-dir',
      outDir,
      '-T',
      `APP_ID=${appId}`,
      '-T',
      `USDC_ASA_ID=${usdcAsaId}`,
      '--output-bytecode',
    ],
    { cwd: REPO_ROOT, env: { ...process.env, Path: envPath, PATH: envPath }, stdio: 'pipe' },
  );
  const bytecodePath = resolve(absOut, 'vault_lsig.bin');
  if (!existsSync(bytecodePath)) throw new Error(`vault bytecode missing at ${bytecodePath}`);
  const program = new Uint8Array(readFileSync(bytecodePath));
  return new algosdk.LogicSigAccount(program);
}

export function compileVaultLsig(appId: bigint, usdcAsaId: bigint): algosdk.LogicSigAccount {
  return compileVaultLsigTo(appId, usdcAsaId, 'artifacts');
}

export type GlobalStateEntry = { uint?: bigint; bytes?: Uint8Array };

type GlobalStateRawEntry = {
  key: string | Uint8Array;
  value: { type?: number; uint?: bigint | number; bytes?: string | Uint8Array };
};

function rawBytes(value: string | Uint8Array): Uint8Array {
  return typeof value === 'string' ? new Uint8Array(Buffer.from(value, 'base64')) : new Uint8Array(value);
}

export async function readAppGlobalState(
  algod: algosdk.Algodv2,
  appId: bigint,
): Promise<Record<string, GlobalStateEntry>> {
  const app = await algod.getApplicationByID(appId).do();
  const params = (app as unknown as { params?: { globalState?: GlobalStateRawEntry[] } }).params;
  const out: Record<string, GlobalStateEntry> = {};
  for (const entry of params?.globalState ?? []) {
    const key = Buffer.from(rawBytes(entry.key)).toString('utf8');
    // algosdk v3 decodes both fields as present; `type` selects the entry kind
    // (1 = bytes, 2 = uint).
    if (entry.value.type === 1 || (entry.value.type === undefined && entry.value.bytes !== undefined && entry.value.uint === undefined)) {
      if (entry.value.bytes !== undefined) out[key] = { bytes: rawBytes(entry.value.bytes) };
    } else if (entry.value.uint !== undefined) {
      out[key] = { uint: BigInt(entry.value.uint) };
    } else if (entry.value.bytes !== undefined) {
      out[key] = { bytes: rawBytes(entry.value.bytes) };
    }
  }
  return out;
}

export function addressToString(value: Uint8Array): string {
  return algosdk.encodeAddress(value);
}

export function be64(value: bigint): Uint8Array {
  return algosdk.encodeUint64(value);
}

export function artifactsPath(...parts: string[]): string {
  mkdirSync(ARTIFACTS_DIR, { recursive: true });
  return resolve(ARTIFACTS_DIR, ...parts);
}

export function writeArtifact(name: string, value: unknown): string {
  const path = artifactsPath(name);
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  return path;
}

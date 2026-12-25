import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { findRepoRoot } from '../../packages/guard/src/env.js';

export function repoRoot(): string {
  return findRepoRoot();
}

export function artifactsDir(): string {
  const dir = resolve(repoRoot(), 'artifacts');
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function readJsonFile<T>(path: string, fallback: T): T {
  if (!existsSync(path)) return fallback;
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

export function writeJsonFile(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

export function updateEnvFile(updates: Record<string, string>): void {
  const envPath = resolve(repoRoot(), '.env');
  const existing = existsSync(envPath) ? readFileSync(envPath, 'utf8') : '';
  const lines = existing.split(/\r?\n/);
  const keys = new Set(Object.keys(updates));
  const out: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      out.push(line);
      continue;
    }
    const idx = trimmed.indexOf('=');
    if (idx === -1) {
      out.push(line);
      continue;
    }
    const key = trimmed.slice(0, idx).trim();
    if (keys.has(key)) {
      out.push(`${key}=${updates[key]}`);
      keys.delete(key);
    } else {
      out.push(line);
    }
  }
  for (const key of keys) out.push(`${key}=${updates[key]}`);
  writeFileSync(envPath, `${out.filter((l) => l !== undefined).join('\n')}\n`, 'utf8');
  for (const [key, value] of Object.entries(updates)) process.env[key] = value;
}

export function updateTxIds(entry: Record<string, unknown>): void {
  const path = resolve(artifactsDir(), 'txids.json');
  const current = readJsonFile<Record<string, unknown>>(path, {});
  writeJsonFile(path, { ...current, ...entry });
}

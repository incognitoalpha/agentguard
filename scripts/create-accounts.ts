import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import algosdk from 'algosdk';

const root = resolve(import.meta.dirname, '..');
const envPath = resolve(root, '.env');
const examplePath = resolve(root, '.env.example');

function parseEnv(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const idx = trimmed.indexOf('=');
    if (idx === -1) continue;
    out.set(trimmed.slice(0, idx).trim(), trimmed.slice(idx + 1).trim());
  }
  return out;
}

const env = parseEnv(existsSync(envPath) ? readFileSync(envPath, 'utf8') : readFileSync(examplePath, 'utf8'));
const example = parseEnv(readFileSync(examplePath, 'utf8'));

const roles = [
  ['OWNER', 'OWNER_MNEMONIC', 'OWNER_ADDRESS'],
  ['AGENT', 'AGENT_MNEMONIC', 'AGENT_ADDRESS'],
  ['SELLER', 'SELLER_MNEMONIC', 'SELLER_ADDRESS'],
  ['ATTACKER', 'ATTACKER_MNEMONIC', 'ATTACKER_ADDRESS'],
] as const;

const summaries: string[] = [];

for (const [role, mnemonicKey, addressKey] of roles) {
  let mnemonic = env.get(mnemonicKey) ?? '';
  let address = env.get(addressKey) ?? '';

  if (!mnemonic) {
    const account = algosdk.generateAccount();
    mnemonic = algosdk.secretKeyToMnemonic(account.sk);
    address = account.addr.toString();
    env.set(mnemonicKey, mnemonic);
    env.set(addressKey, address);
  } else {
    const account = algosdk.mnemonicToSecretKey(mnemonic);
    address = account.addr.toString();
    env.set(addressKey, address);
  }

  if (role === 'SELLER') {
    env.set('SELLER_ADDRESS', address);
    env.set('SELLER_MNEMONIC', mnemonic);
  }
  if (role === 'ATTACKER') {
    env.set('ATTACKER_ADDRESS', address);
    env.set('ATTACKER_MNEMONIC', mnemonic);
  }
  summaries.push(`${role}: ${address}`);
}

// Persist every key from the example (plus the generated secrets) in a stable order.
const keys = [...new Set([...example.keys(), ...env.keys()])];
const lines = keys.map((key) => `${key}=${env.get(key) ?? ''}`);
writeFileSync(envPath, `${lines.join('\n')}\n`, 'utf8');

console.log('Accounts ready (stored in .env, never committed):');
for (const line of summaries) console.log(`  ${line}`);
console.log(`Wrote ${envPath}`);

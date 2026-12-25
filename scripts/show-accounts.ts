/**
 * Prints public addresses and TestNet balances/opt-in status for all roles.
 * Never prints mnemonics or secret keys.
 */
import { algoBalance, assetBalance, getAlgod, isOptedIn, loadEnv, mnemonicAccount } from './lib/chain.js';

async function main(): Promise<void> {
  loadEnv();
  const algod = getAlgod();
  const assetId = BigInt(process.env.USDC_ASA_ID || '10458941');
  console.log(`algod: ${process.env.ALGOD_SERVER}`);
  console.log(`USDC ASA: ${assetId}`);
  console.log(`APP_ID: ${process.env.APP_ID || '(unset)'}`);
  console.log(`VAULT_ADDRESS: ${process.env.VAULT_ADDRESS || '(unset)'}\n`);

  for (const role of ['OWNER', 'AGENT', 'SELLER', 'ATTACKER']) {
    const account = mnemonicAccount(`${role}_MNEMONIC`);
    const algo = await algoBalance(algod, account.addr);
    const optedIn = await isOptedIn(algod, account.addr, assetId);
    const usdc = optedIn ? await assetBalance(algod, account.addr, assetId) : 0n;
    console.log(
      `${role.padEnd(8)} ${account.addr}  ALGO=${(Number(algo) / 1e6).toFixed(6)}  USDC=${(Number(usdc) / 1e6).toFixed(6)}  optedIn=${optedIn}`,
    );
  }

  if (process.env.VAULT_ADDRESS) {
    const vault = process.env.VAULT_ADDRESS;
    const algo = await algoBalance(algod, vault);
    const optedIn = await isOptedIn(algod, vault, assetId);
    const usdc = optedIn ? await assetBalance(algod, vault, assetId) : 0n;
    console.log(
      `${'VAULT'.padEnd(8)} ${vault}  ALGO=${(Number(algo) / 1e6).toFixed(6)}  USDC=${(Number(usdc) / 1e6).toFixed(6)}  optedIn=${optedIn}`,
    );
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

# AgentGuard

A spending firewall that lets AI agents pay for APIs, within limits enforced on-chain.

Track: Agentic Commerce (x402 & Agentic Payments). **Algorand TestNet only.** Never commit mnemonics or `.env`.

See [`docs/prd.md`](docs/prd.md) for the full PRD and build plan.

## Current status

**Phases 0–2 complete**: Gate 0 passed on Algorand TestNet, the Phase 2 contracts pass all 15 LocalNet tests, and `pnpm run setup` / `pnpm run reset` deploy and verify a fresh PolicyApp + vault on TestNet. Phase 3 (guard library, paid API, agent) is next.

- **T0.1 Project** — done.
- **T0.2 Accounts** — done: four TestNet accounts, funded with ALGO; OWNER/SELLER/ATTACKER opted into USDC (ASA 10458941).
- **T0.3 Baseline x402** — done (TC-01): HTTP 200 from `/weather`, settlement tx `S4GDR7IOF4RVRSU77OK6FDXDILGONPM4EV7354OHO62JHPPAAPHA`.
- **T1.1 Minimal guard** — done (Gate 0 stub): `PolicyApp` APP_ID `782016584`, vault `TKRDJXS2EW65DCEKMEIFP7OTYZASRYE7J2TIYRFMA4AGMHCK2NNSRNAYEE`. This stub deployment is replaced by Phase 2.
- **T1.2 Custom client scheme** — done (TC-02): guarded three-transaction payment verified and settled through hosted GoPlausible; settlement tx `XRKA3CDOLGJFKSUJ3Q55NGN777QVPF6WZZYOG7TGT2CPCAZCQ7RQ` (round 70556880, group fee payer + `authorize()` + vault USDC transfer).
- **T1.3 Decide** — Gate 0 passed; continue with this design.
- **T2.1 PolicyApp** — done: `create`, `set_vault` (once), `set_policy`, `add_recipient` / `remove_recipient` (BoxMap `allow:<address>`), `set_paused`, `authorize()` (agent only; pause, expiry, vault/asset/sender/amount, allow-list, UTC-day spend reset, per-tx and daily caps), `owner_withdraw()` (USDC) and `owner_withdraw_algo()` (ALGO); update/delete/clear rejected.
- **T2.2 Vault LogicSig** — done: fixed `APP_ID` / `USDC_ASA_ID`; only opt-in, `authorize()` USDC transfers, `owner_withdraw()` USDC transfers, and `owner_withdraw_algo()` ALGO payments; fee 0, no rekey/close-out/asset-sender.
- **T2.3 Deployment** — done: `scripts/setup.ts` and `scripts/reset.ts` (shared code in `scripts/lib/deploy.ts`). Current TestNet deployment: `APP_ID=782033776`, vault `7NCPGY5FSYKQAY5B4JMW7S6YU32OLT6NR2WE2UCY3T3GGKTZBSNFQWHFLY`, policy 0.02 USDC per payment / 0.05 USDC per day / expires 2027-01-01T14:00:22Z, vault funded with 0.3 USDC and 0.35 ALGO, `spent_today=0`. Artifacts: `artifacts/deployment.json`, `artifacts/reset.json`, `artifacts/txids.json`.
- See the Build Log in `docs/prd.md` for full details and tx IDs.

## Layout

```
agentguard/
  contracts/            policy_app.py, vault_lsig.py (Algorand Python), tests/ (LocalNet)
  packages/guard/       env helpers, vault LogicSig loader, group builder, x402 client scheme
  services/api/         Hono + @x402/hono paid API (Phase 3 routes)
  services/agent/       (Phase 3)
  apps/dashboard/       (Phase 4)
  scripts/              accounts, USDC helpers, setup, reset, test-case scripts
  docs/prd.md           PRD + build log
```

## Requirements

- Node 22 LTS, pnpm 10
- AlgoKit 2.10.2 with `algokit compile py` working (PuyaPy 5.10.1 via Python 3.12); `algokit`, Python 3.12 Scripts and `~/.local/bin` on `PATH`
- Docker Desktop + `algokit localnet start` for the contract tests (TestNet deployment does not need LocalNet)

## Setup

```bash
pnpm install
cp .env.example .env        # fill by running the script below, or edit manually
pnpm accounts:create        # generates OWNER / AGENT / SELLER / ATTACKER keys into .env
pnpm accounts:show          # prints public addresses + balances (no secrets)
```

`USDC_ASA_ID=10458941` (Algorand TestNet USDC), `FACILITATOR_URL=https://facilitator.goplausible.xyz`.

### TestNet funding (human action required once)

1. Fund **OWNER, AGENT, SELLER, ATTACKER** with TestNet ALGO (e.g. https://lora.algokit.io/testnet/fund). Keep at least 1 ALGO free in OWNER per fresh deployment (see below).
2. `pnpm usdc:opt-in` — opts OWNER, SELLER and ATTACKER into USDC (each pays its own 0.001 ALGO fee).
3. Send TestNet USDC from https://faucet.circle.com/ (Algorand Testnet) to an opted-in account. The faucet is rate-limited per address and may take a few minutes to deliver; if OWNER is rate-limited, fund SELLER and run `pnpm usdc:seed-owner` to move 0.5 USDC to OWNER.

### Deploy on TestNet

```bash
pnpm run setup    # deploy PolicyApp, fund box balance, compile + opt-in + fund vault, set policy
pnpm run reset    # reclaim previous vault USDC/ALGO, then fresh deployment with zero spend
```

Note: use `pnpm run setup` / `pnpm run reset` — bare `pnpm setup` is a built-in pnpm command, not this project's script.

`setup` force-compiles `contracts/policy_app.py` into `contracts/artifacts/`, deploys `PolicyApp` with the 7-uint / 3-byte schema, funds the app account 0.13 ALGO for box MBR, compiles `vault_lsig.py` with the real `APP_ID`/`USDC_ASA_ID` into `contracts/artifacts/vault_lsig.bin`, funds the vault 0.35 ALGO, opts it into USDC with a fee-pooled group (vault fee 0), calls `set_vault`, funds 0.3 USDC, allow-lists SELLER, and sets the demo policy: **0.02 USDC per payment, 0.05 USDC per day, 7-day expiry**. It verifies state, box, opt-in and balances on-chain, then updates `.env` (`APP_ID`, `VAULT_ADDRESS`) and writes `artifacts/deployment.json` + `artifacts/setup.json`.

`reset` first sweeps USDC and withdrawable ALGO from the previous Phase 2 vault back to OWNER using `owner_withdraw()` / `owner_withdraw_algo()` (leaving the vault's 0.2 ALGO minimum balance, and skipping legacy stub vaults whose bytecode does not match), then runs the same fresh deployment with `spent_today=0` and writes `artifacts/reset.json`. A previous deployment can only be reclaimed if `contracts/artifacts/vault_lsig.bin` matches it or it can be recompiled from `vault_lsig.py` with the old `APP_ID` (true for all Phase 2 deployments).

**ALGO budget per fresh deployment:** each deployment permanently locks about 0.78 ALGO (0.4495 creator app minimum balance + 0.13 app account funding + 0.2 old vault minimum balance) plus ~0.008 ALGO in fees, and needs ~0.95 ALGO of free OWNER balance at deployment time. Reclaiming the previous vault recovers ALGO above its 0.2 ALGO minimum. After the current reset OWNER has only 0.088 ALGO free, so fund OWNER via the TestNet faucet before running more resets or demo rehearsals. Optional env overrides: `APP_FUNDING`, `VAULT_ALGO_FUNDING`, `VAULT_USDC_FUNDING`.

### Earlier Gate 0 scripts

`pnpm tc01` (baseline wallet x402 payment from OWNER) and `pnpm tc02` (guarded three-transaction x402 payment through the hosted facilitator using the current `.env` deployment) remain available; their recorded Gate 0 results are in `artifacts/tc01-baseline.json` and `artifacts/tc02-gate0.json`.

## LocalNet contract tests (no TestNet funds needed)

```bash
algokit localnet start
pnpm contracts:test
```

`contracts/tests/policy.test.ts` (run with `tsx --test --test-concurrency=1`) creates a fresh ASA, PolicyApp, vault LogicSig and funded role accounts from the LocalNet master account for each scenario and submits real transactions (no mocks):

- TC-03..TC-12: `PolicyApp` owner-only methods, schema immutability (no update/delete/clear), per-payment cap boundary, daily cap, UTC-day reset using devmode `setBlockOffsetTimestamp` (advances the next block timestamp; reset to 0 after), allow-list add/remove, pause/unpause, expiry, non-agent/wrong-asset/wrong-sender `authorize()` rejections.
- TC-13, TC-13b: owner USDC and ALGO withdrawals including while paused and expired; non-owner and wrong-receiver calls rejected.
- TC-14..TC-17: vault transfer without an app call, one `authorize()` with two vault transfers, rekey / asset close-out / non-zero vault fee, and a call to a different app ID in the group are all rejected.

The LocalNet master account comes from `LOCALNET_MASTER_MNEMONIC` or KMD's `unencrypted-default-wallet` (token `aaaa…`, port 4002).

## Pinned versions

`@x402/core`, `@x402/avm`, `@x402/fetch`, `@x402/hono` `2.35.0`; `algosdk` `3.9.0`; `@algorandfoundation/algokit-utils` `10.0.0-alpha.46`; `hono` `4.13.28`; `@hono/node-server` `2.2.0`; `typescript` `5.9.3`; `tsx` `4.23.16`.

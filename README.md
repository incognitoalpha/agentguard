# AgentGuard

A spending firewall that lets AI agents pay for APIs, within limits enforced on-chain.

Track: Agentic Commerce (x402 & Agentic Payments). **Algorand TestNet only.** Never commit mnemonics or `.env`.

See [`docs/prd.md`](docs/prd.md) for the full PRD and build plan.

## Current status

**Gate 0 passed on Algorand TestNet** (end of Phase 1). Phase 2 has not been started.

- **T0.1 Project** — done.
- **T0.2 Accounts** — done: four TestNet accounts, funded with ALGO; OWNER/SELLER/ATTACKER opted into USDC (ASA 10458941).
- **T0.3 Baseline x402** — done (TC-01): HTTP 200 from `/weather`, settlement tx `S4GDR7IOF4RVRSU77OK6FDXDILGONPM4EV7354OHO62JHPPAAPHA`.
- **T1.1 Minimal guard** — done: `PolicyApp` APP_ID `782016584`, vault LogicSig `TKRDJXS2EW65DCEKMEIFP7OTYZASRYE7J2TIYRFMA4AGMHCK2NNSRNAYEE`, vault opted in and funded with 0.1 USDC. LocalNet spike also passes (`pnpm localnet:spike`).
- **T1.2 Custom client scheme** — done (TC-02): guarded three-transaction payment verified and settled through hosted GoPlausible; settlement tx `XRKA3CDOLGJFKSUJ3Q55NGN777QVPF6WZZYOG7TGT2CPCAZCQ7RQ` (round 70556880, group fee payer + `authorize()` + vault USDC transfer).
- **T1.3 Decide** — Gate 0 passed; continue with this design.
- See the Build Log in `docs/prd.md` for full details and tx IDs.

## Layout

```
agentguard/
  contracts/            policy_app.py, vault_lsig.py (Algorand Python)
  packages/guard/       env helpers, vault LogicSig loader, group builder, x402 client scheme
  services/api/         Hono + @x402/hono paid API (GET /weather)
  services/agent/       (Phase 3)
  apps/dashboard/       (Phase 4)
  scripts/              account, funding, deploy, vault setup and test-case scripts
  docs/prd.md           PRD + build log
```

## Requirements

- Node 22 LTS, pnpm 10
- AlgoKit 2.10.2 with `algokit compile py` working (PuyaPy 5.10.1 via Python 3.12); `algokit`, Python 3.12 Scripts and `~/.local/bin` on `PATH`
- Docker Desktop + `algokit localnet start` for the LocalNet spike (optional; TestNet tests do not need it)

## Setup

```bash
pnpm install
cp .env.example .env        # fill by running the script below, or edit manually
pnpm accounts:create        # generates OWNER / AGENT / SELLER / ATTACKER keys into .env
pnpm accounts:show          # prints public addresses + balances (no secrets)
```

`USDC_ASA_ID=10458941` (Algorand TestNet USDC), `FACILITATOR_URL=https://facilitator.goplausible.xyz`.

### TestNet funding sequence (human action required once)

1. Fund **OWNER, AGENT, SELLER, ATTACKER** with TestNet ALGO (e.g. https://lora.algokit.io/testnet/fund).
2. `pnpm usdc:opt-in` — opts OWNER, SELLER and ATTACKER into USDC (each pays its own 0.001 ALGO fee).
3. Send TestNet USDC from https://faucet.circle.com/ (Algorand Testnet) to an opted-in account. The faucet is rate-limited per address and may take a few minutes to deliver; if OWNER is rate-limited, fund SELLER and run `pnpm usdc:seed-owner` to move 0.5 USDC to OWNER.
4. `pnpm deploy:testnet` — deploys stub `PolicyApp`, compiles vault LogicSig with real `APP_ID`/`USDC_ASA_ID`, writes `APP_ID` + `VAULT_ADDRESS` to `.env`.
5. `pnpm vault:setup` — funds vault ALGO, opts vault into USDC via fee-pooled group, calls `set_vault`, transfers 0.1 USDC into the vault.
6. `pnpm tc01` — baseline x402 payment from OWNER wallet (`GET /weather`, $0.005 USDC); saves `artifacts/tc01-baseline.json`.
7. `pnpm tc02` — guarded three-transaction payment via the hosted facilitator; saves `artifacts/tc02-gate0.json`.

## LocalNet validation (no TestNet funds needed)

```bash
algokit localnet start
export LOCALNET_MASTER_MNEMONIC="<a LocalNet funded account mnemonic>"   # PowerShell: $env:LOCALNET_MASTER_MNEMONIC = "..."
pnpm localnet:spike
```

The spike deploys `PolicyApp` and `vault_lsig` to LocalNet, creates a test ASA, opts in and funds the vault with a fee-pooled group, settles a real 3-transaction group (fee payer + `authorize()` + vault transfer), checks the `x402Client` payload structure, and confirms that an attacker `authorize()` and a vault transfer without `authorize()` are rejected.

## Pinned versions

`@x402/core`, `@x402/avm`, `@x402/fetch`, `@x402/hono` `2.35.0`; `algosdk` `3.9.0`; `@algorandfoundation/algokit-utils` `10.0.0-alpha.46`; `hono` `4.13.28`; `@hono/node-server` `2.2.0`; `typescript` `5.9.3`; `tsx` `4.23.16`.

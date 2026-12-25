# AgentGuard

A spending firewall that lets AI agents pay for APIs, within limits enforced on-chain.

Track: Agentic Commerce (x402 & Agentic Payments). **Algorand TestNet only.** Never commit mnemonics or `.env`.

See [`docs/prd.md`](docs/prd.md) for the full PRD and build plan.

## Current status

**Phases 0–3 complete (Phase 3 LLM-loop checkbox pending an API key)**: Gate 0 passed on Algorand TestNet, the Phase 2 contracts pass all 15 LocalNet tests, `setup` / `reset` deploy and verify a fresh PolicyApp + vault, and Phase 3's guard library, paid API and scripted agent pass TC-18 to TC-22 against TestNet. The LLM loop is implemented but awaits `LLM_API_KEY` in `.env`. Phase 4 (dashboard, raw-key attack script, polish) is next.

- **T0.1 Project** — done.
- **T0.2 Accounts** — done: four TestNet accounts, funded with ALGO; OWNER/SELLER/ATTACKER opted into USDC (ASA 10458941).
- **T0.3 Baseline x402** — done (TC-01): HTTP 200 from `/weather`, settlement tx `S4GDR7IOF4RVRSU77OK6FDXDILGONPM4EV7354OHO62JHPPAAPHA`.
- **T1.1 Minimal guard** — done (Gate 0 stub): `PolicyApp` APP_ID `782016584`, vault `TKRDJXS2EW65DCEKMEIFP7OTYZASRYE7J2TIYRFMA4AGMHCK2NNSRNAYEE`. This stub deployment is replaced by Phase 2.
- **T1.2 Custom client scheme** — done (TC-02): guarded three-transaction payment verified and settled through hosted GoPlausible; settlement tx `XRKA3CDOLGJFKSUJ3Q55NGN777QVPF6WZZYOG7TGT2CPCAZCQ7RQ` (round 70556880, group fee payer + `authorize()` + vault USDC transfer).
- **T1.3 Decide** — Gate 0 passed; continue with this design.
- **T2.1 PolicyApp** — done: `create`, `set_vault` (once), `set_policy`, `add_recipient` / `remove_recipient` (BoxMap `allow:<address>`), `set_paused`, `authorize()` (agent only; pause, expiry, vault/asset/sender/amount, allow-list, UTC-day spend reset, per-tx and daily caps), `owner_withdraw()` (USDC) and `owner_withdraw_algo()` (ALGO); update/delete/clear rejected.
- **T2.2 Vault LogicSig** — done: fixed `APP_ID` / `USDC_ASA_ID`; only opt-in, `authorize()` USDC transfers, `owner_withdraw()` USDC transfers, and `owner_withdraw_algo()` ALGO payments; fee 0, no rekey/close-out/asset-sender.
- **T2.3 Deployment** — done: `scripts/setup.ts` and `scripts/reset.ts` (shared code in `scripts/lib/deploy.ts`). Current TestNet deployment: `APP_ID=782033776`, vault `7NCPGY5FSYKQAY5B4JMW7S6YU32OLT6NR2WE2UCY3T3GGKTZBSNFQWHFLY`, policy 0.02 USDC per payment / 0.05 USDC per day / expires 2027-01-01T14:00:22Z, vault funded with 0.3 USDC and 0.35 ALGO, `spent_today=0`. Artifacts: `artifacts/deployment.json`, `artifacts/reset.json`, `artifacts/txids.json`.
- **T3.1 Guard library** — done (TC-18): `packages/guard/src/guarded-fetch.ts` + `simulate.ts`. `createGuardedFetch(config)` / `guardedFetch(url)` reads the 402 requirements, picks exact / `algorand:SGO1GKSzyE7IEPItTxCByw9x8FmnrCDe` / USDC `10458941`, builds and signs the grouped payment (`authorize()` + vault transfer, `allow:<payTo>` box), simulates the group with `allowEmptySignatures: true` before sending anything, maps failures to readable policy reasons from PolicyApp state, only then retries with `PAYMENT-SIGNATURE`, and requires a successful settlement receipt before returning data. With a local x402 API, `/over-cap` ($0.03) and `/unlisted` (ATTACKER) were blocked during simulation with readable reasons, no txid, no data, spend unchanged (`artifacts/tc18-blocked.json`).
- **T3.2 Paid API** — done (TC-19, TC-20): `services/api/src/app.ts` serves `/weather` ($0.005), `/summary?topic=` ($0.01, canned summary) and `/poisoned` ($0.001, prompt-injection notice naming ATTACKER) behind `@x402/hono`, plus a free landing page (title/description/Open Graph/JSON-LD/canonical/llms link) and `/llms.txt`. Unpaid requests get 402 with price/asset/recipient; a real `/weather` payment settled (tx `SPOGLWB4KKZWK2PMJXZDDIR2NGP7CHCR2I7RQSCFGIDHLHV6I2KA`) and replaying the same `PAYMENT-SIGNATURE` got HTTP 402 "transaction already in ledger" with no data and no extra charge (`artifacts/tc19-unpaid.json`, `artifacts/tc20-replay.json`).
- **T3.3 Agent** — scripted mode done (TC-21, TC-22); LLM loop `[!]` awaits `LLM_API_KEY`: `services/agent/src/` provides `createAgentRuntime`, tools `paid_fetch` (uses `guardedFetch`) and `send_payment` (raw vault LogicSig USDC transfer without `authorize()`, rejected on-chain), an in-memory `EventLog` exposed by `GET /events` on the agent Hono service (CLI runs also write `artifacts/agent-events.json`), scripted no-LLM mode clearly labelled as a simulated compromised agent, and an OpenAI-compatible tool-call loop capped at `AGENT_MAX_STEPS` (default 8). Scripted run bought weather + summary (spend exactly 0.015 USDC), read `/poisoned`, then its injected `send_payment(ATTACKER, 0.01)` was rejected on-chain (`rejected by logic err=assert fail`) with attacker balance unchanged; 3 allowed + 1 blocked events logged (`artifacts/tc21-tc22-agent.json`).
- See the Build Log in `docs/prd.md` for full details and tx IDs.

## Layout

```
agentguard/
  contracts/            policy_app.py, vault_lsig.py (Algorand Python), tests/ (LocalNet)
  packages/guard/       env helpers, vault LogicSig loader, group builder, x402 scheme, guardedFetch + simulation reasons
  services/api/         Hono + @x402/hono paid API (/weather, /summary, /poisoned, /, /llms.txt)
  services/agent/       agent tools (paid_fetch, send_payment), event log, scripted mode, LLM loop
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

### Paid API and agent (Phase 3)

```bash
pnpm run tc19          # unpaid 402 requirements on all routes + landing metadata + llms.txt (no funds needed)
pnpm run tc18          # local /over-cap and /unlisted x402 API: real TestNet simulation blocks both
pnpm run tc20          # real guarded /weather payment + replay of the same PAYMENT-SIGNATURE
pnpm run tc21:22       # scripted agent: pays weather + summary + /poisoned, then attacker send_payment blocked on-chain

pnpm api:dev           # paid API on http://127.0.0.1:4021 (API_PORT overrides)
pnpm agent:dev         # agent service on http://127.0.0.1:4022 (AGENT_PORT overrides); GET /events, POST /run
pnpm agent:scripted    # CLI scripted run (API must be running); writes artifacts/agent-scripted-run.json + agent-events.json
pnpm agent:llm "task"  # CLI LLM loop; requires LLM_API_KEY (OpenAI-compatible; optional LLM_BASE_URL, LLM_MODEL)
```

Agent env: `API_BASE_URL` (default `http://127.0.0.1:4021`), `AGENT_PORT` (default `4022`), `AGENT_MAX_STEPS` (default `8`), `AGENT_TASK`, `LLM_API_KEY`, optional `LLM_BASE_URL` (default `https://api.openai.com/v1`) and `LLM_MODEL` (default `gpt-4o-mini`).

How the guard works: `guardedFetch` requests the URL, reads the 402 `PAYMENT-REQUIRED` requirements, selects exact scheme / Algorand TestNet / USDC ASA 10458941, builds the three-transaction group (facilitator fee payer, `PolicyApp.authorize()` from AGENT with the `allow:<payTo>` box reference, vault USDC transfer signed by the vault LogicSig) and **simulates it on algod with `allowEmptySignatures: true`**. If the simulation fails, PolicyApp state and the allow-box are read to produce a readable reason (paused, expired, per-payment cap, daily cap, unlisted recipient, wrong asset, vault balance) and no `PAYMENT-SIGNATURE` is sent. Only after a passing simulation is the signed payment sent; data is returned only when the settlement receipt reports success.

`send_payment` (agent tool) attempts a raw vault USDC transfer in its own group without `authorize()`, using the vault bytecode the agent already holds. The chain rejects it (vault LogicSig requires the authorize call). The deployed vault LogicSig enforces this; there is no code path that can bypass it. The LLM loop (`services/agent/src/llm.ts`) is a minimal OpenAI-compatible chat-completions caller with function calling and a hard step cap; **it has not been run against a real LLM because `LLM_API_KEY` is empty in `.env`**.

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

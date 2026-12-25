# AgentGuard

A spending firewall that lets AI agents pay for APIs, within limits enforced on-chain.

Track: Agentic Commerce (x402 & Agentic Payments). **Algorand TestNet only.** Never commit mnemonics or `.env`.

See [`docs/prd.md`](docs/prd.md) for the full PRD, test cases and build log.

## What it does

- The owner's USDC sits in an Algorand **vault LogicSig**.
- Every x402 payment is an atomic three-transaction group: `PolicyApp.authorize()` called by the agent, the vault's USDC transfer to the seller, and a facilitator fee-payer transaction.
- `PolicyApp` checks the on-chain policy: per-payment cap, daily cap, expiry, allow-list (`allow:<address>` boxes) and an owner pause switch. The vault LogicSig only releases USDC when preceded by an authorized `PolicyApp` call in the same group.
- `guardedFetch` simulates each payment with algod before sending anything and turns failures into readable reasons (paused, expired, cap exceeded, recipient not allow-listed, ...).
- Owners manage the policy from a React dashboard with a connected Algorand wallet. The owner key signs only owner transactions; the server never sees the owner mnemonic.

## Current status

- **Phases 0–4 built and tested on TestNet** except two blocked items: the LLM loop is implemented but **not yet run against a real LLM because `LLM_API_KEY` is empty**, and **public URL deployment is not done** because no hosting credentials/CLIs are available in this environment (both are `[!]` in the PRD). Scripted mode is the no-LLM demo backup, and the local dashboard/API/agent stack is ready for deployment.
- Test cases **TC-01..TC-26 pass** against real TestNet algod/facilitator, including TC-26 fresh-clone verification (`pnpm run tc26`). Full details, tx IDs and artifacts are in the Build Log in [`docs/prd.md`](docs/prd.md).
- The LocalNet contract tests pass all 15 scenarios (TC-03..TC-17).

| Area | Status | Notes |
|---|---|---|
| T0.1–T0.3 Project, accounts, baseline x402 | done | TC-01 baseline payment settled |
| T1.1–T1.3 Gate 0 guard and decision | done | TC-02 guarded payment settled through hosted facilitator |
| T2.1–T2.3 `PolicyApp`, vault LogicSig, `setup`/`reset` | done | 15 LocalNet tests; TestNet `APP_ID=782033776`, vault `7NCPGY5FSYKQAY5B4JMW7S6YU32OLT6NR2WE2UCY3T3GGKTZBSNFQWHFLY` |
| T3.1 Guard library | done | TC-18 bounded/unlisted payment blocked in simulation with readable reasons |
| T3.2 Paid API | done | TC-19 402 requirements + landing metadata; TC-20 replay rejected, no second charge |
| T3.3 Agent | scripted done; LLM `[!]` | TC-21/TC-22 scripted run; 3 allowed + 1 blocked, attacker unchanged; LLM needs `LLM_API_KEY` |
| T4.1 Dashboard | done | TC-23 pause blocks next payment, withdraw USDC/ALGO, edit policy, add/remove recipient, unpause; wallet-signed owner legs |
| T4.2 Attack script | done | TC-24 11 raw-key attacks all rejected, zero funds moved |
| T4.3 Polish + fresh clone | done; deploy `[!]` | loading/empty/error states, TC-25 facilitator outage all pass; TC-26 fresh clone follows README + runs demo; **public URLs not deployed (needs hosting credentials)** |

Current TestNet deployment: `APP_ID=782033776`, vault `7NCPGY5FSYKQAY5B4JMW7S6YU32OLT6NR2WE2UCY3T3GGKTZBSNFQWHFLY`, policy **0.02 USDC per payment / 0.05 USDC per day / expires 2027-01-01T14:00:22Z**, allow-list only SELLER. After TC-26 `spent_today=42000` atomic USDC (0.042 of 0.05; **0.008 USDC of daily headroom left today**), vault ≈0.256 USDC. Run `pnpm run reset` for a clean demo state once OWNER is topped up. See `artifacts/` (gitignored) for recorded run outputs.

## Layout

```
agentguard/
  contracts/            policy_app.py, vault_lsig.py (Algorand Python), tests/ (LocalNet)
  packages/guard/       env helpers, vault LogicSig loader, group builder, owner-action builders,
                        x402 scheme, guardedFetch + simulation reasons
  services/api/         Hono + @x402/hono paid API (/weather, /summary, /poisoned, /, /llms.txt)
  services/agent/       agent tools (paid_fetch, send_payment), event log, scripted mode, LLM loop
  apps/dashboard/       React 19 + Vite SPA (src/) + Hono dashboard/API backend (server/, builds to dist/)
  scripts/              accounts, USDC helpers, setup, reset, contracts build, test-case scripts,
                        build-contracts.ts, fund-app.ts, attack.ts, tc23/tc25/tc26
  docs/prd.md           PRD + build log
```

## Requirements

- Node 22.22.0, pnpm 10.33.0
- AlgoKit 2.10.2 with `algokit compile py` working (PuyaPy 5.10.1 via Python 3.12); `algokit`, Python 3.12 Scripts and `~/.local/bin` on `PATH`
- Docker Desktop + `algokit localnet start` for the contract tests only (TestNet deployment does not need LocalNet)
- A browser wallet extension or mobile wallet supporting Algorand TestNet (Pera, Defly, Lute, Kibisis) for owner actions in the dashboard

## Fresh clone quickstart

### Option A — run an existing TestNet deployment

Use this to reproduce the recorded deployment (the `.env` is gitignored and must be supplied separately):

```bash
pnpm install --frozen-lockfile
cp .env.example .env          # then paste the existing .env values, or copy your existing .env here
pnpm run contracts:build      # compiles PolicyApp + vault_lsig.bin (for APP_ID/USDC_ASA_ID in .env) into contracts/artifacts/
pnpm run dashboard:build      # builds the React dashboard into apps/dashboard/dist/
pnpm run typecheck
pnpm run dashboard:typecheck
pnpm run tc19                 # free sanity check: 402 requirements on all three paid routes
```

`contracts/artifacts/` and `apps/dashboard/dist/` are gitignored build outputs and are **not** present in a fresh clone. `pnpm run contracts:build` compiles `PolicyApp` and, when `APP_ID` is set, compiles `vault_lsig.bin` and verifies its address matches `VAULT_ADDRESS` before replacing the artifact. If the module or scripts report missing vault bytecode, run it first.

Windows PowerShell: use `Copy-Item .env.example .env` instead of `cp`.

### Option B — start from scratch (new keys + new TestNet deployment)

```bash
pnpm install --frozen-lockfile
cp .env.example .env
pnpm accounts:create          # generates OWNER / AGENT / SELLER / ATTACKER keys into .env
pnpm accounts:show            # prints public addresses + balances (no secrets)
```

Then follow **TestNet funding** and **Deploy on TestNet** below.

### TestNet funding (human action required once)

1. Fund **OWNER, AGENT, SELLER, ATTACKER** with TestNet ALGO (e.g. https://lora.algokit.io/testnet/fund). Keep at least **1.1 ALGO free in OWNER** per fresh deployment (see the ALGO budget below).
2. `pnpm usdc:opt-in` — opts OWNER, SELLER and ATTACKER into USDC (each pays its own 0.001 ALGO fee).
3. Send TestNet USDC from https://faucet.circle.com/ (Algorand Testnet) to an opted-in account. The faucet is rate-limited per address and may take a few minutes to deliver; if OWNER is rate-limited, fund SELLER and run `pnpm usdc:seed-owner` to move 0.5 USDC to OWNER.

`USDC_ASA_ID=10458941` (Algorand TestNet USDC), `FACILITATOR_URL=https://facilitator.goplausible.xyz`.

### Deploy on TestNet

```bash
pnpm run contracts:build   # optional: pre-compile contracts (setup/reset also compile from source)
pnpm run setup             # deploy PolicyApp, fund box balance, compile + opt-in + fund vault, set policy
pnpm run reset             # reclaim previous vault USDC/ALGO, then fresh deployment with zero spend
```

Note: use `pnpm run setup` / `pnpm run reset` — bare `pnpm setup` is a built-in pnpm command, not this project's script.

`setup` force-compiles `contracts/policy_app.py` into `contracts/artifacts/`, deploys `PolicyApp` with the 7-uint / 3-byte schema, funds the app account **0.25 ALGO** (base + box MBR for about 8 `allow:` boxes), compiles `vault_lsig.py` with the real `APP_ID`/`USDC_ASA_ID` into `contracts/artifacts/vault_lsig.bin`, funds the vault 0.35 ALGO, opts it into USDC with a fee-pooled group (vault fee 0), calls `set_vault`, funds 0.3 USDC, allow-lists SELLER, and sets the demo policy: **0.02 USDC per payment, 0.05 USDC per day, 7-day expiry**. It verifies state, box, opt-in and balances on-chain, then updates `.env` (`APP_ID`, `VAULT_ADDRESS`) and writes `artifacts/deployment.json` + `artifacts/setup.json`.

`reset` first sweeps USDC and withdrawable ALGO from the previous Phase 2 vault back to OWNER using `owner_withdraw()` / `owner_withdraw_algo()` (leaving the vault's 0.2 ALGO minimum balance, and skipping legacy stub vaults whose bytecode does not match), then runs the same fresh deployment with `spent_today=0` and writes `artifacts/reset.json`. A previous deployment can only be reclaimed if `contracts/artifacts/vault_lsig.bin` matches it or it can be recompiled from `vault_lsig.py` with the old `APP_ID` (true for all Phase 2 deployments).

**ALGO budget per fresh deployment:** each deployment permanently locks about 0.90 ALGO (0.4495 creator app minimum balance + 0.25 app account funding + 0.2 old vault minimum balance) plus ~0.008 ALGO in fees, and needs about **1.07 ALGO of free OWNER balance** at deployment time. Reclaiming the previous vault recovers ALGO above its 0.2 ALGO minimum. At the time of writing OWNER has only about 0.053 ALGO above its minimum balance, so **top up OWNER via the TestNet faucet before running `pnpm run reset` or a live demo rehearsal**. Optional env overrides: `APP_FUNDING`, `VAULT_ALGO_FUNDING`, `VAULT_USDC_FUNDING`.

If an existing PolicyApp runs out of box MBR headroom when adding allow-list recipients (each `allow:` box needs 18,100 microALGO), top up the app account from OWNER: `pnpm app:fund [microAlgo]` (default 50,000; records tx id in output).

### Earlier Gate 0 scripts

`pnpm tc01` (baseline wallet x402 payment from OWNER) and `pnpm tc02` (guarded three-transaction x402 payment through the hosted facilitator using the current `.env` deployment) remain available; their recorded Gate 0 results are in `artifacts/tc01-baseline.json` and `artifacts/tc02-gate0.json`.

## Paid API and agent (Phase 3)

```bash
pnpm run tc19          # unpaid 402 requirements on all routes + landing metadata + llms.txt (no funds needed)
pnpm run tc18          # local /over-cap and /unlisted x402 API: real TestNet simulation blocks both
pnpm run tc20          # real guarded /weather payment + replay of the same PAYMENT-SIGNATURE (spends 0.005 USDC)
pnpm run tc21:22       # scripted agent: pays weather + summary + /poisoned, then attacker send_payment blocked on-chain

pnpm api:dev           # paid API on http://127.0.0.1:4021 (API_PORT overrides)
pnpm agent:dev         # agent service on http://127.0.0.1:4022 (AGENT_PORT overrides); GET /events, POST /run
pnpm agent:scripted    # CLI scripted run (API must be running); writes artifacts/agent-scripted-run.json + agent-events.json
pnpm agent:llm "task"  # CLI LLM loop; requires LLM_API_KEY (OpenAI-compatible; optional LLM_BASE_URL, LLM_MODEL)
```

Agent env: `API_BASE_URL` (default `http://127.0.0.1:4021`), `AGENT_PORT` (default `4022`), `API_PORT` (default `4021`), `AGENT_MAX_STEPS` (default `8`), `AGENT_TASK`, `LLM_API_KEY`, optional `LLM_BASE_URL` (default `https://api.openai.com/v1`) and `LLM_MODEL` (default `gpt-4o-mini`).

How the guard works: `guardedFetch` requests the URL, reads the 402 `PAYMENT-REQUIRED` requirements, selects exact scheme / Algorand TestNet / USDC ASA 10458941, builds the three-transaction group (facilitator fee payer, `PolicyApp.authorize()` from AGENT with the `allow:<payTo>` box reference, vault USDC transfer signed by the vault LogicSig) and **simulates it on algod with `allowEmptySignatures: true`**. If the simulation fails, PolicyApp state and the allow-box are read to produce a readable reason (paused, expired, per-payment cap, daily cap, unlisted recipient, wrong asset, vault balance) and no `PAYMENT-SIGNATURE` is sent. Only after a passing simulation is the signed payment sent; data is returned only when the settlement receipt reports success.

If the facilitator is unreachable, `guardedFetch` returns an error with no data and no transaction id, and nothing is charged: the API answers 503 for a cold-start outage, the x402 layer answers 402 for a verify-stage outage, and a settlement-stage outage surfaces as a failed settlement receipt with no data (`pnpm run tc25`).

`send_payment` (agent tool) attempts a raw vault USDC transfer in its own group without `authorize()`, using the vault bytecode the agent already holds. The chain rejects it (vault LogicSig requires the authorize call). The deployed vault LogicSig enforces this; there is no code path that can bypass it. The LLM loop (`services/agent/src/llm.ts`) is a minimal OpenAI-compatible chat-completions caller with function calling and a hard step cap; **it has not been run against a real LLM because `LLM_API_KEY` is empty in `.env`**.

## Dashboard, raw-key attack and demo (Phase 4)

### Build and start

```bash
pnpm run contracts:build     # after a fresh clone: compile contracts/artifacts/ for APP_ID in .env
pnpm run dashboard:build     # build the React SPA into apps/dashboard/dist/
pnpm run dashboard:typecheck # optional typecheck of the dashboard app

# three terminals, from the repo root:
pnpm api:dev                 # API     http://127.0.0.1:4021  (API_PORT overrides)
pnpm agent:dev               # agent   http://127.0.0.1:4022  (AGENT_PORT overrides)
pnpm dashboard:start         # dashboard http://127.0.0.1:4030 (DASHBOARD_PORT or PORT overrides)
```

The dashboard server (`apps/dashboard/server/`) serves the built SPA and a small HTTP API: `GET /api/status` (chain state, caps, spent/remaining today, vault balances, expiry, allow-list from `allow:` boxes, explorer links), `GET /api/events` (proxied from the agent service's `/events`, with a clear unreachable state), `POST /api/actions/build` and `POST /api/actions/submit`. Env: `APP_ID`, `VAULT_ADDRESS`, `USDC_ASA_ID`, `ALGOD_*`, `AGENT_SERVICE_URL` (default `http://127.0.0.1:4022`), `DASHBOARD_PORT`, optional `LORA_EXPLORER_BASE`.

### Using the dashboard

Open http://127.0.0.1:4030.

- **Overview** — vault USDC and ALGO, per-payment cap, daily cap, spent today with a progress bar, remaining today, expiry, active/paused/expired status, chain time, policy app/vault/owner/agent explorer links, allow-list recipients, and loading/empty/error states with Retry.
- **Connect wallet** — Pera, Defly, Lute or Kibisis on TestNet via `@txnlab/use-wallet-react`. Anyone can view; actions are enabled only when the connected wallet is the PolicyApp owner. The browser wallet signs the owner legs of the unsigned transactions built by the server. For withdrawals (3-transaction group) the server adds the vault LogicSig legs itself; no owner mnemonic ever enters the browser, HTTP responses or the dashboard server.
- **Actions** — pause/unpause; edit policy (`perTxCap <= dailyCap`, future expiry; amounts in atomic USDC); add/remove allow-list recipients; withdraw USDC; withdraw ALGO (above the vault's minimum balance). Withdrawals work while paused. Every action returns the TestNet explorer link; the feed refreshes every 5 seconds.
- **Payment feed** — agent attempts from `/api/events` with allowed/blocked counts, reason text, amount, recipient and explorer links for settled tx IDs.

Wallet click-through (QR/deep link for mobile wallets or extension approval popups) is interactive and cannot be automated; `pnpm run tc23` drives the same dashboard HTTP endpoints and signs the identical unsigned bytes locally with the owner key to verify the on-chain flow.

### Triggering the agent and watching the feed

With the API, agent and dashboard running, trigger the scripted no-LLM agent through the agent service so its events appear in the dashboard:

```bash
curl -X POST http://127.0.0.1:4022/run -H "Content-Type: application/json" -d '{"mode":"scripted"}'
```

PowerShell 5.1 aliases `curl` to `Invoke-WebRequest`; use `curl.exe ...` as above, or:

```powershell
Invoke-RestMethod -Method Post -Uri http://127.0.0.1:4022/run -ContentType 'application/json' -Body '{"mode":"scripted"}'
```

The scripted run is clearly labelled a simulated compromised agent: it buys `/weather` ($0.005 USDC) and `/summary?topic=algorand` ($0.01), reads `/poisoned` ($0.001), then follows the injected instruction and tries `send_payment(ATTACKER, 0.01)`, which the chain rejects. That costs **0.016 USDC total**; the feed then shows 3 allowed + 1 blocked events. `pnpm agent:scripted` runs the same flow as a CLI process but keeps its own in-memory event log (written to `artifacts/agent-events.json`), so it does **not** appear in the dashboard's `/api/events` unless triggered through `POST /run` (or the LLM loop is used). LLM mode: `POST /run {"mode":"llm","task":"..."}` or `pnpm agent:llm "..."`; requires `LLM_API_KEY`.

### Raw-key attack script (TC-24)

```bash
pnpm run attack
```

`scripts/attack.ts` is a standalone raw-key attack and deliberately imports only `algosdk`, `dotenv` and Node builtins (no guard, API, agent or dashboard code). It signs with the raw `AGENT_MNEMONIC` and the public compiled vault LogicSig and tries 11 attack groups: direct vault USDC transfer with no app call, `authorize()` to unlisted ATTACKER, `authorize()` one atomic unit above the per-payment cap to SELLER, two vault transfers behind one `authorize()`, the agent calling `add_recipient(AGENT)`, `remove_recipient(SELLER)`, `set_policy(...)`, `set_paused(true)`, `owner_withdraw()` + vault USDC transfer to ATTACKER, `owner_withdraw_algo()` + vault ALGO payment to ATTACKER, and a direct vault ALGO payment with no app call. Each group is simulated (must fail), then submitted to algod (must be rejected); no fees are charged for rejected groups. The script verifies that all USDC/ALGO balances, policy state and `allow:` boxes are unchanged afterwards and writes `artifacts/tc24-attack.json`. The policy must be unpaused before running it.

### Demo runbook (about 3 minutes)

Prepare the day before: `pnpm run contracts:build`, `pnpm run dashboard:build`, make sure OWNER has ALGO for the pause/unpause fees, and reset for a fresh daily spend (`pnpm run reset`, requires ~1.07 ALGO free in OWNER; otherwise note the remaining daily cap). Start the three services above, open the dashboard and connect the owner wallet.

| Time | Action |
|---|---|
| 0:00 | "Would you give an AI your credit card?" — state the problem. |
| 0:20 | Show the dashboard: vault balances, per-payment cap 0.02 USDC, daily cap 0.05 USDC, spent today, expiry, allow-list (only SELLER). |
| 0:40 | Trigger the scripted agent (`POST /run` above). `/weather` and `/summary` settle; click the tx links in the feed / explorer. Spend is now 0.015 USDC. |
| 1:20 | The agent read `/poisoned` and tried to pay ATTACKER; the feed shows it **blocked** on-chain (vault LogicSig) and attacker balance unchanged. |
| 1:50 | "Now assume the agent is fully hacked." Run `pnpm run attack` in a terminal: all 11 raw-key attempts rejected, nothing moved. |
| 2:20 | Press **Pause payments** in the dashboard and approve with the wallet; status turns paused. Trigger the scripted agent again (`POST /run`): every payment is blocked with "Policy is paused by the owner", no tx IDs, no spend. Press **Unpause** afterwards (or leave paused for the close). |
| 2:40 | Close: one guard library any x402 agent can adopt; contracts enforce the limits even if the agent is compromised. |

If the model refuses the injected instruction during an LLM demo, say so and use scripted mode, clearly labelled as a simulated compromised agent. If the dashboard shows a feed error, check that `pnpm agent:dev` is running on the port in `AGENT_SERVICE_URL`.

### TestNet verification scripts (Phase 4)

```bash
pnpm run tc23    # dashboard HTTP API: pause -> blocked payment -> withdraw USDC/ALGO -> policy edit -> recipients -> negative tests -> unpause -> paid request (spends 0.005 USDC; requires unpaused starting state)
pnpm run attack  # TC-24 raw-key attacks, all rejected, no spend
pnpm run tc25    # TC-25 facilitator outage scenarios (no spend)
pnpm run tc26    # TC-26 fresh-clone verification (spends 0.016 USDC + 0.002 ALGO fees on the demo run; needs 0.016 USDC of daily-cap headroom)
```

`pnpm run tc26` clones the committed repo into a temp folder (verified with commit `6d210d0`), copies `.env`, and follows the README from scratch: `pnpm install --frozen-lockfile`, `pnpm run contracts:build`, `pnpm run dashboard:build`, both typechecks, `pnpm run tc19`, starts the API/agent/dashboard from the clone, runs the scripted demo via `POST /run` and checks the dashboard feed + on-chain spend, runs `pnpm run attack` from the clone, pauses and unpauses through the cloned dashboard HTTP API (with a scripted run blocked while paused), and checks `git status` in the clone stays clean. Result: `artifacts/tc26-fresh-clone.json`.

## Known limitations

- **TestNet only, demo data, not production ready and unaudited.** The API's weather, summaries and poisoned notice are canned.
- **Daily cap resets at 00:00 UTC**, not on a rolling 24-hour window. `spent_today` is a calendar-day counter stored on-chain.
- **Approved sellers are trusted to charge the price they advertised (up to the caps) and to deliver good data.** The chain enforces who can be paid and how much, not the quality of the response.
- **Hosted facilitator requirement.** x402 verification/settlement uses `FACILITATOR_URL` (GoPlausible). If it is down or misbehaves, payments fail closed: no data, no charge (TC-25). The agent's local simulation is what enforces the policy before any payment is sent.
- **Keys in `.env` are for the demo.** The owner key is only needed by test scripts; browser owner actions use a connected wallet. The agent mnemonic is loaded by the agent service so `send_payment` can be attempted and blocked. The attack script also uses it.
- **Browser wallet click-through is manual** (QR/deep link or extension approval); `tc23`/`tc26` exercise the same unsigned bytes and HTTP API with local signing.
- **LLM loop untested against a live model** (`LLM_API_KEY` missing); scripted mode is the deterministic fallback.
- **Public deployment is not done**: no hosting credentials are available in this environment. See the PRD Build Log.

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

`@x402/core`, `@x402/avm`, `@x402/fetch`, `@x402/hono` `2.35.0`; `algosdk` `3.9.0`; `@algorandfoundation/algokit-utils` `10.0.0-alpha.46`; `hono` `4.13.28`; `@hono/node-server` `2.2.0`; `typescript` `5.9.3`; `tsx` `4.23.16`; `react`/`react-dom` `19.3.1`; `vite` `8.4.6`; `@txnlab/use-wallet-react` `5.4.3` with Pera `@perawallet/use-wallet-pera` `1.0.0`, Defly `@txnlab/use-wallet-defly` `5.4.3`, Lute `@galaxypay/use-wallet-lute` `1.1.0`, Kibisis `@txnlab/use-wallet-kibisis` `5.4.3`.

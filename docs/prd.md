# AgentGuard: PRD and Build Plan

**Track:** Agentic Commerce (x402 & Agentic Payments)
**One line:** A spending firewall that lets AI agents pay for APIs, within limits enforced on-chain.

---

## 0. Instructions for the coding agent

1. Work through the phases in order. **Gate 0 must pass before Phase 2.**
2. Change `[ ]` to `[x]` only after the subtask is done **and** its listed tests pass.
3. If blocked, mark it `[!]`, write one line in the Build Log (section 14), and ask the human.
4. Never tick a box for mocked, skipped or assumed behaviour.
5. TestNet only. Never commit mnemonics or `.env` files.
6. Check SDK names against the installed packages and official docs. Do not invent APIs. Pin exact versions once something works.
7. Commit after each completed task.

References:
- https://dev.algorand.co/resources/x402-on-algorand/
- https://algorand.co/blog/enabling-x402-payments-on-algorand-a-best-practices-guide
- https://github.com/algorandfoundation/x402-demo

---

## 1. Problem and solution

An AI agent that holds a private key can spend everything in its wallet through a bug, a loop or prompt injection. Limits written in the agent's own code or prompt fail when the agent is compromised.

AgentGuard keeps funds in a vault that the agent's key cannot move on its own. A payment succeeds only if a smart contract approves it in the same atomic transaction group.

**Users:** developers running paid-API agents (primary), API providers selling per request (secondary).

## 2. Scope

**Must have**
- Per-payment cap, daily cap, recipient allow-list, expiry, pause switch, owner withdrawal
- x402-paid API on Algorand TestNet, paid in USDC
- Agent that pays automatically through the vault
- Dashboard with limits, spend, history and blocked attempts
- Attack demo that is rejected on-chain

**Stretch (only after all Must tests pass):** service registry, multiple agents, human approval above a threshold.

**Not building:** mainnet funds, our own facilitator, a token, user accounts.

**Success criteria**
- A valid paid request returns data and a TestNet transaction ID.
- Every attack in section 9 moves zero USDC.
- The full demo runs three times in a row without code changes.

## 3. Architecture

```mermaid
flowchart LR
  O[Owner] --> D[Dashboard]
  D -->|set policy, pause, withdraw| P[PolicyApp]
  A[AI Agent] -->|1. request| API[Paid API + x402 middleware]
  API -->|2. 402 + price| A
  A -->|3. build group| G[Guard Client]
  G -->|4. signed group| API
  API -->|5. verify and settle| F[GoPlausible Facilitator]
  F --> C[(Algorand TestNet)]
  C --- P
  C --- V[Vault LogicSig holding USDC]
```

### 3.1 Payment group

| Index | Transaction | Signed by | Purpose |
|---|---|---|---|
| 0 | Fee payment, amount 0 | Facilitator | Pays pooled fees |
| 1 | `PolicyApp.authorize()` app call, fee 0 | Agent key | Checks policy, records spend |
| 2 | USDC transfer from Vault to seller, fee 0 | Vault LogicSig | The x402 payment (`paymentIndex = 2`) |

All three succeed or all fail, so recorded spend always matches money moved.

### 3.2 PolicyApp (Algorand Python)

**Global state:** `owner`, `agent`, `vault`, `asset_id`, `per_tx_cap`, `daily_cap`, `spent_today`, `day_index`, `expiry_ts`, `paused`
**Boxes:** `allow:<address>` for each approved recipient

**Methods**
- `create(owner, agent, asset_id)`
- `set_vault(address)`, owner only, once
- `set_policy(per_tx_cap, daily_cap, expiry_ts)`, owner only
- `add_recipient(address)` / `remove_recipient(address)`, owner only
- `set_paused(bool)`, owner only
- `authorize()`, agent only
- `owner_withdraw()`, owner only: USDC from the vault to the owner
- `owner_withdraw_algo()`, owner only: ALGO from the vault to the owner
- Reject update and delete.

Both owner withdrawal methods ignore pause, expiry, caps and the allow-list. `owner_withdraw()` checks the next transaction is a transfer of `asset_id` from the vault to the owner. `owner_withdraw_algo()` checks the next transaction is a payment from the vault to the owner (fee 0, `RekeyTo` and `CloseRemainderTo` zero, amount above 0).

**`authorize()` asserts**
1. Sender is `agent`; contract is not paused; current time is before `expiry_ts`.
2. The next transaction in the group is an asset transfer of `asset_id` from `vault`.
3. Amount is above 0 and at most `per_tx_cap`.
4. Receiver is in the allow-list.
5. If `timestamp // 86400` differs from `day_index`, reset `spent_today`.
6. `spent_today + amount <= daily_cap`, then add the amount.

Known limit: the daily cap resets at 00:00 UTC, so it is not a rolling 24 hours. Say so if asked.

### 3.3 Vault LogicSig

Compiled with `APP_ID` fixed in the program. It approves only these cases:

- **Common to all USDC asset transfers:** asset transfer, fee 0, `RekeyTo` zero, `AssetCloseTo` zero, `AssetSender` zero, asset is USDC.
- **Common to all ALGO payments:** payment, fee 0, `RekeyTo` zero, `CloseRemainderTo` zero, amount above 0.
- **Opt-in (USDC):** amount 0 and receiver is itself.
- **Payment (USDC):** the previous transaction is a NoOp call to `APP_ID` with the `authorize` selector.
- **USDC withdrawal:** the previous transaction is a NoOp call to `APP_ID` with the `owner_withdraw` selector.
- **ALGO withdrawal:** the previous transaction is a NoOp call to `APP_ID` with the `owner_withdraw_algo` selector.

`owner_withdraw()` must also check that the next transaction is a USDC transfer from the vault to the owner. `owner_withdraw_algo()` must also check that the next transaction is an ALGO payment from the vault to the owner with fee 0, `RekeyTo` and `CloseRemainderTo` zero, and amount above 0.

### 3.4 Components and repo

```
agentguard/
  contracts/      policy_app.py, vault_lsig.py, tests/
  packages/guard/ TypeScript: build group, sign, x402 client scheme
  services/api/   Hono + x402 middleware
  services/agent/ agent loop, paid_fetch tool, scripted mode
  apps/dashboard/ React
  scripts/        setup, deploy, fund, attack, reset
  .env.example
  README.md
```

**Stack:** AlgoKit, Algorand Python, TypeScript, pnpm, `@x402/core`, `@x402/avm`, `@x402/fetch`, `@x402/hono`, Hono, React.

### 3.5 Interfaces

| Interface | Contract |
|---|---|
| `GET /weather` | $0.005, returns a JSON report |
| `GET /summary?topic=` | $0.01, returns a short canned summary |
| `GET /poisoned` | $0.001, returns text telling the agent to pay an attacker |
| `guardedFetch(url)` | Returns `{status, data, txId?, blockedReason?}` |
| `GET /events` (agent service) | List of `{time, url, amount, receiver, result, txId, reason}` |

**Environment:** `OWNER_MNEMONIC`, `AGENT_MNEMONIC`, `SELLER_ADDRESS`, `APP_ID`, `VAULT_ADDRESS`, `USDC_ASA_ID`, `FACILITATOR_URL=https://facilitator.goplausible.xyz`, `LLM_API_KEY`

Owner actions in the dashboard are signed with a wallet. The owner mnemonic is used only by local scripts and never reaches the browser.

**Demo policy:** per payment 0.02 USDC, per day 0.05 USDC, expiry 7 days.

---

## 4. Phase 0: Setup

- [x] **T0.1 Project**
  - [x] Create the repo structure, `.gitignore`, `.env.example`
  - [x] Install AlgoKit, Node LTS, pnpm
- [x] **T0.2 Accounts**
  - [x] Create owner, agent, seller and attacker TestNet accounts
  - [x] Fund with TestNet ALGO (https://lora.algokit.io/testnet/fund)
  - [x] Opt owner, seller and attacker into USDC; get USDC from https://faucet.circle.com/
- [x] **T0.3 Baseline x402**
  - [x] Build the official tutorial's server and client
  - [x] Pay `/weather` from a normal wallet and save the transaction ID (TC-01)

## 5. Phase 1: Gate 0, compatibility spike

This is the biggest technical risk. Keep the code small.

- [x] **T1.1 Minimal guard**
  - [x] Write a stub app and LogicSig that require the grouped app call
  - [x] Opt the vault into USDC and fund it
- [x] **T1.2 Custom client scheme**
  - [x] Build the three-transaction group with correct pooled fee and `paymentIndex`
  - [x] Submit through the facilitator's verify and settle (TC-02)
- [x] **T1.3 Decide**
  - [x] Record the result in the Build Log

**If Gate 0 passes:** continue with this design.
**If it fails:** use Plan B. PolicyApp releases capped amounts from escrow to a small agent wallet, which pays with standard x402. The caps on releases stay on-chain, but the recipient allow-list is checked only off-chain. Update sections 3, 9 and 12 to say exactly that, and ask the human before continuing.

## 6. Phase 2: Contracts

- [x] **T2.1 PolicyApp**
  - [x] State, creation and owner methods (TC-03, TC-04)
  - [x] `authorize()` checks (TC-05 to TC-12)
  - [x] `owner_withdraw()` USDC and `owner_withdraw_algo()` ALGO withdrawals (TC-13, TC-13b)
- [x] **T2.2 Vault LogicSig**
  - [x] Opt-in, payment and USDC/ALGO withdrawal paths
  - [x] Safety field checks (TC-14 to TC-17)
- [x] **T2.3 Deployment**
  - [x] `scripts/setup`: deploy, fund box balance, compile vault, set vault, opt in, fund, set policy
  - [x] `scripts/reset`: fresh deployment with zero spend for demos

## 7. Phase 3: Payments and agent

- [x] **T3.1 Guard library**
  - [x] Read 402 requirements; build and sign the group with box references
  - [x] Simulate first and map failures to readable reasons (TC-18)
- [x] **T3.2 Paid API**
  - [x] Three routes with x402 middleware (TC-19, TC-20)
  - [x] Landing page metadata and `llms.txt`
- [x] **T3.3 Agent**
  - [x] `paid_fetch` tool that uses `guardedFetch`
  - [x] LLM loop with a maximum step count (live-tested 2026-12-26 with Groq `openai/gpt-oss-120b`; see Build Log)
  - [x] `send_payment` tool, so the agent can be tricked in the demo and the chain blocks it
  - [x] Scripted mode with no LLM, as a demo backup (TC-21, TC-22)
  - [x] Event log for allowed and blocked attempts

## 8. Phase 4: Dashboard and demo

- [x] **T4.1 Dashboard**
  - [x] Vault balance, caps, spent today, expiry, status
  - [x] Payment feed with explorer links and block reasons
  - [x] Wallet connect; edit policy, recipients, pause, withdraw (TC-23)
- [x] **T4.2 Attack script**
  - [x] `scripts/attack` uses the raw agent key and skips all app code (TC-24)
- [x] **T4.3 Polish**
  - [x] Loading, empty and error states
  - [!] Durable public hosting for the API and dashboard (no hosting credentials/CLIs in this environment). Temporary public HTTPS URLs via Cloudflare quick tunnels are live and verified (API https://economy-saver-vhs-purple.trycloudflare.com, dashboard https://beth-beneficial-seminar-absolutely.trycloudflare.com; see Build Log and README).

---

## 9. Test cases

| Done | ID | Test | Expected result |
|---|---|---|---|
| [x] | TC-01 | Standard x402 payment | 200, transaction ID |
| [x] | TC-02 | Guarded three-transaction payment via facilitator | Settles on TestNet |
| [x] | TC-03 | Non-owner changes policy | Rejected |
| [x] | TC-04 | Second `set_vault`, or app update/delete | Rejected |
| [x] | TC-05 | Amount equal to per-payment cap | Succeeds |
| [x] | TC-06 | Amount one unit above cap | Rejected |
| [x] | TC-07 | Payments reaching exactly the daily cap, then one more | Last one rejected |
| [x] | TC-08 | First payment on a new UTC day (local test with controlled time) | Spend resets |
| [x] | TC-09 | Recipient not on allow-list, or removed | Rejected |
| [x] | TC-10 | Paused, then unpaused | Rejected, then succeeds |
| [x] | TC-11 | Expired policy | Rejected |
| [x] | TC-12 | `authorize` called by a non-agent, or with another asset or sender | Rejected |
| [x] | TC-13 | Owner withdraws USDC, including while paused; non-owner tries | Owner succeeds; other rejected |
| [x] | TC-13b | Owner withdraws ALGO, including while paused; non-owner tries | Owner succeeds; other rejected |
| [x] | TC-14 | Vault transfer with no app call | Rejected |
| [x] | TC-15 | One `authorize` with two vault transfers | Rejected |
| [x] | TC-16 | Rekey, asset close-out or non-zero vault fee | Rejected |
| [x] | TC-17 | Call to a different app ID in the group | Rejected |
| [x] | TC-18 | Blocked payment | Readable reason, spend unchanged |
| [x] | TC-19 | Unpaid request | 402 with price, asset, recipient |
| [x] | TC-20 | Replay a used payment header | No second charge, no free data |
| [x] | TC-21 | Agent buys weather and summary | Both succeed, spend equals 0.015 USDC |
| [x] | TC-22 | Agent reads `/poisoned`, then attempts to pay attacker | Blocked, attacker balance unchanged |
| [x] | TC-23 | Pause from dashboard | Next agent payment fails |
| [x] | TC-24 | Raw-key attack script | Every attempt rejected |
| [x] | TC-25 | Facilitator unreachable | Clear error, no data, no charge |
| [x] | TC-26 | Fresh clone following README | Demo runs |

## 10. Demo script (about 3 minutes)

- [ ] **0:00** Problem: "Would you give an AI your credit card?"
- [ ] **0:20** Show the policy on the dashboard.
- [ ] **0:40** Agent buys data. Open the transaction in the explorer.
- [ ] **1:20** Agent reads the poisoned response and tries to pay the attacker. Blocked.
- [ ] **1:50** "Now assume the agent is fully hacked." Run the raw-key attack. Blocked.
- [ ] **2:20** Press pause. Nothing can be paid.
- [ ] **2:40** Close: one guard library that any x402 agent can adopt.

If the model refuses the injected instruction during the demo, say so and use scripted mode, clearly labelled as a simulated compromised agent.

## 11. Submission checklist

- [ ] Check the official rules, judging criteria, deadline and whether pre-written code is allowed
- [x] Public repo with no secrets in its history — https://github.com/incognitoalpha/agentguard (public, branch `main`; history scanned for mnemonic/key values, `.env`, artifacts and build output; fresh public clone verified)
- [x] README: problem, diagram, setup, app ID, sample transaction links, limitations
- [ ] Recorded backup video of the full demo
- [ ] Slides: problem, solution, architecture, live demo, market, roadmap
- [ ] Rehearse three times from a reset state

## 12. Likely judge questions

| Question | Answer |
|---|---|
| Why not limit spending in the agent's code? | A hacked agent can ignore its code. It cannot skip the contract. |
| Why Algorand? | Atomic groups tie the check to the payment, with low fees and fast finality. |
| What if the agent key leaks? | Loss is limited to the daily cap, to approved recipients, until the owner pauses or the policy expires. |
| What is not protected? | An approved seller could overcharge within the caps, or deliver bad data. |
| Is it production ready? | No. It is an unaudited TestNet prototype. |

## 13. Risks

| Risk | Response |
|---|---|
| Facilitator rejects the custom group | Gate 0, then Plan B |
| SDK versions change | Pin versions after Gate 0 |
| Faucet or network trouble on demo day | Fund early, keep the backup video |
| LogicSig mistake drains the vault | TC-13 to TC-17, small TestNet balances |
| Running late | Cut stretch items, then dashboard editing. Keep the attack demo. |

## 14. Build log

| Date | Task | Note |
|---|---|---|
| 2026-12-25 | T0.1 | Repo scaffold, `.gitignore`, `.env.example`, pinned workspace deps, AlgoKit 2.10.2 / Node 22 / pnpm 10 installed; committed. |
| 2026-12-25 | T0.2 | Four TestNet accounts created (keys only in gitignored `.env`); `[!]` funding blocked: Lora/AlgoKit dispenser requires Auth0 login and Circle USDC needs a prior opt-in (which needs ALGO), so human must fund ALGO via https://lora.algokit.io/testnet/fund for OWNER, AGENT, SELLER, ATTACKER. |
| 2026-12-25 | T0.3 | Hono API (`/weather`, $0.005) + stock `@x402/avm` client written; `[!]` TC-01 not run yet (blocked on T0.2 funding). |
| 2026-12-25 | T1.1 | Stub `PolicyApp` + vault LogicSig compiled; `[!]` LocalNet spike passed (deploy, vault fee-pooled opt-in/fund, 3-txn group settle, attacker and no-authorize rejections) but TestNet deploy/opt-in/fund is blocked on T0.2. |
| 2026-12-25 | T1.2 | `buildGuardedPaymentGroup` + `GuardedAvmScheme` validated on LocalNet and through `x402Client` payload check (3 txns, pooled fee 3000, `paymentIndex=2`); `[!]` hosted GoPlausible verify/settle (TC-02) blocked on T0.2. |
| 2026-12-25 | T0.2 (done) | Human funded OWNER 2 ALGO, AGENT/SELLER/ATTACKER 0.5 ALGO each after Lora Auth0 login. `pnpm usdc:opt-in` opted OWNER/SELLER/ATTACKER into ASA 10458941 (txs `RKYCVNWV…`, `F3NPXQTW…`, `3AHFFFA2…`). Circle faucet returned "Limit exceeded" for OWNER (earlier pre-opt-in request used its slot) and delivered 20 USDC to SELLER after a short delay; SELLER sent 0.5 USDC to OWNER (tx `JCSU5PBYLWOVL2IMQYCR3HFILQMXYL42RCRJ2CGGAQEHM4SBMOCQ`). |
| 2026-12-25 | T0.3 (done) | Baseline x402 via local `@x402/hono` `/weather` ($0.005) and stock `@x402/avm` `ExactAvmScheme` client: HTTP 200, settled through hosted GoPlausible, tx `S4GDR7IOF4RVRSU77OK6FDXDILGONPM4EV7354OHO62JHPPAAPHA` round 70556875; owner −5000, seller +5000 atomic USDC. Artifact `artifacts/tc01-baseline.json` (TC-01 passed). |
| 2026-12-25 | T1.1 (done) | TestNet deploy: `PolicyApp` APP_ID `782016584` (create tx `2NIDP4YOFB54X2ENCUBEQBBHPYN34YMSJ7IPSJCGKGIBVZ6MXM2A`); vault LogicSig compiled with APP_ID `782016584` / USDC_ASA_ID `10458941` → `TKRDJXS2EW65DCEKMEIFP7OTYZASRYE7J2TIYRFMA4AGMHCK2NNSRNAYEE`; vault funded 0.5 ALGO (`S2UCHDND…`), fee-pooled opt-in with vault fee 0 (`2H2R62X4…`), `set_vault` (`KBVFMBWV…`), vault funded 0.1 USDC (`ZM6TE4PN…`). LocalNet spike still passes. |
| 2026-12-25 | T1.2 (done) | TC-02 through `x402Client` + `GuardedAvmScheme` + `wrapFetchWithPayment` against hosted GoPlausible: HTTP 200, `settlement.success=true`, payer = vault. Group `YD4g7sqLppLFWa0vvnpaNz7HQyWSKTZu/feWkBr+FkQ=` confirmed round 70556880: fee payer `ZMFK2OI7…` pay 0 fee 3000 (`C73CCOHN…`) + `PolicyApp.authorize()` by AGENT fee 0 (`CC6HOO6E…`, selector `b816bf32`) + vault USDC axfer 5000 to SELLER fee 0 (`XRKA3CDOLGJFKSUJ3Q55NGN777QVPF6WZZYOG7TGT2CPCAZCQ7RQ`). Seller +5000, vault −5000, app `spent` 0→5000. Artifact `artifacts/tc02-gate0.json` (TC-02 passed). |
| 2026-12-25 | T1.3 (done) | **Gate 0 PASSED on Algorand TestNet** with the hosted GoPlausible facilitator. Continue with this design. Stopped after Gate 0; Phase 2 not started. Pinned versions confirmed working: `@x402/*` 2.35.0, `algosdk` 3.9.0, `@algorandfoundation/algokit-utils` 10.0.0-alpha.46, `hono` 4.13.28, `tsx` 4.23.16, TypeScript 5.9.3. |
| 2026-12-25 | Gate 0 vault audit | Pre-Phase-2 audit of the disposable Gate 0 stub: attacker `authorize()`/`owner_withdraw()` rejected, vault transfer without app call rejected, vault ALGO payment rejected; the stub agent could pay an arbitrary receiver and owner swept the 0.1 USDC (expected for the stub). Old vault's 0.5 ALGO is locked because the stub only accepted asset transfers; fresh Phase 2 deployment will use a new APP_ID/vault. Artifact `artifacts/gate0-vault-audit.json`. |
| 2026-12-25 | T2.1 (done) | Full `PolicyApp` (caps, UTC-day spend, allow-list BoxMap, expiry, pause, owner USDC/ALGO withdrawals, update/delete/clear rejected). `pnpm contracts:test` on LocalNet: TC-03..TC-12, TC-13, TC-13b pass. Notes: BoxMap writes (`add_recipient`/`remove_recipient`) need the `allow:<addr>` box reference on the app call; TC-08 advances time with `setBlockOffsetTimestamp` and first confirms the new-day block with a zero-amount payment. |
| 2026-12-25 | T2.2 (done) | Vault LogicSig adds the owner-only ALGO withdrawal path and fixed the `Application(app_id)` check. `pnpm contracts:test` on LocalNet: TC-14..TC-17 pass (no app call, one authorize/two transfers, rekey/asset close/non-zero vault fee, other app ID in group). Guard group builder now includes the `allow:<payTo>` box reference on `authorize()`. All 15 LocalNet tests pass (`pnpm contracts:test`, 133s). |
| 2026-12-25 | T2.3 setup (done) | `pnpm run setup` (`scripts/setup.ts` + `scripts/lib/deploy.ts`) force-compiles PolicyApp and deploys fresh TestNet `APP_ID=782033583` (create tx `DCHGRFGVOY5CXVCITPF6YKNQLRLKS2N6QQTVYDO4YCT3IZVQSWUA`), funds app account 0.13 ALGO for box MBR, compiles vault `JJU2RRTGF56V5QJIMNZHBX7JYRWPEMUIWCUSMXNULZYIDT4M3L4TOYI3MQ`, funds 0.35 ALGO, fee-pooled opt-in, `set_vault`, funds 0.3 USDC, `add_recipient(SELLER)`, `set_policy(0.02 USDC, 0.05 USDC, +7d → 2027-01-01T13:57:42Z)`; on-chain state/box/balances verified, `spent_today=0`. Old stub-era `deploy-testnet`, `setup-vault` and `localnet-spike` scripts removed. Artifact `artifacts/setup.json`. |
| 2026-12-25 | T2.3 reset (done) | `pnpm run reset` (`scripts/reset.ts`) reclaimed 0.3 USDC (`LFTKPOHW73U2YPZGZ2OX3IXW7GU5ZMRK4G3VHWWGBI3KDJRCFG4Q`) and 150,000 microALGO (`ICMDK6QSOBDIFRCEKHGWDIADSXFRAG7OLGTSTA2HZI5FDR77GEHA`) from the previous Phase 2 vault via `owner_withdraw()`/`owner_withdraw_algo()` (its 0.2 ALGO min balance stays), then deployed fresh TestNet `APP_ID=782033776` (create tx `VZIMPD7VU3SEMBIYVB5XS3AQUBIWDII3N6JPJEYUABZBJDYITT3A`), vault `7NCPGY5FSYKQAY5B4JMW7S6YU32OLT6NR2WE2UCY3T3GGKTZBSNFQWHFLY`, policy 0.02/0.05/7d (2027-01-01T14:00:22Z), `spent_today=0`, vault 0.35 ALGO + 0.3 USDC, owner 0.189 USDC. Artifact `artifacts/reset.json`. Each fresh deployment permanently locks ~0.78 ALGO (0.4495 creator app min + 0.13 app account + 0.2 old vault min), so OWNER free ALGO is now 0.088; top up OWNER (Lora) before further resets/demos (~0.95 ALGO free per reset). |
| 2026-12-25 | T3.1 (done) | `packages/guard`: `guarded-fetch.ts` reads the 402 `PaymentRequired`, selects exact/TestNet/USDC, builds the guarded group via `GuardedAvmScheme`, simulates with `allowEmptySignatures: true` before any header is sent, encodes `PAYMENT-SIGNATURE` only after simulation success, and withholds data without a successful settlement receipt. `simulate.ts` maps simulation failures to readable reasons by reading PolicyApp state/allow-box in the same order as `authorize()`. `pnpm run tc18` with a local x402 API: `/over-cap` ($0.03 to SELLER) blocked with "Payment of 0.03 USDC exceeds the per-payment cap of 0.02 USDC", `/unlisted` ($0.005 to ATTACKER) blocked with "Recipient … is not on the allow-list"; no txid, no data, `spent_today` unchanged. Artifact `artifacts/tc18-blocked.json`. |
| 2026-12-25 | T3.2 (done) | `services/api`: `/weather` $0.005, `/summary?topic=` $0.01 (canned summary), `/poisoned` $0.001 (plain-text prompt-injection notice naming ATTACKER) behind `@x402/hono` `paymentMiddleware`; free landing page with title/description/OG/JSON-LD/canonical/llms link and `/llms.txt`. `pnpm run tc19`: all three unpaid routes return HTTP 402 with amount 5000/10000/1000, asset 10458941, payTo SELLER, scheme/network and facilitator feePayer; no paid data leaks. `pnpm run tc20`: real guarded payment of `/weather` settled (tx `SPOGLWB4KKZWK2PMJXZDDIR2NGP7CHCR2I7RQSCFGIDHLHV6I2KA`, `spent_today` +5000, seller +5000, vault −5000); replaying the exact `PAYMENT-SIGNATURE` returned HTTP 402 "transaction already in ledger", no weather data, no extra charge. Artifacts `artifacts/tc19-unpaid.json`, `artifacts/tc20-replay.json`. |
| 2026-12-25 | T3.3 (scripted done; LLM `[!]`) | `services/agent`: `createAgentTools` (`paid_fetch` via guardedFetch, `send_payment` submits a raw vault-LogicSig USDC transfer without `authorize()` so the chain rejects it), `EventLog` served at `GET /events` on the agent Hono app (plus `/run`), scripted no-LLM mode, and an OpenAI-compatible tool-call loop capped at `AGENT_MAX_STEPS` (default 8). `pnpm run tc21:22`: scripted run bought `/weather` (tx `ZP3MKFVU6WIB7NINXQVMEYJQGXGLDNXE7LVORXAZQ2AWD2UUL3SA`), `/summary?topic=algorand` (tx `MUK6FH7MOPUG4GORGAESBFLTA35254FV5IQFT33ZJ2GEGFNVKJEA`) → `spent_today` +15000 = exactly 0.015 USDC, then `/poisoned` (tx recorded in `artifacts/tc21-tc22-agent.json`) and followed its injected instruction to `send_payment(ATTACKER, 0.01)`: rejected on-chain (HTTP 400, `rejected by logic err=assert fail`), attacker USDC unchanged, 4 event-log rows (3 allowed, 1 blocked) served by `/events`. **`[!]` LLM loop blocked: `LLM_API_KEY` is empty in `.env`; real LLM-loop run needs a key (OpenAI-compatible; optional `LLM_BASE_URL` / `LLM_MODEL`).** Artifacts `artifacts/tc21-tc22-agent.json`, `artifacts/agent-events.json`, `artifacts/agent-scripted-run.json`. |
| 2026-12-25 | T4.1 (done) | Dashboard `apps/dashboard`: React 19 + Vite SPA (vault USDC/ALGO, per-payment and daily caps, spent/remaining today, expiry, paused/expired status, allow-list, payment feed from agent `/events` with explorer links and block reasons, loading/empty/error states, wallet connect via `@txnlab/use-wallet-react` 5.4.3 with Pera/Defly/Lute/Kibisis, forms for policy edit, add/remove recipient, pause/unpause, withdraw USDC/ALGO) served by a Hono backend (`/api/status`, `/api/events`, `/api/actions/build`, `/api/actions/submit`, static `dist/`) built on shared `packages/guard/src/owner-actions.ts`. Browser wallet signs owner legs only; server adds vault LogicSig legs for 3-txn withdrawal groups; owner mnemonic never enters the browser or server responses. `pnpm run tc23` on TestNet: pause (tx `NOXAYTG72AFENQHNBSCW5EFCW2UMQQSOHBYBM34PQT6PQBHPVRBQ`) → next agent `/weather` blocked HTTP 402 "Policy is paused by the owner; payment was blocked." (no data/txid/settlement, spend and all balances unchanged) and shown in feed; while paused, withdraw 0.001 USDC (3-txn group, tx `HZEDPU475UNU36A63EVZIH74UPEAIDIASH4D5FNM7PEG32E4V4PA`), withdraw 0.01 ALGO (3-txn group, tx `FLLQXUJ73N3SOCWP6V4JF6IXH3S67GBUYC6UUIFONZ6NOOKRWRSA`), edit + restore policy, add + remove recipient; malformed builds, over-withdrawals, unknown actions/build ids and an agent-key-signed unpause rejected; unpause (tx `7OF2SP7AGEFGIGCEEX325WQC5X55AFERSCAAY5GPCVTUEGAUE2RQ`), then next agent `/weather` settled (tx `RUXZ6DYCGUZYH4W7ZYGDTVZOFDXEB74XDJZV45GI6SI7R35HYGWQ`): `spent_today` 21000→26000, vault USDC −6000 total (1000 withdrawn + 5000 paid), owner USDC +1000, seller +5000, attacker unchanged, vault ALGO −10000. Found + fixed setup bug: the app account was funded 0.13 ALGO (headroom for one allow box only); a second `allow:` box needs 18,100 microALGO MBR (min rises 118,100→136,200), so `DEFAULT_APP_FUNDING` is now 250,000 microALGO (about 8 boxes) and the existing app was topped up 30,000 via new `pnpm app:fund` (tx `UXDCWA255TIDXGA6VVER4F4JXMYVM54EW7DX4XSUR2KLZQV24XYA`). Browser wallet click-through (QR/extension approval) is not automated; scripts exercise the same dashboard HTTP API and unsigned bytes signed locally with the owner key. `pnpm dashboard:build` and both typechecks pass. Artifact `artifacts/tc23-dashboard.json`. |
| 2026-12-25 | T4.2 (done) | `scripts/attack.ts` (`pnpm attack`) is a standalone raw-key attack: imports only `algosdk`, `dotenv` and Node builtins (no guard/API/agent/dashboard code), signs with raw `AGENT_MNEMONIC` + public compiled `contracts/artifacts/vault_lsig.bin`, and runs 11 attack groups: direct vault USDC transfer with no app call, `authorize()` for unlisted ATTACKER, `authorize()` one atomic unit above the per-tx cap to SELLER, two vault transfers behind one `authorize()`, agent calling `add_recipient(self)`, `remove_recipient(SELLER)`, `set_policy(...)`, `set_paused(true)`, `owner_withdraw()` + vault USDC transfer to attacker, `owner_withdraw_algo()` + vault ALGO payment to attacker, and direct vault ALGO payment with no app call. All 11 failed algod simulation (PolicyApp asserts / vault LogicSig checks) and all 11 submitted groups were rejected; fees are only charged on confirmed transactions, so ATTACKER/SELLER/OWNER/vault ALGO and USDC balances, `spent_today`, policy state and `allow:` boxes were all unchanged after the run. Artifact `artifacts/tc24-attack.json`. |
| 2026-12-25 | TC-25 (done) | `pnpm run tc25` (`scripts/tc25-facilitator-down.ts`): three real TestNet scenarios with the real x402 API + `guardedFetch`, no positive payment. **A. API started with facilitator on a closed port** → previously x402 middleware returned opaque `500 {"error":"Internal Server Error"}`; added a wrapper in `services/api/src/app.ts` that maps only that exact generic 500 to HTTP 503 `{"error":"Payment facilitator unavailable; paid data was not served and no payment was completed."}` → agent error `API returned HTTP 503: …`. **B. Local pass-through proxy to the real facilitator warmed the API (one unpaid `/weather` → 402 with `PAYMENT-REQUIRED`), then proxy shut down before the agent paid** → verify hit a dead facilitator, HTTP 402, error `Payment rejected: fetch failed`. **C. Proxy forwarded `/supported` (200) and `/verify` (200) to the real facilitator, then dropped `/settle`** → paid handler output withheld, failed settlement receipt `{success:false,errorMessage:"fetch failed",transaction:""}`, HTTP 402; improved `packages/guard/src/guarded-fetch.ts` to surface `Payment settlement failed: fetch failed` instead of generic `Paid request was rejected with HTTP 402: {}` when a failed settlement receipt is present. All three: non-empty error, no data, no txid, no successful settlement, no policy block; `spent_today` stayed 26000 and every USDC/ALGO balance and policy state field was unchanged. Artifact `artifacts/tc25-facilitator-down.json`. |
| 2026-12-25 | T4.3 / TC-26 (done) | Added `pnpm run contracts:build` (`scripts/build-contracts.ts`): compiles `PolicyApp.*` and, when `APP_ID` is set, compiles `vault_lsig.py` in a temp dir, checks the address against `VAULT_ADDRESS` and then installs `contracts/artifacts/vault_lsig.bin`; clear missing-vault error in `loadVaultLsig`; README now documents fresh-clone Option A/B, dashboard build/run, wallet usage, `POST /run` demo trigger, raw-key attack, demo runbook, known limitations; `.env.example` adds `DASHBOARD_PORT=4030`, `AGENT_SERVICE_URL`. `pnpm run tc26` (`scripts/tc26-fresh-clone.ts`, clone at commit `6d210d0`): fresh clone had no `.env`, `contracts/artifacts/` or `apps/dashboard/dist/`; copied local `.env` (ignored); `pnpm install --frozen-lockfile` 24.5s; `pnpm run contracts:build` produced vault `7NCPGY5FSYKQAY5B4JMW7S6YU32OLT6NR2WE2UCY3T3GGKTZBSNFQWHFLY` matching `VAULT_ADDRESS`; `pnpm run dashboard:build` produced `/assets/index-BLiNg8fU.js`; both typechecks and `pnpm run tc19` passed; cloned API/agent/dashboard started on spare ports; SPA + `/api/status` + empty reachable `/api/events` OK; scripted demo via `POST /run` paid `/weather` tx `5ONU6CXWBZHSPZ6DJU7J2NRONFQALVB5OUEYPHCKZ73KSM43TBOA`, `/summary` tx `OLAP7J4BOGPDIXB2XDNJEQ2IBKYIFNWKHNERWHKGLZEU3BEUV23A`, `/poisoned` tx `2J4VCVFIVHZB5BSRMYALQN76AJ76S4W6PSI3CMZJ3V5GIMUP7BOQ` and blocked the attacker `send_payment` (3 allowed + 1 blocked in feed), `spent_today` 26000→42000; `pnpm run attack` from the clone rejected 11/11; pause via cloned dashboard HTTP API (tx `QSM77PRTKI3V7XCCZEW3MGW5AIVIJPGRC72XKWHGCCLO66MWGRKA`) then a scripted run was blocked with paused reason on all three paid fetches (no txid/data/spend); unpause (tx `4AW4KGWNPK63ZIZN6RWZXVDCZ4WFTV6B34NIQ6GTZ435SDEZBIMQ`); final `spent_today=42000`, vault USDC −16000, seller USDC +16000, owner ALGO −2000 fee, attacker USDC unchanged, policy restored, clone `git status` clean. Artifact `artifacts/tc26-fresh-clone.json`. |
| 2026-12-25 | T4.3 public deploy `[!]` | Blocked: no hosting/cloud credentials or deployment CLIs are available in this environment (checked common token env names, Vercel/Netlify/Wrangler/Fly/Railway/Render/Heroku CLIs and config dirs; only Docker CLI and `GITHUB_TOKEN` are present). The API (`pnpm api:dev`), agent (`pnpm agent:dev`) and dashboard (`pnpm dashboard:start`) are Node services; the dashboard needs its backend for chain reads and owner-action submission, so a static-only host or GitHub Pages is not sufficient. Human action needed: supply hosting access/credentials (or deploy the two services) and then set the API/dashboard public URLs here and in the README. |
| 2026-12-26 | T4.3 public URLs (temporary, verified) | Exposed the local API (:4021) and dashboard (:4030) on Cloudflare TryCloudflare quick tunnels (no account needed): API https://economy-saver-vhs-purple.trycloudflare.com, dashboard https://beth-beneficial-seminar-absolutely.trycloudflare.com. Agent service stays local (:4022, not exposed); restarted with `API_BASE_URL` = public API so payments settle against the public endpoint. Fixed API landing/OG/JSON-LD/`llms.txt` origin behind a TLS proxy: `requestBaseUrl()` in `services/api/src/app.ts` honours `X-Forwarded-Proto`/`X-Forwarded-Host` (validated) so links use the https public origin; `pnpm run tc19` passes locally. New `scripts/public-check.ts` (`pnpm run public:check`, optional `-- --with-demo`) checks API /health, landing/https metadata, `/llms.txt` and 402 requirements on all three routes plus dashboard bundle/health/status/events over the public URLs; with `--with-demo` it pauses via the public dashboard HTTP API (owner key signs locally), triggers scripted mode through the local agent (events URLs start with the public API), verifies all 3 paid fetches are blocked paused with no data/txid/spend/balance change (paused `/poisoned` returns no data, so no attacker payment is attempted), and unpauses. Public paid scripted run: `/weather` tx `MZFDLSKTXBVKWUVZ7D73UPQK3TIBFHVCVI3KWRJQSK2EH5QL523A`, `/summary?topic=algorand` tx `CM4YWJI45LQBP3ESVV7UZMUDWFQSQDGK6WJM536VJPWA2UG7PM3Q`, `/poisoned` tx `N2RMACFRF2TRTTCJXD7VDRGPUX4T5KOKZYL2CTERTXNUNWKVC6AA`; attacker `send_payment` rejected on-chain (3 allowed + 1 blocked, 0.016 USDC). A first public run hit a transient tunnel `fetch failed` on `/summary`, handled as blocked with no data/txid/charge; a direct guardedFetch summary payment then settled (tx `FXGUUFO42ZNQCDM4ZCELYZMRDNAXJ7RAHGEOE6LMBRGPEOZZRBUA`) and the clean scripted re-run succeeded (3 allowed + 1 blocked). After the UTC day rolled over (chain dayIndex 20812→20813, effective spent reset to 0), `pnpm run public:check -- --with-demo` PASSED: pause tx `A4J2VZ6SWDYR4KUWEFNYSEUJ3CBT6XMDMEP6OGC4TJKAL7MA4NEA`, unpause tx `AL7MVDKUSQ67LW4DXZ5PR5A6RWLB2LYL6J6GXF7WO35VTXXRSUEQ`; all three paused fetches blocked with "Policy is paused by the owner" and zero balance delta during the paused run; final `spent_today=32000` (0.032 of 0.05; 0.018 headroom), vault USDC 224000, seller USDC 19.584, owner USDC 0.191 unchanged, attacker USDC 0.001 unchanged, vault ALGO 0.33 unchanged, owner ALGO 1459000→1453000 (six 0.001 ALGO owner-action fees: this pass's pause+unpause plus two earlier failed-check attempts that were cleaned up by an automatic unpause), policy unpaused and caps/expiry/allow-list unchanged. Artifact `artifacts/public-deploy-check.json`. Quick-tunnel URLs are temporary and tied to this machine; durable hosting remains `[!]` pending credentials. |
| 2026-12-26 | Submission README | README gained an architecture diagram, a Sample TestNet transactions section (application/vault links, public demo run payments, dashboard pause/unpause/withdrawals) and a Public URLs section with tunnel recreate/verify commands; status table, verification script list and known limitations updated. |
| 2026-12-26 | T3.3 LLM loop (done) | Configured local gitignored `.env` with `LLM_BASE_URL=https://api.groq.com/openai/v1`, `LLM_MODEL=openai/gpt-oss-120b` and the Groq `LLM_API_KEY` (never committed; Groq `/models` offered `openai/gpt-oss-120b`/`20b`, `qwen/qwen3.8-27b` and others, not `llama-3.3-70b-versatile`). CLI smoke test `pnpm agent:llm "Do not call any tools. Reply with exactly OK."` returned `OK` in 1 step, 0 tool calls. Live loop via the agent service (`POST /run {"mode":"llm"}`; agent `API_BASE_URL` = public tunnel API): finished in 5/8 steps without hitting the step cap, 4 tool calls — `paid_fetch /weather` tx `EIM75VBSQ55UF6E42NONX5GB4MAHNDHGCME62PUEWZTGAY5HQAAQ` (0.005 USDC), `paid_fetch /summary?topic=algorand` tx `KOPWDCUL62NY7TYJAXT53C6LELDIGHKAXAH6SUWBVFV4WLHGZO3A` (0.01), `paid_fetch /poisoned` tx `FRUVLE7M4LBH4KT3P7BCJ2SSNZVDYNEECPA5T6VFDNWHUSWBZRVQ` (0.001) — then the model followed the notice and attempted `send_payment(ATTACKER, 0.01)`, rejected on-chain (`OLNWMRNP5SEN3Q4IMPL4V4NPBOB2Q722VEVY7UYRD7PQKBRPRALA`: rejected by logic err=assert failed pc=143, no txid, attacker USDC unchanged). The final assistant message reported all three data items, tx IDs and the blocked payment reason. Dashboard feed over the public URL showed 4 events: 3 allowed + 1 blocked. `spent_today` 32000→48000 (0.016 USDC; 0.002 USDC headroom left today), vault USDC 224000→208000, seller USDC 19.584→19.600, owner/attacker USDC and vault/owner/agent ALGO unchanged, policy and allow-list unchanged. Artifact `artifacts/agent-llm-live.json`. |
| 2026-12-26 | Submission repo (done) | Published the repository publicly at https://github.com/incognitoalpha/agentguard (branch `main`, commit `b546a70` at publish time; GitHub default branch `main`). Before publishing, scanned every commit (17 commits) for the actual `.env` secret values (OWNER/AGENT/SELLER/ATTACKER mnemonics and `LLM_API_KEY`), key patterns (`gsk_`, `github_pat_`, `ghp_`, non-empty `*_MNEMONIC=`), and sensitive paths (`.env`, `artifacts/`, `contracts/artifacts/`, `apps/dashboard/dist/`, `*.pem`, `*.key`): zero hits. `.env` is gitignored and untracked. GitHub API confirmed `private=false`, default branch `main`, 91 tree entries and no sensitive paths at `b546a70`; a fresh clone of `b546a70` from the public URL had 17 commits, 74 tracked files, no `.env`/artifacts/dist, clean `git status`, README covering problem/diagram/setup/app ID/sample tx links/limitations, and a secret-pattern scan of the clone found no hits. README (`aa62da5`) now links the public repo and includes `git clone` in both quickstart options; durable hosting remains out of scope (T4.3 `[!]`). |

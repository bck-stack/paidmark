# AGENTS.md

Machine-readable guide for automated contributors and reviewers.

## Setup

```bash
pnpm install                      # Node 22+, pnpm 10
rustup target add wasm32v1-none   # Rust stable, soroban-sdk 30.1.0
cargo install --locked stellar-cli   # stellar 30.x, only for contract builds and deploys
```

## Commands

| Goal | Command | Expected result |
| --- | --- | --- |
| Rust format | `cargo fmt --all -- --check` | no diff |
| Rust lint | `cargo clippy --workspace --all-targets -- -D warnings` | 0 warnings |
| Rust tests | `cargo test --workspace` | 114 passed |
| Wasm | `stellar contract build` | 4 files in `target/wasm32v1-none/release/`, hashes equal `deployments/testnet.json` |
| TS typecheck | `pnpm typecheck` | 0 errors |
| TS tests | `pnpm test` | 191 passed (sdk 118, cli 9, api 64); 305 in total with the Rust tests |
| Build | `pnpm build` | SDK, CLI, API, web `dist/`, then `recovery/waybill-refund-exit.html` |
| E2E | `pnpm test:e2e` | 17/17 pass (built API on an ephemeral port vs live Testnet, read-only, 0 XLM) |
| Run | `pnpm start` | API and web on `http://127.0.0.1:8788`, offline refund exit at `/recovery` |
| Live smoke | `pnpm smoke` | 32/32 PASS (needs network access to Testnet; starts the API on a free port; tops the demo payer up to >= 500 XLM) |
| Heartbeat | `pnpm heartbeat` | 15 read-only live runs (0 XLM) appended to `deployments/live-runs.json`, each with a valid SHA-256 fingerprint |
| Hygiene | `pnpm hygiene` | `hygiene: OK`, including 0 external scripts and 0 CDN URLs in the recovery page |
| Recovery page | `pnpm build:recovery` | rewrites `recovery/waybill-refund-exit.html`; `node scripts/build-recovery.mjs --check` fails if the committed file is stale |
| Redeploy | `pnpm deploy:testnet` | new contracts and 11 proofs in `deployments/testnet.json`, helper keys in `.env` |
| Extend TTL | `pnpm extend:ttl` | code, instance and demo data entries extended (default +700,000 ledgers), `liveUntilLedger` recorded under `ttl` in `deployments/testnet.json` |

## Architecture

- `contracts/waybill-types`: shared library (errors, WebAuthn verifier, SEP-40 client, FX math, TTL helpers, test support behind the `testutils` feature).
- `contracts/waybill-fx-guard`, `waybill-passkey-account`, `waybill-account-factory`, `waybill-escrow`: the 4 Wasm contracts.
- `packages/sdk`: `@waybill/sdk` (`.` for Node, `./browser` without the Stellar SDK). Browser-safe modules include `sep7.ts` (`buildSep0007PayUri`, never emits a memo), `tax.ts` (`taxSplitSummary`, `taxSummaryCsv`), `savings.ts` (`calculateRailSavings`, wire / card / Waybill benchmarks), `fingerprint.ts` (`canonicalReceipt`, `receiptFingerprint`, `heartbeatFingerprint`, `reflectorFingerprint`), `errors.ts` (`errorMessage`, never `[object Object]`) and `muxed-core.ts`; `recovery.ts` (Node entry only) renders and audits the offline refund exit page.
- `packages/cli`: `waybill status | quote | address | invoice | verify-passkey`.
- `apps/api`: Express API, sponsor relayer, static host. Entry `src/index.ts` (logs the bound port, so `PORT=0` works), routes `src/app.ts` (including `POST /api/invoices/:id/reconcile`, `GET /api/invoices/:id/receipt`, `GET /api/stats`, `POST /api/stats/check`, `POST /api/telegram/webhook` and `GET /recovery`), chain logic `src/service.ts` (`fund-demo` tops the demo payer up from the sponsor), Telegram bot `src/telegram.ts` (`/start /help /quote /invoice /stats /proofs`, optional `WAYBILL_TELEGRAM_BOT_TOKEN` and `WAYBILL_TELEGRAM_WEBHOOK_SECRET`).
- `apps/web`: React 19 + Vite + Tailwind 4. Plain / Technical copy in `src/mode.tsx`; shared responsive header (`HeaderBar`, `Brand`, `PageShell`) in `src/components/Header.tsx`. Tabs in `src/tabs/` (Payroll Batch in `PayrollBatch.tsx`, showcase ordering and the automated-run filter in `EscrowTab.tsx`), savings calculator in `src/components/SavingsCalculator.tsx`, client checkout for `/?invoice=<id>` in `src/ClientCheckout.tsx` (Passkey / External Wallet toggle, SEP-0007 panel in `src/components/ExternalWalletPay.tsx`), frozen receipt `/?receipt=<id>` in `src/ReceiptView.tsx`, live stats `/?view=stats` in `src/StatsView.tsx`, Tax & Split Summary in `src/components/TaxSummaryCard.tsx`.
- `scripts/build-recovery.mjs`: generates `recovery/waybill-refund-exit.html` from `deployments/testnet.json` (committed; 0 external scripts, 0 stylesheets, 0 CDNs, `default-src 'none'` CSP).
- `scripts/run-live-heartbeat.mjs`: read-only live heartbeat behind `pnpm heartbeat`, writes `deployments/live-runs.json`.
- `tests/e2e/waybill.e2e.test.mjs`: Node test runner suite behind `pnpm test:e2e`.
- `deployments/testnet.json`: source of truth for contract ids, consumed by API, CLI, recovery page and smoke test. `deployments/live-runs.json`: heartbeat log shown on `/?view=stats`.

## Rules

- Never commit `.env` or any `S...` secret. `pnpm hygiene` fails on valid secret seeds.
- Do not use `MuxedAddress` as a storage key.
- Contract arithmetic must stay checked (`waybill_types::fx` helpers).
- ECDSA signatures sent on-chain must be low-S.
- Passkey accounts created by the web app must pass `rpId` so the account pins `rp_id_hash`; factory lookups take `(credential_id, public_key)` because the salt is `sha256(credential_id || public_key)`.
- After any contract change, redeploy (`pnpm deploy:testnet`) so deployed Wasm hashes match the build, then run `pnpm extend:ttl`.
- Keep the build order: SDK before CLI, API and web (`pnpm build` handles it), recovery page last.
- `recovery/waybill-refund-exit.html` is generated: rebuild it after changing `packages/sdk/src/recovery.ts` or `deployments/testnet.json`, and keep it free of external resources (`pnpm hygiene` and the SDK tests enforce this).
- The API's reconcile endpoint must never bind a payer it cannot sign for; unbound invoices need the payer's own signature.
- Local servers, E2E and browser checks use port 8788 or an ephemeral port (`PORT=0`).
- The web app must have zero horizontal overflow at 390x844 and 1440x900: below 768 px the header stacks (brand row, action row) and the tab bar is a 2 x 2 grid; from 768 px both are single rows. Never put the tab bar in an overflow (scroll) container.
- Plain mode copy must avoid protocol jargon; keep the technical wording behind Technical mode (`useMode()`).
- Tab 3 must open on a real invoice (#1003 first on the demo deployment), never on an empty "select" state or a `Smoke*` / `QA*` run; automated runs stay behind the "Show automated test runs (N)" switch.
- Batch invoice reads from the browser go through `mapLimit` (`src/api.ts`) so the public Testnet RPC preflight queue does not overflow.
- Telegram secrets live only in `.env`; the bot is read-only and spends 0 XLM.
- No em dash or en dash characters anywhere; use ASCII punctuation.

## Verification checklist

1. `cargo fmt --all -- --check && cargo clippy --workspace --all-targets -- -D warnings && cargo test --workspace`
2. `stellar contract build`
3. `pnpm typecheck && pnpm test && pnpm build`
4. `pnpm test:e2e`
5. `pnpm smoke`
6. `pnpm hygiene`
7. Headless Chrome on port 8788 at 1440x900 and 390x844: 0 console errors, 0 failed requests, `scrollWidth <= clientWidth` on all 4 tabs (both modes), `/?invoice=1003`, `/?receipt=1001` and `/?view=stats`

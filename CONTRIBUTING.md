# Contributing

How to build, run and test Paidmark, and where each part lives.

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
| Rust tests | `cargo test --workspace` | 166 passed |
| Wasm | `stellar contract build` | 5 files in `target/wasm32v1-none/release/`, hashes match `deployments/testnet.json` byte-for-byte |
| TS typecheck | `pnpm typecheck` | 0 errors |
| TS tests | `pnpm test` | 672 passed (sdk 217, cli 17, api 315, web 123; web runs in jsdom, no browser); 838 in total with the Rust tests |
| Build | `pnpm build` | SDK, CLI, API, web `dist/`, then `recovery/paidmark-refund-exit.html` |
| E2E | `pnpm test:e2e` | 27/27 pass (built API on an ephemeral port vs live Testnet, read-only, 0 XLM) |
| Run | `pnpm start` | API and web on `http://127.0.0.1:8788`, offline refund exit at `/recovery` |
| Live smoke | `pnpm smoke` | 42/42 PASS with the deployer `.env` (it holds the key of `accounts.escrowArbiter`); without `.env` 42 passed, 0 failed, 1 skipped (the arbiter-signed check SKIPs, a 409 `ArbiterNotManaged` / `cancelCode` guard check runs in addition). Needs network access to Testnet; starts the API on a free port; tops the demo payer up to >= 500 XLM |
| Heartbeat | `pnpm heartbeat` | 15 read-only live runs (0 XLM) appended to `deployments/live-runs.json`, each with a valid SHA-256 fingerprint |
| Hygiene | `pnpm hygiene` | `hygiene: OK`, including 0 external scripts and 0 CDN URLs in the recovery page |
| Recovery page | `pnpm build:recovery` | rewrites `recovery/paidmark-refund-exit.html`; `node scripts/build-recovery.mjs --check` fails if the committed file is stale |
| Redeploy | `pnpm deploy:testnet` | new contracts (escrow constructed with the arbiter key), proofs 1 to 11 (Proof #9 signed by the arbiter with Proof #8's tx hash as `tx_ref`) Proof #14 (CAP-71 guardian `rotate_passkey`), Proof #17 (`refund_unallocated_deposit`), Proof #18 (`requote_invoice`) and Proof #21 (delivery, dispute, full refund) plus `guardianRecovery` in `deployments/testnet.json`, helper keys in `.env`; then `node scripts/prove-usdc-invoice.mjs` re-records proofs 12 and 13, `node scripts/prove-passkey-seller.mjs` re-records Proof #15 (`passkeySeller`) and `node scripts/create-usdc-showcase.mjs` creates the USDC showcase invoice and Proof #16 (`usdcShowcase`, `accounts.usdcTaxVault` / `usdcStudioOps`) |
| Passkey seller proof | `node scripts/prove-passkey-seller.mjs` | a fresh studio passkey account signs `create_invoice` (as `creator`) and `cancel_invoice` (as `invoice.creator`) through the API, fee-bumped; Proof #15 recorded |
| USDC showcase | `node scripts/create-usdc-showcase.mjs` | 5.00 EUR -> USDC invoice, 50/50, 80/15/5, funded by `fund-demo` (SDEX top-up), both releases simulated with 0 dust, left `Funded`; Proof #16 recorded |
| Anchor proof | `node scripts/prove-anchor-sep45.mjs` | the demo payer passkey account signs in to the SDF Test Anchor (SEP-45) and opens SEP-24 deposit and withdrawal sessions; recorded under `anchor` |
| Extend TTL | `pnpm extend:ttl` | code, instance and demo data entries extended (default +700,000 ledgers), `liveUntilLedger` recorded under `ttl` in `deployments/testnet.json` |

## Architecture

- `contracts/paidmark-types`: shared library (errors, WebAuthn verifier, SEP-40 client, FX math, TTL helpers, test support behind the `testutils` feature).
- `contracts/paidmark-fx-guard`, `paidmark-passkey-account`, `paidmark-account-factory`, `paidmark-escrow`, `paidmark-deposit-box` (deployed by the escrow, one per invoice and payer): the 5 Wasm contracts.
- `packages/sdk`: `@paidmark/sdk` (`.` for Node, `./browser` without the Stellar SDK). Browser-safe modules include `sep7.ts` (`buildSep0007PayUri`, never emits a memo), `tax.ts` (`taxSplitSummary`, `taxSummaryCsv`), `savings.ts` (`calculateRailSavings`, wire / card / Paidmark benchmarks), `fingerprint.ts` (`canonicalReceipt`, `receiptFingerprint`, `heartbeatFingerprint`, `reflectorFingerprint`), `errors.ts` (`errorMessage`, never `[object Object]`), `muxed-core.ts` and `deposit-box.ts` (`deriveDepositBoxAddress`); `recovery.ts` (Node entry only) renders and audits the offline refund exit page.
- `packages/cli`: `paidmark status | quote | address | invoice | verify-passkey`.
- `apps/api`: Express API, sponsor relayer, static host. Entry `src/index.ts` (logs the bound port, so `PORT=0` works), routes `src/app.ts` (including `POST /api/invoices/prepare-create` and `POST /api/invoices/submit-create` (passkey seller identity: `creatorAccount` is the on-chain `creator`), `POST /api/invoices/:id/prepare-cancel` and `.../submit-cancel` (creator-passkey `cancel_invoice`), `GET /api/invoices/:id/deposit-box`, `POST /api/invoices/:id/fund-from-box` and `.../refund-box` (plain transfers, no trusted party), `POST /api/invoices/:id/reconcile` (shared `W...` address only), `POST /api/invoices/:id/cancel`, `POST /api/invoices/:id/milestones/:idx/deliver/prepare` and `.../dispute/prepare`, `POST /api/invoices/:id/milestones/submit`, `POST /api/invoices/:id/milestones/:idx/claim`, `GET /api/passkey/:accountId`, `POST /api/passkey/rotate`, `GET /api/invoices/:id/receipt`, `GET /api/stats`, `POST /api/stats/check`, `POST /api/telegram/webhook`, `GET /api/telegram/status` and `GET /recovery`), chain logic `src/service.ts` (`fund-demo` tops the demo payer up from the sponsor in XLM, or in USDC bought on the SDEX, up to 25 USDC; `defaultSplits(pay)` routes USDC to `accounts.usdcTaxVault` / `usdcStudioOps`; USDC splits to a `G...` without a USDC trustline answer 400 `RecipientNoUsdcTrustline`), guardian recovery codes and per-invoice HMAC cancel codes `src/guardian.ts`, transfer-event payer verification for the arbiter reconcile `src/transfers.ts`, USDC purchase limits `src/usdc.ts`, demo funding ceiling `src/demo-limits.ts` (`fund-demo`, `simulate-external` and passkey top-ups only up to 50 EUR / 55 USD, else 400 `DemoAmountLimitExceeded`), Telegram bot `src/telegram.ts` (`/start /help /quote /invoice /stats /proofs` as HTML cards with inline keyboards, `callback_query` buttons `cb:quote|invoice|stats|proofs|help` answered via `answerCallbackQuery`, `web_app` buttons only for an `https://` origin, optional `PAIDMARK_TELEGRAM_BOT_TOKEN`, `PAIDMARK_TELEGRAM_WEBHOOK_SECRET` and `PAIDMARK_PUBLIC_ORIGIN`).
- `apps/web`: React 19 + Vite + Tailwind 4. Plain / Technical copy in `src/mode.tsx`; zero-CDN Telegram Mini App bridge in `src/telegramWebApp.ts` (`initTelegramMiniApp`, `isTelegramMiniApp`, sets `<html data-tg="1">`), `?tab=passkey|invoice|escrow|audit` deep links in `App.tsx`; shared responsive header (`HeaderBar`, `Brand`, `PageShell`) in `src/components/Header.tsx`. Tabs in `src/tabs/` (Payroll Batch in `PayrollBatch.tsx`, showcase ordering, the automated-run filter and the cancel button and the contractor review window (Mark delivered, Dispute, Claim after review) in `EscrowTab.tsx`, CAP-71 guardian opt-in and Lost Device recovery panel in `PasskeyTab.tsx`, EUR -> USDC (default) and EUR -> XLM presets plus "Issue with my Passkey" seller flow in `InvoiceTab.tsx`, passkey-signed "Cancel Invoice with my Passkey" and the showcase picker in `EscrowTab.tsx`), shared account names, USDC-aware vaults and seller identity in `src/accounts.ts`, receipt SHA-256 check in `src/receiptVerify.ts`, release labels in `src/signer.ts` (`releaseSignerOf`, `RELEASE_LABEL`), "Try with your own Passkey (Be the Client)" shortcut in `src/components/BeTheClient.tsx` (used by `ClientCheckout.tsx`, `PasskeyTab.tsx`, `InvoiceTab.tsx`), Vitest + jsdom tests in `src/**/*.test.ts(x)` (fixtures and fetch stub in `src/test/`, config `vitest.config.ts`), savings calculator in `src/components/SavingsCalculator.tsx`, client checkout for `/?invoice=<id>` in `src/ClientCheckout.tsx` (Passkey / External Wallet toggle, SEP-0007 panel and copyable `stellar contract invoke ... -- transfer --to W...` command (`invoiceCliCommand`) in `src/components/ExternalWalletPay.tsx`, "Open a fresh live demo invoice ->" banner for Completed or Refunded invoices), frozen receipt `/?receipt=<id>` in `src/ReceiptView.tsx`, live stats `/?view=stats` in `src/StatsView.tsx`, Tax & Split Summary in `src/components/TaxSummaryCard.tsx`.
- `scripts/build-recovery.mjs`: generates `recovery/paidmark-refund-exit.html` from `deployments/testnet.json` (committed; 0 external scripts, 0 stylesheets, 0 CDNs, `default-src 'none'` CSP).
- `scripts/run-live-heartbeat.mjs`: read-only live heartbeat behind `pnpm heartbeat`, writes `deployments/live-runs.json`.
- `scripts/prove-passkey-seller.mjs` (Proof #15) , `scripts/create-usdc-showcase.mjs` (USDC showcase, Proof #16), `scripts/prove-eurc-invoice.mjs` (EURC, Proofs #22 and #23), `scripts/prove-own-arbiter.mjs` (#24), `scripts/prove-held-share.mjs` (#25), `scripts/prove-bank-payment.mjs` (#26; it prints a link to the Test Anchor form) and `scripts/prove-own-recovery.mjs` (#27; it stops the API before the recovery): live proofs on the existing contracts through the built API, sharing `scripts/live-api.mjs` (starts the API on `PORT=0`).
- `tests/e2e/paidmark.e2e.test.mjs`: Node test runner suite behind `pnpm test:e2e`.
- `deployments/testnet.json`: source of truth for contract ids, consumed by API, CLI, recovery page and smoke test. `deployments/live-runs.json`: heartbeat log shown on `/?view=stats`.

## Rules

- Never commit `.env` or any `S...` secret. `pnpm hygiene` fails on valid secret seeds.
- Do not use `MuxedAddress` as a storage key.
- Contract arithmetic must stay checked (`paidmark_types::fx` helpers).
- ECDSA signatures sent on-chain must be low-S.
- Passkey accounts created by the web app must pass `rpId` so the account pins `rp_id_hash`; factory lookups (`get_account`, `predict_address`) take `(credential_id, public_key, guardian, rp_id_hash)` because the salt is `sha256(u32_be(len(credential_id)) || credential_id || public_key || rp_id_hash option || guardian option)` with `0x00` / `0x01` tags. When an account already exists, the API must also check `get_signer` guardian and RP ID hash and answer 409 `AccountParamsMismatch` on any difference.
- After any contract change, redeploy (`pnpm deploy:testnet`) so deployed Wasm hashes match the build, then run `pnpm extend:ttl`.
- Keep the build order: SDK before CLI, API and web (`pnpm build` handles it), recovery page last.
- `recovery/paidmark-refund-exit.html` is generated: rebuild it after changing `packages/sdk/src/recovery.ts` or `deployments/testnet.json`, and keep it free of external resources (`pnpm hygiene` and the SDK tests enforce this).
- `reconcile_direct_muxed_deposit(invoice_id, payer, tx_ref)` requires the escrow arbiter's auth (`EscrowConfig.arbiter`, `PAIDMARK_ARBITER_SECRET` on Testnet) for every invoice, bound or not; never make it permissionless or payer- / creator-authorized (a self-bound invoice could then lock someone else's pooled deposit and cancel it). `tx_ref` is the verified transfer's 32-byte tx hash, stored as `ReconciledTx` and single use (`TxAlreadyReconciled` #28). The API only signs after finding `transfer` events from the payer to the invoice's `W...` address (`to_muxed_id == invoice id`) that cover the live quote.
- Contractor protection: `refund_expired` and `cancel_invoice` must keep failing with `MilestonePendingReview` (#29) / `MilestoneDisputed` (#30) while an unreleased milestone is delivered and in review or disputed. A dispute blocks them only until `disputed_at + DISPUTE_TIMEOUT_SECS` (14 days, `MilestoneDisputedAt`); after that they must work again so an absent arbiter can never trap escrow, while `claim_milestone_after_review` stays blocked on a disputed milestone. Every release path (`release_milestone`, `claim_milestone_after_review`, `resolve_dispute`) goes through `release_inner` so the 0-dust split holds. `mark_milestone_delivered` is lead-contractor-only (`splits[0]`) and never after expiry; `resolve_dispute` is arbiter-only.
- Guardian copy must stay qualified: the guardian can only invoke `rotate_passkey` (direct transfers fail with `Error(Auth, InvalidAction)`), but rotation grants future signing power; never write that the guardian "can never move funds" without that qualification.
- Oracle timestamps must lie in `[now - max_staleness_secs, now + MAX_FUTURE_SKEW_SECS]` (60 s); use `paidmark_types::check_price_timestamp`.
- `POST /api/passkey/rotate` must require the account's recovery code and must never hand one out for an account that already existed. The guardian may only ever authorize `rotate_passkey`.
- `POST /api/invoices/:id/cancel` and `POST /api/invoices/:id/refund` with `execute: true` must require the per-invoice `cancelCode` (`deriveCancelCode` / `verifyCancelCode` in `apps/api/src/guardian.ts`, `HMAC-SHA256(channel seed, "paidmark-invoice-cancel-v1|" || id)`, constant-time) and answer 403 `InvalidCancelCode` without it. Only `POST /api/invoices/create` may return the code; never add it to `GET /api/invoices`, `GET /api/invoices/:id`, webhooks or logs. The web app keeps codes in `localStorage` (`paidmark.cancelCodes`) and shows the cancel button only for invoices it holds a code for.
- Contract error codes are mirrored in `packages/sdk/src/errors.ts` (1 to 35); add new codes at the end.
- Passkey seller identity: `POST /api/invoices/prepare-create` only accepts a deployed `C...` passkey account as `creatorAccount`, and `submit-create` never returns a `cancelCode`. `prepare-cancel` answers 409 `CreatorNotPasskey` for relayer-created invoices. A prepare id only submits through its own action and invoice (409 `PrepareMismatch`); the generic `submitPrepared` refuses create and cancel ids.
- EURC is the default for EUR invoices in the web app (`Bill in euros. Get paid in digital euros.`), USDC for USD invoices. USDC splits to classic accounts need a USDC trustline; the default splits go to the demo studio's own contract accounts, which need none.
- "0 stroops stranded" means the locked-escrow invariant (`funded = released + held + refunded`); always say that an overpaying direct `W...` transfer locks `unallocated.min(target)` and the excess stays unallocated until `refund_unallocated_deposit` returns it.
- A deposit box address must commit to the invoice and the payer (`deposit_box_salt`), and `fund_from_box` / `refund_box` may only move its balance into that invoice or to that payer; both stay callable by anyone. The checkout must derive the address in the browser and refuse one the API disagrees with.
- `refund_unallocated_deposit` stays arbiter-only, capped at `balance - tracked`, and shares the single-use `ReconciledTx` registry with reconcile. The API may only name the sender it verified from transfer events.
- `requote_invoice` stays creator-only, `Draft` only and never after expiry.
- The fee sponsor, arbiter and guardian must stay three different keys; `deploy-testnet.mjs` and the smoke test refuse equal ones.
- EUR is priced by the Reflector fiat feed. Never price an EUR invoice with `EURC/USD`; the Chainlink EURC/USD feed is only its cross-check. EURC settles EUR invoices at face value and must never read a price.
- `mark_milestone_delivered` must refuse an empty file hash and a second milestone under review; `resolve_dispute(false)` must return everything the invoice still holds in the same transaction.
- Release buttons must say who signs: `Approve & Release Milestone with My Passkey (0 XLM Fee)` only for the passkey in this browser, `Approve & Release Milestone with Varial (Freighter) (0 XLM Fee)` for a classic `G...` payer, `Approve & Release as Demo Client (Server Test Key, 0 XLM Fee)` for server-held demo keys (`src/signer.ts`).
- An unpaid checkout never invites a plain transfer to the shared `W...` address: its QR code opens the page, and transfers go to the payer's deposit address.
- Demo top-ups are for passkey accounts and the server's own demo keys only; never send test funds to a `G...` account a visitor names.
- Sponsor-paid demo funding stays capped at 50 EUR / 55 USD per invoice (`apps/api/src/demo-limits.ts`); keep showcase, fresh demo, smoke and E2E invoices below it.
- Savings copy must say "0% protocol FX markup (excludes third-party fiat on/off-ramp fees)".
- Local servers, E2E and browser checks use port 8788 or an ephemeral port (`PORT=0`).
- The web app must have zero horizontal overflow at 390x844 and 1440x900: the landing header is one row at every width (below 768 px only the name and the mode toggle), checkout, receipt and stats headers stack below 768 px, and the tab bar is a 2 x 2 grid below 768 px. Never put the tab bar in an overflow (scroll) container.
- Plain mode copy must avoid protocol jargon; keep the technical wording behind Technical mode (`useMode()`).
- Tab 3 must open on a real invoice (#1003 first on the demo deployment, the USDC showcase next), never on an empty "select" state or a `Smoke*` / `QA*` run; automated runs stay behind the "Show automated test runs (N)" switch.
- Batch invoice reads from the browser go through `mapLimit` (`src/api.ts`) so the public Testnet RPC preflight queue does not overflow.
- Telegram secrets live only in `.env`; the bot is read-only and spends 0 XLM. Callback buttons only map to read-only commands; anything that moves funds is a `web_app` button into the Mini App. Escape every dynamic string in a bot card with `escapeHtml`.
- Never load `telegram-web-app.js` or any other external script; the Mini App uses `src/telegramWebApp.ts`. Only SPA pages may be framed (`frame-ancestors 'self' https://web.telegram.org https://*.telegram.org`, no `X-Frame-Options`); `/api/*` and `/recovery` keep `X-Frame-Options: DENY` and `frame-ancestors 'none'`.
- No em dash or en dash characters anywhere; use ASCII punctuation.

## Verification checklist

1. `cargo fmt --all -- --check && cargo clippy --workspace --all-targets -- -D warnings && cargo test --workspace`
2. `stellar contract build`
3. `pnpm typecheck && pnpm test && pnpm build`
4. `pnpm test:e2e`
5. `pnpm smoke`
6. `pnpm hygiene`
7. Headless Chrome on port 8788 at 1440x900 and 390x844: 0 console errors, 0 failed requests, `scrollWidth <= clientWidth` on all 4 tabs (both modes), `/?invoice=1003`, `/?receipt=1001` and `/?view=stats`, and again with `&tg=1` (Mini App mode: `data-tg="1"`, no Telegram bot link)

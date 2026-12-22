# Waybill

![Waybill CI](https://github.com/bck-stack/waybill/actions/workflows/ci.yml/badge.svg)

**Live Links**

| What | Link |
| --- | --- |
| Live App | https://waybill-pay.onrender.com |
| Live Client Checkout (#1003) | https://waybill-pay.onrender.com/?invoice=1003 |
| Live Stats & SHA-256 Heartbeat | https://waybill-pay.onrender.com/?view=stats |
| Live Telegram Bot | https://t.me/waybill_pay_bot (`@waybill_pay_bot`) |
| Agent Discovery | [`/llms.txt`](https://waybill-pay.onrender.com/llms.txt), [`/.well-known/waybill.json`](https://waybill-pay.onrender.com/.well-known/waybill.json) |
| Offline Recovery HTML | https://waybill-pay.onrender.com/recovery |

**Seed-free, gasless, memo-less cross-currency stablecoin invoicing and milestone escrow on Stellar Protocol 30.**

Waybill lets a studio bill a client in EUR or USD, lets the client pay in XLM (or USDC) from a passkey smart account that holds 0 XLM for fees, routes every payment to a per-invoice CAP-84 `W...` address so no memo is ever needed, and releases funds milestone by milestone with an automatic multi-party split.

Everything described here runs on **Stellar Testnet (Protocol 30)** against contracts deployed by `scripts/deploy-testnet.mjs`. Nothing is mocked, and nothing is deployed on Mainnet.

## The problem

Freelancers, agencies and remote payroll teams want 5-second stablecoin settlement, but three things block adoption:

1. Payers will not install a wallet extension, guard a 24-word seed phrase, or buy XLM just to pay fees.
2. Pooled deposit addresses need memos. A missing or mistyped memo strands funds.
3. Invoices are priced in EUR or USD while payers hold XLM or USDC, which causes FX disputes and manual reconciliation.

## How Waybill solves it

| Problem | Protocol 30 building block | Waybill contract |
| --- | --- | --- |
| Seed phrases and gas | WebAuthn P-256 verified by `secp256r1_verify` (CAP-51) inside `CustomAccountInterface::__check_auth`, delegated recovery signers (CAP-71), `FeeBumpTransaction` sponsorship | `waybill-passkey-account`, `waybill-account-factory` |
| Memos | CAP-84 muxed contract addresses: `W... = (escrow contract, invoice id)` | `waybill-escrow` |
| FX risk | Reflector SEP-40 oracle with staleness, depeg and slippage guards | `waybill-fx-guard` |

- **Passkey smart account.** A user creates a passkey with FaceID, TouchID or Windows Hello (WebAuthn ES256), or an instant WebCrypto P-256 key when no biometric authenticator exists. The sponsor relayer deploys the account through the factory in one fee-bumped transaction. The contract verifies the full W3C assertion on-chain: User Present flag, `webauthn.get` type, challenge bound to the Soroban authorization payload, then `secp256r1_verify` over `SHA-256(authenticatorData || SHA-256(clientDataJSON))`. An account can pin its relying party: with `rp_id_hash = SHA-256(rpId)` set, an assertion made for any other origin fails with `RpIdMismatch` (#26) even when its signature is valid. The factory derives each account address from `sha256(credential_id || public_key)`, so nobody who learns a credential id can deploy their own key at the victim's address.
- **One contract, one address per invoice.** Invoice `1001` on escrow `CAES...ERA2` is paid at `WAES...D5EMRY`. `deposit_for_invoice` reads the invoice id from the address itself. A plain SAC `transfer` from any wallet to the `W...` address can be reconciled afterwards with `reconcile_direct_muxed_deposit`. The client checkout builds a SEP-0007 `web+stellar:pay?destination=W...&amount=...` URI (QR code and deep link, never a memo) for external wallets such as Varial (formerly Freighter).
- **FX lock and milestone escrow.** At creation the escrow records a Reflector quote. At funding it re-quotes live, rejects moves beyond the invoice's slippage guard (default 150 bps), rejects stale prices (900 s) and USDC or USDT outside the $0.98 to $1.02 band, and locks the amount and rate. Each milestone release splits atomically across up to 5 recipients; the last milestone takes the exact remainder and the last recipient absorbs rounding, so 0 stroops are ever stranded. Unreleased funds go back to the payer after expiry (permissionless) or on creator cancellation.
- **Offline refund exit.** `recovery/waybill-refund-exit.html` is one self-contained file (0 external scripts, 0 stylesheets, 0 CDNs, `default-src 'none'` CSP). Opened from disk, it derives any invoice's `W...` address with an inlined CRC16-XModem StrKey encoder and prints the `stellar contract invoke` commands for `get_invoice` and the permissionless `refund_expired`, so a payer can reclaim unreleased escrow without Waybill's API or UI.
- **Verifiable numbers.** Every Funded, Partially Released or Completed invoice has a frozen receipt at `/?receipt=<id>` with a canonical SHA-256 fingerprint that the browser recomputes with `crypto.subtle`. `/?view=stats` shows cumulative on-chain totals, the 0-stroops-stranded invariant and a live Testnet heartbeat log (15 recorded read-only runs, each with its own SHA-256 fingerprint).
- **Two reading levels.** A `Plain | Technical` toggle in the header (persisted, and mirrored in `?mode=plain|technical`) switches the copy between freelancer language ("Sign in with FaceID") and protocol language ("CAP-51 WebAuthn secp256r1").
- **Telegram bot.** An optional read-only bot answers `/start`, `/help`, `/quote`, `/invoice`, `/stats` and `/proofs` from the same live service (0 XLM spent).

## How to run

Requirements: Node 22+, pnpm 10, and for contracts Rust with the `wasm32v1-none` target plus `stellar` CLI 30.

```bash
pnpm install
pnpm build          # SDK, CLI, API, web app and recovery/waybill-refund-exit.html
pnpm start          # http://127.0.0.1:8788 (API + web app, live Testnet)
```

`pnpm start` reads `deployments/testnet.json` and works without any secrets: if `.env` is missing, the API generates an ephemeral sponsor and relayer, funds them with Friendbot, and logs only their public keys. Open the app and press **Run 5-Second Live Protocol 30 Check**.

Docker:

```bash
docker build -t waybill .
docker run -p 8788:8788 waybill
```

Other commands:

```bash
pnpm typecheck                     # all TypeScript packages
pnpm test                          # Vitest: sdk 118, cli 9, api 64 (191 tests)
pnpm test:e2e                      # 17 tests: built API on an ephemeral port vs live Testnet, read-only, 0 XLM
cargo test --workspace             # Rust unit and integration tests (114); 305 tests in total with Vitest
stellar contract build             # 4 Soroban Wasm files
pnpm smoke                         # live Testnet API smoke test, 32 checks (starts the API on a free port)
pnpm heartbeat                     # 15 read-only live checks appended to deployments/live-runs.json
pnpm hygiene                       # repo hygiene gate, including the 0-CDN recovery page audit
pnpm build:recovery                # regenerate recovery/waybill-refund-exit.html only
pnpm waybill status                # CLI, see below
pnpm deploy:testnet                # redeploy everything and re-record proofs
pnpm extend:ttl                    # extend code, instance and invoice TTLs (default +700,000 ledgers)
```

## CLI

```text
$ pnpm waybill status
Stellar Testnet  protocol 30  ledger 6385394
Reflector        EURC $1.0708  USDC $0.9998  XLM $0.1113
Oracle guard     fresh  USDC peg healthy
Escrow           11 invoices, 5 funded, 3 completed, 1 direct reconciliations, next id 1012

$ pnpm waybill quote --currency EUR --amount 250 --pay XLM
250.00 EUR = 2,404.0232290 XLM

$ pnpm waybill address 1003
WAESAZO2UZZLI77LXGFRPQKU53BKDAP5DL4VNCNORJWOL2XRBTVMEAAAAAAAAAAD5NNTY

$ pnpm waybill verify-passkey
on-chain secp256r1_verify (waybill-account-factory.verify_assertion, RP ID waybill.local pinned): true  cpu 3692802
wrong-origin assertion (rpId waybill-login.evil, same key): rejected with RpIdMismatch
```

Also `pnpm waybill invoice <id>` for live invoice, milestone and receipt data. Output above is from a real run; prices move.

## Live Testnet deployment

| Contract | Contract id | Wasm |
| --- | --- | --- |
| `waybill-fx-guard` | [`CCWIB2RMYGW3AZDJT7BAVE5XFGSFYRNFIG2CYKRAKGSPR4Y4XTQWAZLS`](https://stellar.expert/explorer/testnet/contract/CCWIB2RMYGW3AZDJT7BAVE5XFGSFYRNFIG2CYKRAKGSPR4Y4XTQWAZLS) | 12,397 B |
| `waybill-account-factory` | [`CCMKHMRFC367TWH7EDCDQD4RP3L5JXOQMSX64LOEGYWJ2JQTKTOBGLPG`](https://stellar.expert/explorer/testnet/contract/CCMKHMRFC367TWH7EDCDQD4RP3L5JXOQMSX64LOEGYWJ2JQTKTOBGLPG) | 9,273 B |
| `waybill-escrow` | [`CAESAZO2UZZLI77LXGFRPQKU53BKDAP5DL4VNCNORJWOL2XRBTVMERA2`](https://stellar.expert/explorer/testnet/contract/CAESAZO2UZZLI77LXGFRPQKU53BKDAP5DL4VNCNORJWOL2XRBTVMERA2) | 28,355 B |
| `waybill-passkey-account` | one instance per user, deployed by the factory (Wasm `d258a5b3...c856`) | 13,572 B |

The Wasm hashes in `deployments/testnet.json` are the hashes of `stellar contract build` output from this repository. `scripts/extend-ttl.mjs` extended all 4 code entries, the 3 contract instances, both demo passkey accounts and the demo invoices to ledger 7,085,297 or later (about 1 February 2027).

References: Reflector oracle `CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63`, native XLM SAC `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`, Testnet USDC SAC `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`.

### Proof transactions

Recorded by `scripts/deploy-testnet.mjs` in `deployments/testnet.json`. CPU is the enforcing-mode simulation of the submitted transaction; `__check_auth` is the difference between the enforcing pass (with the passkey signature) and the recording pass (without), so it approximates the cost of WebAuthn verification.

| # | What it proves | Tx | CPU instructions | `__check_auth` | Fee bump |
| --- | --- | --- | --- | --- | --- |
| 1 | `fx-guard.quote_settlement`: 25 EUR = 240.3854309 XLM from live Reflector EURC and XLM | [c3a87a963cf0...](https://stellar.expert/explorer/testnet/tx/c3a87a963cf04961b2bf45f9b52e762aa0b573ac8e47206d63e59960cf5aa809) | 3,068,081 |  | no |
| 2 | `account-factory.deploy_passkey_account`: demo payer passkey account, pinned to RP ID `waybill.local` | [cb577f6f5fd4...](https://stellar.expert/explorer/testnet/tx/cb577f6f5fd4efd588102ffcac6b5365c17920c0cb7a8ed801e1053a005d07a1) | 1,575,444 |  | yes |
| 3 | `account-factory.deploy_passkey_account`: contractor passkey account, pinned to RP ID `waybill.local` | [4b215ff052ab...](https://stellar.expert/explorer/testnet/tx/4b215ff052ab6b746d3e5d0378dd58c95e8e90879116512d19f0b2dc20b83ba2) | 1,575,444 |  | yes |
| 4 | `escrow.create_invoice` #1001: 25 EUR, milestones 50/50, split 80/15/5 | [84194b584f1a...](https://stellar.expert/explorer/testnet/tx/84194b584f1a39ac1a5ea4459ab02b8c9c9c9aea9321631dd68c4a50b08595ed) | 4,169,466 |  | no |
| 5 | `escrow.deposit_for_invoice` #1001: XLM to `WAES...D5EMRY`, no memo, passkey-signed | [7446b20298d9...](https://stellar.expert/explorer/testnet/tx/7446b20298d95d6312ac0f229a7b73ac93ca8870dd2757c68c8c2cb37e25cd72) | 8,613,726 | 3,291,246 | yes |
| 6 | `escrow.release_milestone` #1001 m0: WebAuthn `secp256r1` `__check_auth`, gasless `FeeBumpTransaction` | [4d4b1039a6ab...](https://stellar.expert/explorer/testnet/tx/4d4b1039a6abe8d7e0ca9b888637fce4474d7a124ad5d6fadfaa0ba8c1151f44) | 5,877,100 | 3,254,644 | yes |
| 7 | `escrow.release_milestone` #1001 m1: invoice Completed, 3-way split with 0 stroop dust | [2a85ce07503b...](https://stellar.expert/explorer/testnet/tx/2a85ce07503be21124cb1f1fc59db722fa31649386f854363d3ed3552fad0d45) | 6,014,106 | 3,251,246 | yes |
| 8 | Plain SAC `transfer` from an external wallet straight to invoice #1002's `W...` address | [6f826d97e48e...](https://stellar.expert/explorer/testnet/tx/6f826d97e48e617dfb98847249813195f9143b73da77fd107a07255be2236029) | 274,328 |  | no |
| 9 | `escrow.reconcile_direct_muxed_deposit` #1002: permissionless memo-less reconciliation | [e353524c94ea...](https://stellar.expert/explorer/testnet/tx/e353524c94ea1336b64ca186dd20510dc3d9816c6dcbd982a5c1f22efa5e2c9e) | 4,576,048 |  | no |
| 10 | `escrow.deposit_for_invoice` #1003: funded and left open for live release testing | [8a5e3f87957f...](https://stellar.expert/explorer/testnet/tx/8a5e3f87957fbab1a33eda4a35722c0105d2b86d605c94583c2eab55809d25a5) | 8,652,468 | 3,291,091 | yes |
| 11 | `passkey-account.verify_assertion_preview` on the RP-ID-pinned demo payer: a `waybill.local` assertion verifies; the same key signing for `waybill-login.evil` is rejected with `RpIdMismatch` (#26) | [73557639ddc5...](https://stellar.expert/explorer/testnet/tx/73557639ddc5720ce666a3ca78809e6530e3d22ed461045b2c25cafb9f7e6ed2) | 3,754,536 |  | no |
| 12 | `escrow.deposit_for_invoice` #1026: live Testnet **USDC** stablecoin (`2.6760949 USDC` for `2.50 EUR`) paid to `WAES...EALF4S`, passkey-signed | [8cd5f35285d7...](https://stellar.expert/explorer/testnet/tx/8cd5f35285d795c86af4c765623553a0679770990a0b7e1e0683e1321ede5241) | 8,641,746 | 3,297,269 | yes |
| 13 | `escrow.release_milestone` #1026 m1: live **USDC** stablecoin invoice `Completed`, 80/20 split (`2.6760949 = 2.6760949 USDC`, 0 stroop dust) | [e1105c189b6c...](https://stellar.expert/explorer/testnet/tx/e1105c189b6cd09f1938fead81fe0cdf03af004acadb7b62de2ac3cec04e4451) | 5,886,687 | 3,270,486 | yes |

In tx 6 the fee-bump fee source is `GBS4...XA2M` (sponsor), the inner source is the relayer `GDSO...KEJ3`, and the passkey account's XLM balance did not change. Tx 7 paid out exactly the funded 2,403,854,309 stroops. Both demo accounts store `rp_id_hash = sha256("waybill.local") = ba8a3675...4ce8`, and the deploy script checks that `predict_address(credential_id, public_key)` equals the deployed account. After deployment the escrow holds invoice #1001 (Completed, 2 receipts), #1002 (Funded by direct transfer) and #1003 (Funded, ready for a live release in the app or at `/?invoice=1003`).

## Using the app

The header carries the **Plain | Technical** toggle, a **Live Stats** link and the network badges. Plain mode is the default; Technical mode shows protocol names (for example tab 1 reads "Biometric Passkey (WebAuthn ES256)" and "waybill-passkey-account implements CustomAccountInterface::__check_auth" instead of "FaceID / TouchID / Windows Hello" and "Your device approves every payout directly on-chain (no server holds your key)"). The layout works from 390 px phones up: below 768 px the header stacks into a brand row and an action row and the 4 tabs become a 2 x 2 grid; from 768 px the header is one 56 px row and the tabs one underlined row. No page scrolls sideways at 390 or 1440 px.

1. **Passkey Wallet.** Create a biometric or instant passkey; the account is deployed with 0 XLM user fee, pinned to the page's RP ID, and receives 300 Testnet XLM of settlement funds. **Sign & Verify On-Chain** shows a real assertion verified by the deployed account and its CPU cost.
2. **Issue & Fund Invoice.** The **Cross-Border Fee & FX Savings Calculator** prices an EUR or USD amount (presets 500, 2,500, 10,000) at live Reflector rates on three rails: International Bank Wire (SWIFT, 3 to 5 business days, $35 + 3.5% FX spread), Cross-Border Card / Processor (2 to 7 business days, 2.9% + $0.30 + 1.5% FX markup) and Waybill (about 5 seconds, $0.00 payer gas, 0% FX markup), with a "You keep +$X.XX more" callout and the XLM settlement preview. The wire and card figures are typical published retail benchmarks, not quotes. *Single Invoice*: build an invoice with milestones and splits, watch the live Reflector quote, create it, and pay its `W...` address with the demo payer or your own passkey. *Payroll Batch*: **Load 3-Contractor Payroll Preset** (Elena K. 10 EUR, Kenji T. 8 EUR, Maya R. 6 EUR, each 80% contractor / 20% tax reserve, one 100% Delivery milestone), check the live total obligation, then **Create Batch Invoices on Testnet** to get one invoice, `W...` address and Pay Link per contractor, plus **Download Batch CSV**.
3. **Milestones & Escrow.** The invoice list features the deployment's showcase invoices first (#1003 Website Rebuild Phase 2, #1001 Q4 Design Retainer, #1002 Brand Sprint), then other real invoices newest first, and opens with #1003 selected. Invoices created by the smoke test and browser QA runs (references starting with `Smoke` or `QA`) sit behind a **Show automated test runs (N)** switch, off by default; one click lists them all. The **Tax & Split Summary** card totals every funded invoice from on-chain receipts: Total Billed (USD at locked FX), Total Settled, Routed to Contractor Accounts, Reserved in Tax Vaults, Studio / Ops Share, Held in Escrow, and a **0 stroops stranded** badge for the invariant `settled = routed + held + refunded`, with **Export Tax & Split Summary CSV**. Approve each milestone with a passkey; the API wraps the transaction in a `FeeBumpTransaction`. **Export Bookkeeping CSV** (`Date,InvoiceId,Reference,Status,Currency,InvoiceAmount,SettlementAsset,LockedFxRate,FundedStroops,ReleasedStroops,MuxedAddress,TxHash`), download receipts as JSON or CSV, print a receipt (`@media print` hides the app chrome), **Share Verified Receipt**, or **Download Offline Recovery HTML**.
4. **On-Chain Proofs.** Contracts, proof transactions, RP ID pinning, TTL horizon, the offline refund exit (download or open `/recovery`) and the Testnet vs Mainnet scope table.

Every invoice card has **Copy Pay Link** and **Open Client Checkout**. The link `/?invoice=<id>` (for example [`/?invoice=1003`](http://127.0.0.1:8788/?invoice=1003)) opens a client-only checkout without the studio tabs: status, amount, live Reflector quote with the slippage guard, a QR code with a **No memo required (CAP-84)** callout, then the 69-character `W...` address in a full-width monospace bar with **Copy Address** (one line on desktop, two even lines on a phone), milestones and split recipients, then the next action: a Draft offers two payment options, then **Approve & Release Milestone with Passkey (0 XLM Fee)** while funded, and **Print Receipt** / **Download Bookkeeping CSV** once funds are released.

- **Passkey / Gasless Demo**: **Pay Gaslessly on Testnet (Demo Payer)** or **Pay with my Passkey (Gasless)**.
- **External Wallet (Varial / Freighter / SEP-0007)**: the exact live amount, the `W...` address, a QR code of the SEP-0007 URI, **Open in Stellar Wallet (SEP-0007)** and **Copy URI**. **Simulate External Wallet Transfer & Reconcile** lets judges without a wallet extension watch the server's Testnet external wallet send a plain memo-less SAC transfer to `W...`, followed by `reconcile_direct_muxed_deposit`. **Reconcile Already-Sent Deposit** locks a real external transfer into an invoice whose payer is bound (permissionless). For an unbound invoice the sending wallet must sign the reconcile itself, so nobody can claim someone else's deposit.

### Offline refund exit

Open `recovery/waybill-refund-exit.html` straight from disk, or fetch it from a running server at `/recovery` (`/recovery?download=1` saves it). It is prefilled with the deployed escrow `CAES...ERA2` and invoices #1001 to #1003, self-checks its offline `W...` encoder against the recorded addresses, and generates commands such as:

```bash
stellar contract invoke --id CAESAZO2UZZLI77LXGFRPQKU53BKDAP5DL4VNCNORJWOL2XRBTVMERA2 --source-account rescuer \
  --rpc-url https://soroban-testnet.stellar.org --network-passphrase "Test SDF Network ; September 2015" \
  --send=yes -- refund_expired --invoice_id 1003
```

`refund_expired` is permissionless after `expiry_ts` and always pays the invoice's bound payer. Before expiry it fails with `InvoiceNotExpired` (#21). Paste the `get_invoice` output into the page to see the refundable amount and when the refund unlocks.

### Verified receipts, live stats and the Testnet heartbeat

- **`/?receipt=<id>`** (for example [`/?receipt=1001`](http://127.0.0.1:8788/?receipt=1001)) is a frozen receipt for a Funded, Partially Released or Completed invoice. It shows the canonical SHA-256 receipt fingerprint over the network, escrow contract, invoice id, `W...` address, amounts, locked Reflector FX rate, funded, released and refunded stroops, split lines and every milestone receipt, with Stellar Expert links. **Verify SHA-256 in Browser** re-reads `get_invoice` and `get_receipts`, derives the `W...` address locally, rebuilds the canonical JSON and hashes it with `crypto.subtle.digest`, so **RECEIPT INTEGRITY VERIFIED** does not depend on trusting the server.
- **`/?view=stats`** (the **Live Stats** header link) shows cumulative on-chain stats from `waybill-escrow.get_stats` and `waybill-account-factory`: passkey accounts, invoices, funded and completed counts, total USD settled, milestones released, direct reconciliations, **0 stroops stranded** per asset (tracked balance equals what every invoice still holds), the TTL horizon and the live Reflector EURC / USDC / XLM prices with their SHA-256 fingerprint. **Verify Stats SHA-256** recomputes the snapshot, Reflector and heartbeat fingerprints in the browser; **Run Live Check Now** adds a server run.
- **`pnpm heartbeat`** (`node scripts/run-live-heartbeat.mjs --runs 15`) runs 15 consecutive read-only checks (Reflector prices and staleness, the USDC depeg guard, `get_stats`, invoices #1001 and #1003, and a live `secp256r1` WebAuthn verification), fingerprints each run with SHA-256 and appends them to `deployments/live-runs.json`. The stats page lists every run with its verified fingerprint. 0 XLM is spent.

### Telegram bot

`POST /api/telegram/webhook` turns Waybill into a read-only Telegram bot backed by the same live service as the web app:

| Command | Reply |
| --- | --- |
| `/start`, `/help` | What Waybill does and the command list |
| `/quote <amount> <EUR\|USD> [XLM\|USDC]` | Live Reflector quote, for example `/quote 250 EUR XLM` |
| `/invoice <id>` | Live status, amounts, milestones, split and the `W...` address, for example `/invoice 1003` |
| `/stats` | Cumulative on-chain stats, the stranded-stroops invariant and the heartbeat summary |
| `/proofs` | The recorded proof transactions with Stellar Expert links |

Both settings are optional (`.env.example`). With `WAYBILL_TELEGRAM_BOT_TOKEN` set, replies go out through the Bot API `sendMessage` method; without it the endpoint returns the reply text in its JSON answer, which is how the tests and local checks use it. With `WAYBILL_TELEGRAM_WEBHOOK_SECRET` set, every update must carry the same value in `X-Telegram-Bot-Api-Secret-Token` (constant-time comparison, 401 otherwise); pass it as `secret_token` when you call `setWebhook`. Updates are Zod-validated, replies are capped at Telegram's 4,096 characters, the bot token is redacted from logs, and the webhook has its own rate limit (120 per minute per IP).

## API additions

| Route | Purpose |
| --- | --- |
| `POST /api/invoices/:id/reconcile` | Body `{ "mode": "simulate-external" \| "already-sent", "payer"?: "G...\|C..." }` (Zod validated). Draft invoices only (409 otherwise); `AmountTooLow` (#22) and other contract errors return 422. |
| `GET /recovery` | The offline refund exit page, served with the page's own `default-src 'none'` CSP as the header. |
| `GET /api/invoices/:id/receipt` | Canonical receipt JSON and its SHA-256 fingerprint. |
| `GET /api/stats` | Live stats snapshot, its SHA-256, and the heartbeat run log from `deployments/live-runs.json` plus this server's runs. |
| `POST /api/stats/check` | One live read-only heartbeat run (rate limited, 0 XLM). |
| `POST /api/telegram/webhook` | Telegram bot updates (see above). |
| `GET /api/state`, `GET /api/invoices` | Live snapshot and invoice list behind a 15-second in-memory stale-while-revalidate cache. Concurrent refreshes share one RPC read, every mutating route drops the cache, `?fresh=1` bypasses it, and `X-Waybill-Cache: HIT \| STALE \| MISS` reports what happened. The cache is warmed at startup. |
| `GET /api/webhooks/events` | The latest 50 signed invoice webhooks, the header name and a one-way key fingerprint. |
| `POST /api/webhooks/verify` | Body `{ "payloadJson", "signatureHeader" }`, answers `{ "valid": true \| false }` (constant-time `timingSafeEqual`). |
| `POST /api/webhooks/test` | Emits a synthetic signed `invoice.funded` event without submitting a transaction. |
| `GET /llms.txt`, `GET /.well-known/waybill.json` | Agent and integrator discovery: contracts, routes, webhook spec, Telegram bot, CLI commands and the 11 proof transactions, with URLs built from the live `https://` origin. |

### Signed webhooks

Successful mutations emit `invoice.created`, `invoice.funded`, `milestone.released`, `invoice.completed`, `invoice.refunded` and `invoice.reconciled`. Each event is `{ id, eventType, timestamp, invoiceId, summary, payloadJson, signatureHeader }`, where `signatureHeader` is `sha256=<hex HMAC-SHA256 of the raw payloadJson bytes>`, the value a receiver gets in `X-Waybill-Signature-256`. The key is `WAYBILL_WEBHOOK_SECRET` (at least 32 characters) or a random 32-byte key per process; only a SHA-256 key fingerprint is published. The **Signed Webhooks** card on tab 4 emits a test event, verifies it (VALID) and flips 1 byte of the payload to show the check fail (INVALID).

```js
import { createHmac, timingSafeEqual } from "node:crypto";
const expected = Buffer.from(createHmac("sha256", secret).update(rawBody).digest("hex"));
const given = Buffer.from(req.get("X-Waybill-Signature-256").replace(/^sha256=/, ""));
const valid = given.length === expected.length && timingSafeEqual(given, expected);
```

`POST /api/invoices/:id/fund-demo` checks the demo payer's live XLM balance first. When it holds less than the quote plus 50 XLM, the sponsor tops it up to the quote plus 500 XLM, and the sponsor itself is refilled with a Friendbot merge before a top-up would take it below 1,000 XLM (Testnet only). Upstream errors from RPC or Horizon are always returned as readable text with code `UpstreamError`, never as `[object Object]`.

## Honest scope

| Area | Testnet today | Not done |
| --- | --- | --- |
| Contracts | Deployed and exercised on Testnet | No Mainnet deployment, no external audit |
| Settlement | XLM end to end; USDC SAC registered, quoted and unit-tested | Live USDC funding needs Testnet USDC in the payer account; the demo can only top up XLM |
| Demo payer | Server-held Testnet passkey so anyone can pay without a wallet; `fund-demo` tops it up from the sponsor automatically | Would not exist in production |
| Direct transfers | Reconciled from the escrow's unallocated balance | The contract cannot see the muxed id of a past transfer; see `SECURITY.md` |
| External wallets | SEP-0007 URI to the `W...` address, plus a server-held Testnet wallet that simulates the transfer | A wallet must support CAP-84 muxed contract destinations (a SAC transfer to `W...`) to pay the URI directly |
| Biometric passkeys | Real WebAuthn; needs `localhost` or an https domain as relying party | IP-address origins (such as 127.0.0.1) cannot use platform passkeys, so the app offers the instant P-256 key there |

## Repository layout

```text
contracts/   waybill-types, waybill-fx-guard, waybill-passkey-account, waybill-account-factory, waybill-escrow
packages/    sdk (@waybill/sdk), cli (@waybill/cli)
apps/        api (Express relayer, Telegram webhook, static host), web (React 19, Vite, Tailwind 4)
scripts/     deploy-testnet.mjs, extend-ttl.mjs, smoke-test.mjs, run-live-heartbeat.mjs, check-hygiene.mjs, build-recovery.mjs
recovery/    waybill-refund-exit.html (generated, committed, works offline)
tests/e2e/   waybill.e2e.test.mjs (pnpm test:e2e)
deployments/ testnet.json, live-runs.json (heartbeat log)
```

See `ARCHITECTURE.md`, `SECURITY.md`, `AUDIT_REPORT.md` and `DIFFICULTIES.md` (engineering problems we hit on Testnet and how they were fixed) for details. License: MIT.

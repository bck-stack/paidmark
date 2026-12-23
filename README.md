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

- **Passkey smart account.** A user creates a passkey with FaceID, TouchID or Windows Hello (WebAuthn ES256), or an instant WebCrypto P-256 key when no biometric authenticator exists. The sponsor relayer deploys the account through the factory in one fee-bumped transaction. The contract verifies the full W3C assertion on-chain: User Present flag, `webauthn.get` type, challenge bound to the Soroban authorization payload, then `secp256r1_verify` over `SHA-256(authenticatorData || SHA-256(clientDataJSON))`. An account can pin its relying party: with `rp_id_hash = SHA-256(rpId)` set, an assertion made for any other origin fails with `RpIdMismatch` (#26) even when its signature is valid. The factory derives each account address from a salt over `credential_id`, `public_key`, `rp_id_hash` and `guardian` (length-prefixed, with `None` / `Some` tags), so nobody can squat a user's address with another key, a malicious guardian or a phishing RP ID; the API also refuses (409) to hand back an existing account whose guardian or RP ID differs. An optional CAP-71 recovery guardian (on by default in the web app) can swap a lost passkey for a new one on the same `C...` address through `delegate_auth`. The guardian can only invoke `rotate_passkey` (direct transfers from the guardian fail with `Error(Auth, InvalidAction)`). Because key rotation grants future signing power, Testnet demo accounts use the API sponsor + per-account recovery code for convenience, while production deployments should use an independent multisig or hardware guardian.
- **One contract, one address per invoice.** On the current deployment (`deployments/testnet.json`), invoice `1001` on escrow `CCF2...ONEK` is paid at `WCF2...D5FGVQ` and invoice `1003` at `WCF2...D5MHXQ`; `pnpm waybill address <id>` derives the address for any id from the deployment file, so it stays right after a redeploy. `deposit_for_invoice` reads the invoice id from the address itself. A plain SAC `transfer` from any wallet to the `W...` address can be locked into the invoice afterwards with `reconcile_direct_muxed_deposit(invoice_id, payer, tx_ref)`. Only the escrow arbiter (the API sponsor on Testnet) may call it: it first verifies the CAP-67 `transfer` event (`from`, `to`, `to_muxed_id == invoice_id`, `amount`) and passes that transaction's hash as `tx_ref`, which the contract accepts once (`TxAlreadyReconciled` #28). A permissionless reconcile would let someone lock another payer's deposit into an invoice bound to themselves and cancel it. The client checkout builds a SEP-0007 `web+stellar:pay?destination=W...&amount=...` URI (QR code and deep link, never a memo) for external wallets such as Varial (formerly Freighter).
- **FX lock and milestone escrow.** At creation the escrow records a Reflector quote. At funding it re-quotes live, rejects moves beyond the invoice's slippage guard (default 150 bps), rejects stale prices (older than 900 s) and prices dated more than 60 s in the future (`MAX_FUTURE_SKEW_SECS`, `FuturePriceTimestamp` #27), rejects USDC or USDT outside the $0.98 to $1.02 band, and locks the amount and rate. Each milestone release splits atomically across up to 5 recipients; the last milestone takes the exact remainder and the last recipient absorbs rounding, so 0 stroops are ever stranded. Unreleased funds go back to the payer after expiry (permissionless) or on creator cancellation (`cancel_invoice`, also a button in tab 3 for invoices created in that browser, which holds the invoice's `cancelCode`).
- **Contractor protection.** The lead contractor (first split recipient) can mark a milestone delivered (`mark_milestone_delivered`). The client then has a 7-day review window to `dispute_milestone`; without a dispute anyone can call `claim_milestone_after_review`, which pays the milestone out with the same 0-dust split. While a delivered milestone is in review or disputed, `refund_expired` and `cancel_invoice` fail with `MilestonePendingReview` (#29) or `MilestoneDisputed` (#30), so a client cannot take delivered work and reclaim the money. Disputes are settled by the escrow arbiter with `resolve_dispute` within 14 days (`DISPUTE_TIMEOUT_SECS`); if the arbiter stays silent longer, the dispute stops blocking `refund_expired`, so the payer can recover unreleased funds after expiry and no escrow is ever locked forever. Tab 3 shows the review state with **Mark delivered**, **Dispute** and **Claim after review** buttons, and `GET /api/invoices/:id` returns it as `milestoneReview`.
- **Offline refund exit.** `recovery/waybill-refund-exit.html` is one self-contained file (0 external scripts, 0 stylesheets, 0 CDNs, `default-src 'none'` CSP). Opened from disk, it derives any invoice's `W...` address with an inlined CRC16-XModem StrKey encoder and prints the `stellar contract invoke` commands for `get_invoice` and the permissionless `refund_expired`, so a payer can reclaim unreleased escrow without Waybill's API or UI.
- **Verifiable numbers.** Every Funded, Partially Released or Completed invoice has a frozen receipt at `/?receipt=<id>` with a canonical SHA-256 fingerprint that the browser recomputes with `crypto.subtle`. `/?view=stats` shows cumulative on-chain totals, the 0-stroops-stranded invariant and a live Testnet heartbeat log (15 recorded read-only runs, each with its own SHA-256 fingerprint).
- **Two reading levels.** A `Plain | Technical` toggle in the header (persisted, and mirrored in `?mode=plain|technical`) switches the copy between freelancer language ("Sign in with FaceID") and protocol language ("CAP-51 WebAuthn secp256r1").
- **Telegram bot and Mini App.** An optional read-only bot answers `/start`, `/help`, `/quote`, `/invoice`, `/stats` and `/proofs` from the same live service with HTML cards and inline buttons (0 XLM spent). Callback buttons refresh quotes, invoices and stats in the chat; anything that moves funds opens the Waybill Mini App on the exact checkout, receipt, stats or tab view, with a self-hosted bridge and no telegram.org script.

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
pnpm test                          # Vitest: sdk 120, cli 9, api 192 (321 tests)
pnpm test:e2e                      # 17 tests: built API on an ephemeral port vs live Testnet, read-only, 0 XLM
cargo test --workspace             # Rust unit and integration tests (131); 452 tests in total with Vitest
stellar contract build             # 4 Soroban Wasm files
pnpm smoke                         # live Testnet API smoke test, 34 checks (starts the API on a free port; see below)
pnpm heartbeat                     # 15 read-only live checks appended to deployments/live-runs.json
pnpm hygiene                       # repo hygiene gate, including the 0-CDN recovery page audit
pnpm build:recovery                # regenerate recovery/waybill-refund-exit.html only
pnpm waybill status                # CLI, see below
pnpm deploy:testnet                # redeploy everything and re-record proofs
pnpm extend:ttl                    # extend code, instance and invoice TTLs (default +700,000 ledgers)
```

`pnpm smoke` needs no secrets. In a fresh clone without `.env` the API runs an ephemeral sponsor, which is not the deployed escrow arbiter, so it cannot sign `reconcile_direct_muxed_deposit`. The smoke test detects this and runs 31 live checks plus a live arbiter-guard check (reconcile answers 409 `ArbiterNotManaged`, and a draft cancels only with its `cancelCode`), and reports the 3 arbiter-signed checks as SKIP: 32 passed, 0 failed, 3 skipped. With the deployer's `.env` (the sponsor is the arbiter) all 34/34 checks run end to end.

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
WCF27YO247KCHH3NYWGF6MBRJU46Q7GR2ZEWUFYSRTLJXW4EOOMHOAAAAAAAAAAD5MHXQ

$ pnpm waybill verify-passkey
on-chain secp256r1_verify (waybill-account-factory.verify_assertion, RP ID waybill.local pinned): true  cpu 3754611
wrong-origin assertion (rpId waybill-login.evil, same key): rejected with RpIdMismatch
```

Also `pnpm waybill invoice <id>` for live invoice, milestone and receipt data. Output above is from a real run; prices move.

## Live Testnet deployment

| Contract | Contract id | Wasm |
| --- | --- | --- |
| `waybill-fx-guard` | [`CDDRUCXMVFNF7MLNQOWSFT54JZNQUI4PVHWEMCBXP76DOHWT43SIEYVP`](https://stellar.expert/explorer/testnet/contract/CDDRUCXMVFNF7MLNQOWSFT54JZNQUI4PVHWEMCBXP76DOHWT43SIEYVP) | 12,658 B |
| `waybill-account-factory` | [`CC7DAPMMEDT63IXJ22QFB5RTDOPM5RRIMUQWDXM3PJJHU5JSR254RVE3`](https://stellar.expert/explorer/testnet/contract/CC7DAPMMEDT63IXJ22QFB5RTDOPM5RRIMUQWDXM3PJJHU5JSR254RVE3) | 10,215 B |
| `waybill-escrow` | [`CCF27YO247KCHH3NYWGF6MBRJU46Q7GR2ZEWUFYSRTLJXW4EOOMHONEK`](https://stellar.expert/explorer/testnet/contract/CCF27YO247KCHH3NYWGF6MBRJU46Q7GR2ZEWUFYSRTLJXW4EOOMHONEK) | 37,229 B |
| `waybill-passkey-account` | one instance per user, deployed by the factory (Wasm `428d41be...1a9c`) | 13,772 B |

All 4 deployed Wasm hashes match `stellar contract build` byte-for-byte, including the Round-3 hardened escrow (arbiter-only reconcile with single-use `tx_ref`, 7-day contractor review/dispute window, 14-day arbiter dispute timeout) and 4-parameter factory salt (`credential_id || public_key || rp_id_hash || guardian`). `scripts/extend-ttl.mjs` extended all 4 code entries, the 3 contract instances, all 3 demo/recovery passkey accounts and the demo invoices to ledger 7,092,259 or later (about 1 February 2027).

References: Reflector oracle `CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63`, native XLM SAC `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`, Testnet USDC SAC `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`.

### Proof transactions

Recorded by `scripts/deploy-testnet.mjs` and `scripts/prove-usdc-invoice.mjs` in `deployments/testnet.json`. CPU is the enforcing-mode simulation of the submitted transaction; `__check_auth` is the difference between the enforcing pass (with the passkey signature) and the recording pass (without), so it approximates the cost of WebAuthn verification.

| # | What it proves | Tx | CPU instructions | `__check_auth` | Fee bump |
| --- | --- | --- | --- | --- | --- |
| 1 | `fx-guard.quote_settlement`: 25 EUR to XLM from live Reflector EURC and XLM | [61aa6bce53a1...](https://stellar.expert/explorer/testnet/tx/61aa6bce53a1cd9c32f42d2f31e16d5906f1d03fdddd8bbfc2084d09456e93ed) | 3,067,544 |  | no |
| 2 | `account-factory.deploy_passkey_account`: demo payer passkey account, pinned to RP ID `waybill.local` | [151dbd1ed9b9...](https://stellar.expert/explorer/testnet/tx/151dbd1ed9b939994c747d281c58d0d6247f11c9312ba88258cda75e03286d1f) | 1,623,411 |  | yes |
| 3 | `account-factory.deploy_passkey_account`: contractor passkey account, pinned to RP ID `waybill.local` | [99fd60fc21ff...](https://stellar.expert/explorer/testnet/tx/99fd60fc21ff8af9ea761d512b13bf05426c777e9c7371e1681a3fe085ebe451) | 1,620,759 |  | yes |
| 4 | `escrow.create_invoice` #1001: 25 EUR, milestones 50/50, split 80/15/5 | [b69d3b534dc1...](https://stellar.expert/explorer/testnet/tx/b69d3b534dc1cb2d214d898427d72afa5e43e4fc1969fad18313cdff3362ead0) | 4,224,500 |  | no |
| 5 | `escrow.deposit_for_invoice` #1001: XLM to `WCF2...D5FGVQ`, no memo, passkey-signed | [60172e2f09b3...](https://stellar.expert/explorer/testnet/tx/60172e2f09b3a66fea3810dc61981fc20650bb3688a0b5f1bf1c02c532918b35) | 8,678,817 | 3,284,517 | yes |
| 6 | `escrow.release_milestone` #1001 m0: WebAuthn `secp256r1` `__check_auth`, gasless `FeeBumpTransaction` | [d26183aed45e...](https://stellar.expert/explorer/testnet/tx/d26183aed45e1a23d73ee7c5bc261aff4648010d142d01e3be6add4b0790b1f7) | 6,101,383 | 3,241,750 | yes |
| 7 | `escrow.release_milestone` #1001 m1: invoice Completed, 3-way split with 0 stroop dust | [e8563b582a5c...](https://stellar.expert/explorer/testnet/tx/e8563b582a5c55ba1a1b1d2e26bac02527614970696af0ddd798c09d011845bc) | 6,239,783 | 3,238,930 | yes |
| 8 | Plain SAC `transfer` from an external wallet straight to invoice #1002's `W...` address | [fedcabfc7700...](https://stellar.expert/explorer/testnet/tx/fedcabfc77000693ef3b0618dd1ea945a7ef531802c4e37793ba5d8bb10071ef) | 274,328 |  | no |
| 9 | `escrow.reconcile_direct_muxed_deposit` #1002: arbiter-signed memo-less reconciliation with Proof #8 tx hash as single-use `tx_ref` | [4a00f0338f81...](https://stellar.expert/explorer/testnet/tx/4a00f0338f811f430b0716f03078beb9a1de394c80c316cf08c970507e0144ca) | 5,686,763 |  | no |
| 10 | `escrow.deposit_for_invoice` #1003: funded and left open for live release testing | [dfd88475c330...](https://stellar.expert/explorer/testnet/tx/dfd88475c330b8e884c154d863b698258ffa84c07acd793262de1b7699ecd6fd) | 8,717,568 | 3,284,363 | yes |
| 11 | `passkey-account.verify_assertion_preview` on the RP-ID-pinned demo payer: `waybill.local` verifies; `waybill-login.evil` rejected with `RpIdMismatch` (#26) | [b4b0f262814d...](https://stellar.expert/explorer/testnet/tx/b4b0f262814d3c5a4db2690416103587c3eb2d884b4b89aacb54d76d68609dcf) | 3,754,611 |  | no |
| 12 | `escrow.deposit_for_invoice` #1004: live Testnet **USDC** stablecoin (`2.50 EUR` in Circle USDC) paid to `WCF2...D5TUAQ`, passkey-signed | [f9a3353003a0...](https://stellar.expert/explorer/testnet/tx/f9a3353003a0e557129c254605314c74e77b2e22a821998adb985be823cc1179) | 8,712,914 | 3,288,339 | yes |
| 13 | `escrow.release_milestone` #1004 m1: live **USDC** stablecoin invoice `Completed`, 80/20 split to passkey contractor + studio with 0 stroop dust | [dc5ca1aa5366...](https://stellar.expert/explorer/testnet/tx/dc5ca1aa536627ea995181237dd9701c70685d8b757c85d06943e39a84feb111) | 6,114,356 | 3,258,950 | yes |
| 14 | `passkey-account.rotate_passkey` on `CAJS...3F6P`: live **CAP-71** guardian recovery via `delegate_auth` (`ADDRESS_WITH_DELEGATES`), same `C...` address; guardian SAC transfer rejected | [617001ac4611...](https://stellar.expert/explorer/testnet/tx/617001ac46111095e18de6e5ab25ecdc27897f7d5958495b9a2107b17b0409b3) | 2,013,696 |  | yes |

In tx 6 the fee-bump fee source is `GBS4...XA2M` (sponsor), the inner source is the relayer `GCTE...NCJO`, and the passkey account's XLM balance did not change. Tx 7 paid out exactly the funded stroops with 0 dust. Both demo accounts store `rp_id_hash = sha256("waybill.local") = ba8a3675...4ce8`, and the deploy script checks that `predict_address(credential_id, public_key, guardian, rp_id_hash)` equals the deployed account and that a different guardian predicts a different address. After deployment the escrow holds invoice #1001 (Completed, 2 receipts), #1002 (Funded by direct transfer), #1003 (Funded, ready for a live release in the app or at `/?invoice=1003`), and #1004 (Completed live USDC invoice).

## Using the app

The header carries the **Plain | Technical** toggle, a **Live Stats** link and the network badges. Plain mode is the default; Technical mode shows protocol names (for example tab 1 reads "Biometric Passkey (WebAuthn ES256)" and "waybill-passkey-account implements CustomAccountInterface::__check_auth" instead of "FaceID / TouchID / Windows Hello" and "Your device approves every payout directly on-chain (no server holds your key)"). The layout works from 390 px phones up: below 768 px the header stacks into a brand row and an action row and the 4 tabs become a 2 x 2 grid; from 768 px the header is one 56 px row and the tabs one underlined row. No page scrolls sideways at 390 or 1440 px.

1. **Passkey Wallet.** Create a biometric or instant passkey; the account is deployed with 0 XLM user fee, pinned to the page's RP ID, and receives 300 Testnet XLM of settlement funds. **Attach CAP-71 Recovery Guardian (recover if device is lost)** is checked by default: the API sponsor becomes the account's guardian and the deploy response returns a recovery code, kept in the browser and shown with a copy button. **Sign & Verify On-Chain** shows a real assertion verified by the deployed account and its CPU cost. The card reads the account's live `get_signer` (active credential id, rotation count, pinned RP ID, guardian). **Lost Device? Recover Account (CAP-71 Guardian Rotation)** makes a fresh WebCrypto P-256 key, calls `POST /api/passkey/rotate` and shows the Testnet tx, the new and old credential ids and the unchanged `C...` address. After a rotation only the new key verifies on that account (checked live by `pnpm smoke`).
2. **Issue & Fund Invoice.** The **Cross-Border Fee & FX Savings Calculator** prices an EUR or USD amount (presets 500, 2,500, 10,000) at live Reflector rates on three rails: International Bank Wire (SWIFT, 3 to 5 business days, $35 + 3.5% FX spread), Cross-Border Card / Processor (2 to 7 business days, 2.9% + $0.30 + 1.5% FX markup) and Waybill (about 5 seconds, $0.00 payer gas, 0% FX markup), with a "You keep +$X.XX more" callout and the XLM settlement preview. The wire and card figures are typical published retail benchmarks, not quotes. *Single Invoice*: build an invoice with milestones and splits, watch the live Reflector quote, create it, and pay its `W...` address with the demo payer or your own passkey. **EUR -> USDC demo** fills in a 10 EUR invoice settled in Circle Testnet USDC; **Pay Gaslessly on Testnet (Demo Payer)** then funds it live, buying the payer's missing USDC on the SDEX first (up to 25 USDC per invoice) and showing that top-up transaction. *Payroll Batch*: **Load 3-Contractor Payroll Preset** (Elena K. 10 EUR, Kenji T. 8 EUR, Maya R. 6 EUR, each 80% contractor / 20% tax reserve, one 100% Delivery milestone), check the live total obligation, then **Create Batch Invoices on Testnet** to get one invoice, `W...` address and Pay Link per contractor, plus **Download Batch CSV**.
3. **Milestones & Escrow.** The invoice list features the deployment's showcase invoices first (#1003 Website Rebuild Phase 2, #1001 Q4 Design Retainer, #1002 Brand Sprint), then other real invoices newest first, and opens with #1003 selected. Invoices created by the smoke test and browser QA runs (references starting with `Smoke` or `QA`) sit behind a **Show automated test runs (N)** switch, off by default; one click lists them all. The **Tax & Split Summary** card totals every funded invoice from on-chain receipts: Total Billed (USD at locked FX), Total Settled, Routed to Contractor Accounts, Reserved in Tax Vaults, Studio / Ops Share, Held in Escrow, and a **0 stroops stranded** badge for the invariant `settled = routed + held + refunded`, with **Export Tax & Split Summary CSV**. Approve each milestone with a passkey; the API wraps the transaction in a `FeeBumpTransaction`. Open invoices created through the API show **Cancel draft invoice** or **Cancel unreleased invoice** (with a confirmation step), which calls `POST /api/invoices/:id/cancel` (`waybill-escrow.cancel_invoice`) and refunds unreleased escrow to the payer. **Export Bookkeeping CSV** (`Date,InvoiceId,Reference,Status,Currency,InvoiceAmount,SettlementAsset,LockedFxRate,FundedStroops,ReleasedStroops,MuxedAddress,TxHash`), download receipts as JSON or CSV, print a receipt (`@media print` hides the app chrome), **Share Verified Receipt**, or **Download Offline Recovery HTML**.
4. **On-Chain Proofs.** Contracts, proof transactions, RP ID pinning, TTL horizon, the offline refund exit (download or open `/recovery`) and the Testnet vs Mainnet scope table.

Every invoice card has **Copy Pay Link** and **Open Client Checkout**. The link `/?invoice=<id>` (for example [`/?invoice=1003`](http://127.0.0.1:8788/?invoice=1003)) opens a client-only checkout without the studio tabs: status, amount, live Reflector quote with the slippage guard, a QR code with a **No memo required (CAP-84)** callout, then the 69-character `W...` address in a full-width monospace bar with **Copy Address** (one line on desktop, two even lines on a phone), milestones and split recipients, then the next action: a Draft offers two payment options, then **Approve & Release Milestone with Passkey (0 XLM Fee)** while funded, and **Print Receipt** / **Download Bookkeeping CSV** once funds are released. When the invoice is already `Completed` or `Refunded` (for example after an earlier visitor released every milestone of #1003), a banner offers **Open a fresh live demo invoice ->**, which creates a 25 EUR invoice, funds it from the demo payer passkey and opens its checkout, so there is always a milestone left to approve.

#1003 is a showcase invoice funded and signed with the Testnet demo payer passkey (a server-held software P-256 key), so judges without a wallet can test gasless approval immediately; the checkout says so in a short note. To pay with your own real browser biometric passkey, create one in tab 1 (Passkey Wallet), then create and fund an invoice with it in tab 2. Completed demo invoices automatically offer **Open a fresh live demo invoice ->**.

- **Passkey / Gasless Demo**: **Pay Gaslessly on Testnet (Demo Payer)** or **Pay with my Passkey (Gasless)**.
- **External Wallet (Varial / Freighter / SEP-0007)**: the exact live amount, the `W...` address, a QR code of the SEP-0007 URI, **Open in Stellar Wallet (SEP-0007)** and **Copy URI**. **Simulate External Wallet Transfer & Reconcile** lets judges without a wallet extension watch the server's Testnet external wallet send a plain memo-less SAC transfer to `W...`, followed by `reconcile_direct_muxed_deposit`. **Reconcile Already-Sent Deposit** locks a real external transfer into an invoice whose payer is bound. Every reconcile is signed by the escrow arbiter (the API sponsor), and only after the API finds the payer's `transfer` events to this invoice's `W...` address (`to_muxed_id` equal to the invoice id) covering the live quote; it passes the transfer's tx hash as `tx_ref`, so the same transfer can never fund a second invoice.

### Offline refund exit

Open `recovery/waybill-refund-exit.html` straight from disk, or fetch it from a running server at `/recovery` (`/recovery?download=1` saves it). It is prefilled with the deployed escrow `CCF2...ONEK` and invoices #1001 to #1003, self-checks its offline `W...` encoder against the recorded addresses, and generates commands such as:

```bash
stellar contract invoke --id CCF27YO247KCHH3NYWGF6MBRJU46Q7GR2ZEWUFYSRTLJXW4EOOMHONEK --source-account rescuer \
  --rpc-url https://soroban-testnet.stellar.org --network-passphrase "Test SDF Network ; September 2015" \
  --send=yes -- refund_expired --invoice_id 1003
```

`refund_expired` is permissionless after `expiry_ts` and always pays the invoice's bound payer. Before expiry it fails with `InvoiceNotExpired` (#21); while a milestone the contractor marked delivered is in review or disputed it fails with `MilestonePendingReview` (#29) or `MilestoneDisputed` (#30). A dispute blocks it for at most 14 days: if the escrow arbiter has not called `resolve_dispute` by then, the refund works again. Paste the `get_invoice` output into the page to see the refundable amount and when the refund unlocks.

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

Replies are HTML cards (`parse_mode: "HTML"`, link previews off). Every on-chain string (references, milestone labels, proof titles) is escaped (`&`, `<`, `>`, `"`), and only `<b>`, `<i>`, `<code>` and `<a>` tags are used. Each card carries an inline keyboard:

| Card | Buttons |
| --- | --- |
| `/start` | `Open Waybill App` (`/?tg=1`); `Pay Demo Invoice #1003` (`/?invoice=1003&tg=1`), `Verify Receipt #1001` (`/?receipt=1001&tg=1`); callbacks `250 EUR -> XLM`, `250 EUR -> USDC`, `Live Stats` |
| `/help` | `Open Waybill App`; the same quick callbacks plus `Proofs` |
| `/quote` | `Create Invoice in Waybill` (`/?tg=1&tab=invoice`); `Switch to USDC` or `Switch to XLM` (callback) |
| `/invoice <id>` | Draft, Funded or Partially Released: `Open Invoice #<id> Checkout` (`/?invoice=<id>&tg=1`). Completed: `Open Verified Receipt #<id>` (`/?receipt=<id>&tg=1`) and `Open Checkout`. Always `Refresh #<id>` (callback) |
| `/stats` | `Open Live Stats & Savings` (`/?view=stats&tg=1`), `Refresh Stats` (callback) |
| `/proofs` | `Open Proof Ledger` (`/?tg=1&tab=audit`) |

Callback data is `cb:quote:<amount>:<EUR|USD>:<XLM|USDC>`, `cb:invoice:<id>`, `cb:stats`, `cb:proofs` or `cb:help` (at most 64 bytes). A `callback_query` update is answered with `answerCallbackQuery` first (best effort, token scrubbed from any error), then the same read-only handler runs and its card is sent to the chat. Unknown callback data gets a short notice and runs nothing. The bot never signs or submits a transaction: paying, releasing a milestone and deploying or rotating a passkey happen in the Mini App with the normal passkey flow.

`web_app` buttons point at `WAYBILL_PUBLIC_ORIGIN` when set, otherwise at the origin the webhook request arrived on (https behind Render). Telegram only accepts `https://` Mini App URLs, so with an `http://` origin (local runs, tests) the `web_app` buttons are left out of `reply_markup`; the webhook JSON still lists every button under `buttons`. `GET /api/telegram/status` reports `miniAppSupported: true`, `callbackQueriesSupported: true`, the `menuButtonUrl` (`<origin>/?tg=1`, for BotFather or `setChatMenuButton`) and the deep links.

**Mini App.** `apps/web/src/telegramWebApp.ts` is a zero-dependency bridge; Waybill does not load `telegram-web-app.js`. It detects Telegram (`window.Telegram.WebApp`, `window.TelegramWebviewProxy`, `?tg=1` or Telegram's `#tgWebApp...` launch parameters, remembered for the session), then sends `web_app_ready`, `web_app_expand`, `web_app_set_header_color` and `web_app_set_background_color` (`#f8f7f4`, the paper surface) through `TelegramWebviewProxy.postEvent` or `window.parent.postMessage` to `https://web.telegram.org`. It sets `<html data-tg="1">`, which hides the external bot link, blends the header into the page, tightens spacing and pads for the device safe areas. `?tab=passkey|invoice|escrow|audit` opens the matching tab. SPA pages send `frame-ancestors 'self' https://web.telegram.org https://*.telegram.org` and no `X-Frame-Options`, so Telegram Web can frame them; `/api/*` and `/recovery` keep `X-Frame-Options: DENY` and `frame-ancestors 'none'`.

The settings are optional (`.env.example`). With `WAYBILL_TELEGRAM_BOT_TOKEN` set, replies go out through the Bot API `sendMessage` method; without it the endpoint returns the card, its `buttons` and the `replyMarkup` in its JSON answer, which is how the tests and local checks use it. With `WAYBILL_TELEGRAM_WEBHOOK_SECRET` set, every update must carry the same value in `X-Telegram-Bot-Api-Secret-Token` (constant-time comparison, 401 otherwise); pass it as `secret_token` when you call `setWebhook`. Updates are Zod-validated, replies are capped at Telegram's 4,096 characters, the bot token is redacted from logs, and the webhook has its own rate limit (120 per minute per IP).

## API additions

| Route | Purpose |
| --- | --- |
| `POST /api/invoices/:id/reconcile` | Body `{ "mode": "simulate-external" \| "already-sent", "payer"?: "G...\|C..." }` (Zod validated). Draft invoices only (409 otherwise); `AmountTooLow` (#22) and other contract errors return 422. Signed by the escrow arbiter (the API sponsor) with the verified transfer's tx hash as `tx_ref`; the response includes `txRef`. 403 `PayerNotVerified` when no transfer events from `payer` to the `W...` address cover the live quote (bound or unbound), 409 `TxAlreadyReconciled` when every such transfer was already used, 409 `ArbiterNotManaged` when the escrow arbiter is another key. |
| `POST /api/invoices/:id/milestones/:idx/deliver/prepare`, `.../dispute/prepare`, `POST /api/invoices/:id/milestones/submit` | Passkey challenge for the lead contractor (`mark_milestone_delivered`) or the payer (`dispute_milestone`), then the signed submit, fee-bumped. |
| `POST /api/invoices/:id/milestones/:idx/claim` | Permissionless `claim_milestone_after_review` after the 7-day review window; simulated first, contract errors (`MilestonePendingReview`, `MilestoneDisputed`, `MilestoneNotDelivered`) return 422. |
| `POST /api/invoices/:id/cancel` | Body `{ "cancelCode" }`: the 32-character per-invoice code returned only by `POST /api/invoices/create` (`HMAC-SHA256(channel seed, "waybill-invoice-cancel-v1\|" \|\| id)`). Creator-authorized `cancel_invoice` for open invoices this API created (403 `InvalidCancelCode` for a missing or wrong code, 409 when `Completed` or `Refunded`, 403 for other creators). `POST /api/invoices/:id/refund` with `execute: true` needs the same code. Returns `{ txHash, refundedStroops, payer, status: "Refunded" }` and emits `invoice.refunded`. |
| `POST /api/passkey/deploy` | Also accepts `enableGuardian: true` (API sponsor as CAP-71 guardian) or `guardian: "G...\|C..."`; returns `guardian`, `guardianIsApiSponsor` and, for a fresh deploy guarded by the sponsor, a 32-character `recoveryCode`. |
| `GET /api/passkey/:accountId` | Live `get_signer`: active credential id, public key, pinned RP ID hash, guardian, auth and rotation counts. |
| `POST /api/passkey/rotate` | Body `{ accountId, newCredentialId, newPublicKey, newRpId?, recoveryCode }`. Runs a fee-bumped `rotate_passkey` authorized by the sponsor as delegated guardian and returns `{ txHash, explorerUrl, accountId, newCredentialId, oldCredentialId, cpuInstructions, feeBumped }`. 403 for a wrong code or a guardian other than the sponsor, 409 without a guardian, 400 when `newRpId` does not match the pin. |
| `GET /recovery` | The offline refund exit page, served with the page's own `default-src 'none'` CSP as the header. |
| `GET /api/invoices/:id/receipt` | Canonical receipt JSON and its SHA-256 fingerprint. |
| `GET /api/stats` | Live stats snapshot, its SHA-256, and the heartbeat run log from `deployments/live-runs.json` plus this server's runs. |
| `POST /api/stats/check` | One live read-only heartbeat run (rate limited, 0 XLM). |
| `POST /api/telegram/webhook` | Telegram bot updates: commands and `callback_query` buttons (see above). |
| `GET /api/telegram/status` | Bot status: `miniAppSupported`, `callbackQueriesSupported`, `menuButtonUrl` and Mini App deep links. |
| `GET /api/state`, `GET /api/invoices` | Live snapshot and invoice list behind a 15-second in-memory stale-while-revalidate cache. Concurrent refreshes share one RPC read, every mutating route drops the cache, `?fresh=1` bypasses it, and `X-Waybill-Cache: HIT \| STALE \| MISS` reports what happened. The cache is warmed at startup. |
| `GET /api/webhooks/events` | The latest 50 signed invoice webhooks, the header name and a one-way key fingerprint. |
| `POST /api/webhooks/verify` | Body `{ "payloadJson", "signatureHeader" }`, answers `{ "valid": true \| false }` (constant-time `timingSafeEqual`). |
| `POST /api/webhooks/test` | Emits a synthetic signed `invoice.funded` event without submitting a transaction. |
| `GET /llms.txt`, `GET /.well-known/waybill.json` | Agent and integrator discovery: contracts, routes, webhook spec, Telegram bot and Mini App deep links, CLI commands and every recorded proof transaction, with URLs built from the live `https://` origin. |

### Signed webhooks

Successful mutations emit `invoice.created`, `invoice.funded`, `milestone.released`, `invoice.completed`, `invoice.refunded` and `invoice.reconciled`. Each event is `{ id, eventType, timestamp, invoiceId, summary, payloadJson, signatureHeader }`, where `signatureHeader` is `sha256=<hex HMAC-SHA256 of the raw payloadJson bytes>`, the value a receiver gets in `X-Waybill-Signature-256`. The key is `WAYBILL_WEBHOOK_SECRET` (at least 32 characters) or a random 32-byte key per process; only a SHA-256 key fingerprint is published. The **Signed Webhooks** card on tab 4 emits a test event, verifies it (VALID) and flips 1 byte of the payload to show the check fail (INVALID).

```js
import { createHmac, timingSafeEqual } from "node:crypto";
const expected = Buffer.from(createHmac("sha256", secret).update(rawBody).digest("hex"));
const given = Buffer.from(req.get("X-Waybill-Signature-256").replace(/^sha256=/, ""));
const valid = given.length === expected.length && timingSafeEqual(given, expected);
```

`POST /api/invoices/:id/fund-demo` checks the demo payer's live balance first. For XLM, when it holds less than the quote plus 50 XLM, the sponsor tops it up to the quote plus 500 XLM, and the sponsor itself is refilled with a Friendbot merge before a top-up would take it below 1,000 XLM (Testnet only). For USDC, the sponsor opens its own USDC trustline if needed, buys the missing amount plus 0.5 USDC on the Testnet SDEX with `pathPaymentStrictReceive` (XLM to USDC, `sendMax` at the Horizon path quote plus 5%, never above 1,000 XLM, at most 25 USDC per funding) and sends the payer exactly its shortfall by USDC SAC transfer; the payer is a `C...` account and needs no trustline. The response's `topUpTxHash` is that transfer. Upstream errors from RPC or Horizon are always returned as readable text with code `UpstreamError`, never as `[object Object]`.

## Honest scope

| Area | Testnet today | Not done |
| --- | --- | --- |
| Contracts | Deployed and exercised on Testnet | No Mainnet deployment, no external audit |
| Settlement | XLM and USDC end to end: live EUR to USDC invoices (Proofs 12 and 13), and `fund-demo` buys Testnet USDC on the SDEX for the demo payer from the browser | EUR-denominated invoices settle in XLM or Circle Testnet USDC, priced through Reflector `EURC/USD`; native EURC settlement is planned once a Testnet EURC SAC has usable liquidity. Up to 25 USDC per demo funding; SDEX liquidity on Testnet can be thin, in which case the API answers with a readable 409 or 502 |
| Passkey recovery | CAP-71 guardian rotation from the UI and API; the guardian can only invoke `rotate_passkey`, but rotation grants future signing power | On Testnet the guardian is the API sponsor, gated by a per-account recovery code; production should use an independent multisig or hardware guardian |
| Demo payer | Server-held Testnet passkey so anyone can pay without a wallet; `fund-demo` tops it up from the sponsor automatically | Would not exist in production |
| Direct transfers | Reconciled from the escrow's unallocated balance by the escrow arbiter (API sponsor), who verifies the transfer event and passes its tx hash as a single-use `tx_ref` | The contract cannot see the sender or muxed id of a past transfer, so the arbiter is trusted to verify it; RPC keeps events for about 7 days, so older transfers need the arbiter's own CLI call; see `SECURITY.md` |
| Disputes | 7-day contractor review window on-chain; disputes resolved by the escrow arbiter (API sponsor on Testnet) within a 14-day on-chain timeout, after which the payer's refund exit reopens | No independent arbitration service; if the arbiter stays silent for 14 days the payer side wins by default (refund after expiry) |
| Invoice cancel | Per-invoice HMAC `cancelCode` returned once at creation and kept in the creating browser | Losing the code (for example by clearing site data without copying it) means the invoice can only end by release, claim or `refund_expired` |
| Smoke test | `pnpm smoke` needs no secrets: 31 live checks plus a live 409 `ArbiterNotManaged` guard check, with the 3 arbiter-signed checks reported as SKIP | 34/34 needs the deployer's `.env`, whose sponsor is the deployed escrow arbiter |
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

## Development timeline

Waybill was developed locally and iteratively from December 14 to 22, with contracts, SDK, API and web app tested against Testnet throughout, before the initial commit.
The repository history therefore starts with a mostly complete codebase; later commits are the audit rounds and fixes described in `AUDIT_REPORT.md`.

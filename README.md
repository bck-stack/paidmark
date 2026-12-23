# Waybill

![Waybill CI](https://github.com/bck-stack/waybill/actions/workflows/ci.yml/badge.svg)

**Bill in euros. Get paid in USDC.**

| What | Link |
| --- | --- |
| Live App | https://waybill-pay.onrender.com |
| Live Client Checkout, USDC showcase (#1008) | https://waybill-pay.onrender.com/?invoice=1008 |
| Live Client Checkout, XLM showcase (#1003) | https://waybill-pay.onrender.com/?invoice=1003 |
| Live Stats & SHA-256 Heartbeat | https://waybill-pay.onrender.com/?view=stats |
| Offline Recovery HTML | https://waybill-pay.onrender.com/recovery |

Waybill is invoicing and milestone escrow for freelancers and studios on Stellar Protocol 30. A studio bills a client in EUR or USD. The client pays in Circle USDC (the default rail) or XLM from a passkey smart account that holds 0 XLM for fees. Every invoice has its own CAP-84 `W...` deposit address, so no memo is ever needed, and each milestone release splits the money atomically between contractor, tax vault and studio accounts. The studio itself can also be a passkey smart account: its own `C...` address signs `create_invoice` and `cancel_invoice` as the on-chain seller.

**What is live and what is a demo convenience.** Every contract call, FX quote, passkey check and settlement described here runs live on **Stellar Testnet (Protocol 30)** against the contracts in `deployments/testnet.json`; nothing is deployed on Mainnet. One part is a convenience for reviewers: the one-click showcase demo payer signs with a server-held Testnet software P-256 key, so anyone without a biometric device can try gasless approval immediately. Tab 1 creates a real browser WebAuthn passkey (FaceID, TouchID, Windows Hello, or a non-extractable WebCrypto key) that you control.

## The problem

Freelancers, agencies and remote payroll teams want 5-second stablecoin settlement, but three things block adoption:

1. Payers will not install a wallet extension, guard a 24-word seed phrase, or buy XLM just to pay fees.
2. Pooled deposit addresses need memos. A missing or mistyped memo strands funds.
3. Invoices are priced in EUR or USD while payers hold USDC or XLM, which causes FX disputes and manual reconciliation.

## How Waybill solves it

| Problem | Protocol 30 building block | Waybill contract |
| --- | --- | --- |
| Seed phrases and gas | WebAuthn P-256 verified by `secp256r1_verify` (CAP-51) inside `CustomAccountInterface::__check_auth`, delegated recovery signers (CAP-71), `FeeBumpTransaction` sponsorship | `waybill-passkey-account`, `waybill-account-factory` |
| Memos | CAP-84 muxed contract addresses: `W... = (escrow contract, invoice id)` | `waybill-escrow` |
| FX risk | Reflector SEP-40 oracle with staleness, depeg and slippage guards | `waybill-fx-guard` |

### Invoicing and client checkout

The invoice builder (tab 2) bills EUR or USD, settles in USDC by default, and keeps XLM as a second rail; **EUR -> USDC demo** and **EUR -> XLM demo** fill in both. It shows the live Reflector quote, milestones (up to 5) and the split (up to 5 recipients). Each invoice gets a shareable client checkout at `/?invoice=<id>`: status, amount, live quote with the slippage guard, a QR code with a **No memo required (CAP-84)** callout, the full `W...` address with **Copy Address**, milestones, split recipients and who issued the invoice. The client pays with **Pay Gaslessly on Testnet (Demo Payer)**, **Pay with my Passkey (Gasless)**, or an external wallet through a SEP-0007 `web+stellar:pay?destination=W...&amount=...` URI (never a memo) or a ready-to-copy `stellar contract invoke ... -- transfer --to W... --amount <stroops>` command (**Copy CLI Command**), then **Reconcile Already-Sent Deposit**. Release buttons say who signs: **Approve & Release Milestone with My Passkey (0 XLM Fee)** when the payer is the passkey created in this browser, and **Approve & Release as Demo Client (Server Test Key, 0 XLM Fee)** on showcase invoices paid by the server-held Testnet demo key. Showcase checkouts, tab 1 and tab 2 also offer **Try with your own Passkey (Be the Client)**: without a passkey it points to tab 1; with one, **Create & Open 2 EUR -> USDC Invoice for My Passkey** (or XLM) creates a Draft bound to `payer = your C... account` and opens its checkout, where you click **Pay with my Passkey (Gasless)** and then release with your own key. When an invoice is already `Completed` or `Refunded`, **Open a fresh live demo invoice ->** creates and funds a new one on the same rail (5 EUR in USDC, or 25 EUR in XLM), so there is always a milestone left to approve.

### Passkey seller and buyer identity

- **Buyer.** The payer is a `waybill-passkey-account`. The contract verifies the full W3C assertion on-chain: User Present flag, `webauthn.get` type, challenge bound to the Soroban authorization payload, then `secp256r1_verify` over `SHA-256(authenticatorData || SHA-256(clientDataJSON))`. An account can pin its relying party (`rp_id_hash = SHA-256(rpId)`); an assertion made for another origin fails with `RpIdMismatch` (#26). The factory derives each address from a salt over `credential_id`, `public_key`, `rp_id_hash` and `guardian`, so nobody can squat an address with another key, guardian or RP ID, and the API refuses (409 `AccountParamsMismatch`) to hand back an existing account whose guardian or RP ID differs.
- **Seller.** `waybill-escrow.create_invoice(creator, ...)` calls `creator.require_auth()` and `cancel_invoice(id)` calls `invoice.creator.require_auth()`. With a passkey active, tab 2's primary button is **Issue with my Passkey (On-Chain Seller Identity, 0 XLM Fee)**: `POST /api/invoices/prepare-create` returns the auth payload as the WebAuthn challenge, the browser signs it, and `POST /api/invoices/submit-create` submits the fee-bumped transaction, so the invoice's on-chain `creator` is the studio's own `C...` account. Tab 3 then shows **Cancel Invoice with my Passkey (0 XLM Fee)** (`prepare-cancel` / `submit-cancel`), which refunds unreleased escrow to the payer. The **Quick demo: issue via relayer** fallback keeps the zero-setup path: the API's relayer is the creator and the creating browser keeps a per-invoice HMAC `cancelCode`. Checkout and tab 3 label every invoice's creator as "Your passkey smart account", "Passkey smart account" or "Demo relayer (quick demo)". Proof #15 records a live passkey-signed create and cancel.
- **Recovery.** An optional CAP-71 guardian (on by default in the web app) can swap a lost passkey for a new one on the same `C...` address through `delegate_auth`. The guardian can only invoke `rotate_passkey` (direct transfers from the guardian fail with `Error(Auth, InvalidAction)`), but rotation grants future signing power, so see the trust model below.

### USDC settlement

Invoices denominated in EUR are priced through Reflector `EURC/USD` and settle in Circle Testnet USDC (SAC `CBIEL...DAMA`) or XLM. Contract accounts (`C...`) hold USDC without a trustline; classic `G...` recipients need one, so USDC invoices split to USDC-capable vaults by default, and the API refuses (400 `RecipientNoUsdcTrustline`) a USDC split to a classic account without a USDC trustline, before anything is signed. `fund-demo` buys the demo payer's missing USDC on the Testnet SDEX (`pathPaymentStrictReceive`, bounded `sendMax`, at most 25 USDC per funding) and sends it by SAC transfer. Invoice **#1008** (5.00 EUR billed, 5.3421048 USDC locked, milestones 50/50, split 80/15/5 to the contractor passkey account and two USDC trustline vaults) is left `Funded` for live testing (Proof #16); Proofs #12 and #13 are an earlier USDC invoice settled end to end.

### CAP-84 `W...` routing

One escrow contract, one address per invoice: invoice `1008` on escrow `CCF2...ONEK` is paid at `WCF2...D6BK5W`, `1003` at `WCF2...D5MHXQ`; `pnpm waybill address <id>` derives any id from the deployment file. `deposit_for_invoice` reads the invoice id from the address itself. A plain SAC `transfer` from any wallet to `W...` can be locked into the invoice afterwards with `reconcile_direct_muxed_deposit(invoice_id, payer, tx_ref)`. Only the escrow arbiter (the API sponsor on Testnet) may call it: it first verifies the CAP-67 `transfer` event (`from`, `to`, `to_muxed_id == invoice_id`, `amount`) and passes that transaction's hash as `tx_ref`, which the contract accepts once (`TxAlreadyReconciled` #28). A permissionless reconcile would let someone lock another payer's deposit into an invoice bound to themselves and cancel it.

### Milestone escrow and splits

- **FX lock.** At creation the escrow records a Reflector quote. At funding it re-quotes live, rejects moves beyond the invoice's slippage guard (default 150 bps), stale prices (older than 900 s), prices dated more than 60 s in the future (`FuturePriceTimestamp` #27) and USDC or USDT outside $0.98 to $1.02, then locks the amount and rate.
- **Atomic splits with 0 dust.** Each release splits across up to 5 recipients; the last milestone takes the exact remainder and the last recipient absorbs rounding. "0 stroops stranded" is the locked-escrow accounting invariant: per invoice `funded = released + held + refunded`, and per token the contract's tracked balance equals what every invoice still holds. It does not cover money that was never locked into an invoice: if a direct `W...` transfer overpays beyond the invoice's `target`, `reconcile_direct_muxed_deposit` locks `unallocated.min(target)` into the invoice and any excess remains unallocated in the contract balance (shown as unallocated on `/?view=stats`). The escrow has no sweep function, so that excess is not refunded automatically.
- **Contractor protection.** The lead contractor (first split recipient) can `mark_milestone_delivered`; the client then has 7 days to `dispute_milestone`, after which anyone can `claim_milestone_after_review`. While a delivered milestone is in review or disputed, `refund_expired` and `cancel_invoice` fail with `MilestonePendingReview` (#29) or `MilestoneDisputed` (#30). The arbiter settles disputes with `resolve_dispute` within 14 days (`DISPUTE_TIMEOUT_SECS`); after that the dispute stops blocking `refund_expired`, so escrow is never locked forever.
- **Refunds.** Unreleased funds go back to the payer after expiry (permissionless `refund_expired`) or on creator cancellation (`cancel_invoice`).
- **Offline refund exit.** `recovery/waybill-refund-exit.html` is one self-contained file (0 external scripts, 0 stylesheets, 0 CDNs, `default-src 'none'` CSP) that derives any invoice's `W...` address offline and prints the `stellar contract invoke` commands for `get_invoice` and `refund_expired`.
- **Verifiable receipts.** Every funded invoice has a frozen receipt at `/?receipt=<id>` with a canonical SHA-256 fingerprint; **Verify SHA-256 in Browser** rebuilds it from fresh `get_invoice` and `get_receipts` reads and hashes it with `crypto.subtle`.

### Trust model

On Testnet the API sponsor plays three demo roles: fee sponsor (it fee-bumps every transaction, so users pay 0 XLM), escrow arbiter (it signs `reconcile_direct_muxed_deposit` after verifying the transfer event, and resolves disputes), and optional demo guardian (CAP-71 `rotate_passkey` only, gated by a per-account recovery code). The relayer channel is the inner transaction source and the creator of quick-demo invoices. A production deployment should separate these: a funded fee sponsor with budgets and abuse controls, a dedicated arbiter key or service, and an independent multisig or hardware guardian chosen by the user; studios issue invoices from their own passkey accounts, so the relayer is never a creator.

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
pnpm test                          # Vitest: sdk 120, cli 9, api 213, web 55 (397 tests; web runs in jsdom, no browser)
pnpm test:e2e                      # 20 tests: built API on an ephemeral port vs live Testnet, read-only, 0 XLM
cargo test --workspace             # Rust unit and integration tests (131); 528 tests in total with Vitest
stellar contract build             # 4 Soroban Wasm files
pnpm smoke                         # live Testnet API smoke test, 36 checks (starts the API on a free port; see below)
pnpm heartbeat                     # 15 read-only live checks appended to deployments/live-runs.json
pnpm hygiene                       # repo hygiene gate, including the 0-CDN recovery page audit
pnpm build:recovery                # regenerate recovery/waybill-refund-exit.html only
pnpm waybill status                # CLI, see below
pnpm deploy:testnet                # redeploy everything and re-record proofs
pnpm extend:ttl                    # extend code, instance and invoice TTLs (default +700,000 ledgers)
node scripts/prove-passkey-seller.mjs   # re-record Proof #15 (passkey-signed create_invoice and cancel_invoice)
node scripts/create-usdc-showcase.mjs   # create and fund a new USDC showcase invoice (Proof #16)
```

`pnpm smoke` needs no secrets. In a fresh clone without `.env` the API runs an ephemeral sponsor, which is not the deployed escrow arbiter, so it cannot sign `reconcile_direct_muxed_deposit`. The smoke test detects this and runs 33 live checks plus a live arbiter-guard check (reconcile answers 409 `ArbiterNotManaged`, and a draft cancels only with its `cancelCode`), and reports the 3 arbiter-signed checks as SKIP: 34 passed, 0 failed, 3 skipped. With the deployer's `.env` (the sponsor is the arbiter) all 36/36 checks run end to end, including the passkey seller flow and the USDC showcase check.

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

All 4 deployed Wasm hashes match `stellar contract build` byte-for-byte, including the Round-3 hardened escrow (arbiter-only reconcile with single-use `tx_ref`, 7-day contractor review/dispute window, 14-day arbiter dispute timeout) and 4-parameter factory salt. Round 4 added no contract change: passkey seller identity and USDC settlement run on these same contracts. `scripts/extend-ttl.mjs` extended all 4 code entries, the 3 contract instances, the 4 demo, recovery and studio passkey accounts and invoices #1001 to #1009 to ledger 7,096,020 or later (about 1 February 2027).

References: Reflector oracle `CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63`, native XLM SAC `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`, Testnet USDC SAC `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`. USDC split vaults (receive-only `G...` accounts with a USDC trustline): tax `GBGD...7ZZL`, studio ops `GBTX...J435`.

### Proof transactions

Recorded in `deployments/testnet.json` by `scripts/deploy-testnet.mjs` (1 to 11, 14), `scripts/prove-usdc-invoice.mjs` (12, 13), `scripts/prove-passkey-seller.mjs` (15) and `scripts/create-usdc-showcase.mjs` (16). CPU is the enforcing-mode simulation of the submitted transaction; `__check_auth` is the difference between the enforcing pass (with the passkey signature) and the recording pass (without), so it approximates the cost of WebAuthn verification.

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
| 12 | `escrow.deposit_for_invoice` #1004: live Testnet **USDC** (`2.50 EUR` in Circle USDC) paid to `WCF2...D5TUAQ`, passkey-signed | [f9a3353003a0...](https://stellar.expert/explorer/testnet/tx/f9a3353003a0e557129c254605314c74e77b2e22a821998adb985be823cc1179) | 8,712,914 | 3,288,339 | yes |
| 13 | `escrow.release_milestone` #1004 m1: live **USDC** invoice `Completed`, 80/20 split to passkey contractor + studio with 0 stroop dust | [dc5ca1aa5366...](https://stellar.expert/explorer/testnet/tx/dc5ca1aa536627ea995181237dd9701c70685d8b757c85d06943e39a84feb111) | 6,114,356 | 3,258,950 | yes |
| 14 | `passkey-account.rotate_passkey` on `CAJS...3F6P`: live **CAP-71** guardian recovery via `delegate_auth` (`ADDRESS_WITH_DELEGATES`), same `C...` address; guardian SAC transfer rejected | [617001ac4611...](https://stellar.expert/explorer/testnet/tx/617001ac46111095e18de6e5ab25ecdc27897f7d5958495b9a2107b17b0409b3) | 2,013,696 |  | yes |
| 15 | **Passkey seller identity**: `escrow.create_invoice` #1009 with the studio passkey account `CDYL...WTLY` as `creator`, then `cancel_invoice` #1009 signed by the same passkey ([c66e6a961b24...](https://stellar.expert/explorer/testnet/tx/c66e6a961b24c26be99b35810b9bd65909b960c679bcaf217cd3d70574ab86d8), CPU 5,664,092, `__check_auth` 3,252,574), refunding the funded 19.0027540 XLM to the payer; the relayer cancel route answered 403 | [5e627ee9c208...](https://stellar.expert/explorer/testnet/tx/5e627ee9c2085dba05775d6b0f83d894d2090638d17db8d5bbfc78e435493d9d) | 8,162,004 | 3,327,843 | yes |
| 16 | `escrow.deposit_for_invoice` #1008: **USDC showcase**, 5.00 EUR billed and 5.3421048 USDC paid to `WCF2...D6BK5W` after an SDEX top-up ([69079e6024bb...](https://stellar.expert/explorer/testnet/tx/69079e6024bb3bc3ac956a843c2a57e4dad220d02222c531a1ad954c2fcebcae)), passkey-signed, left `Funded` with 2 unreleased milestones (80/15/5) | [381cefed2f8b...](https://stellar.expert/explorer/testnet/tx/381cefed2f8b4ee89f8f5e90e30e2d44d117d257fe59fae6e1ab3437c703ee68) | 8,752,465 | 3,284,904 | yes |

In tx 6 the fee-bump fee source is `GBS4...XA2M` (sponsor), the inner source is the relayer `GCTE...NCJO`, and the passkey account's XLM balance did not change. Tx 7 paid out exactly the funded stroops with 0 dust. In Proofs 15 and 16 the fee source is the API sponsor `GDTJ...VD4R`. Before #1008 was recorded, `create-usdc-showcase.mjs` simulated both releases and checked that all 3 recipients can be paid and the payouts sum to the funded 53,421,048 stroops. The escrow holds #1001 (Completed), #1002 (Funded by direct transfer), #1003 (Funded, XLM showcase), #1004 (Completed USDC invoice), #1008 (Funded, USDC showcase) and #1009 (Refunded by its passkey creator).

## Using the app

The header carries the **Plain | Technical** toggle (persisted, mirrored in `?mode=plain|technical`), a **Live Stats** link and the network badges. Below 768 px the header stacks into a brand row and an action row and the 4 tabs become a 2 x 2 grid; from 768 px both are single rows. No page scrolls sideways at 390 or 1440 px.

1. **Passkey Wallet.** Create a biometric or instant passkey; the account is deployed with 0 XLM user fee, pinned to the page's RP ID, and receives 300 Testnet XLM of settlement funds. **Attach CAP-71 Recovery Guardian** is checked by default and returns a recovery code. **Sign & Verify On-Chain** shows a real assertion verified by the deployed account. **Lost Device? Recover Account (CAP-71 Guardian Rotation)** rotates to a fresh key on the same `C...` address.
2. **Issue & Fund Invoice.** The **Cross-Border Fee & FX Savings Calculator** compares a bank wire ($35 + 3.5% FX spread), a card processor (2.9% + $0.30 + 1.5% FX markup) and Waybill ($0.00 payer gas, 0% protocol FX markup (excludes third-party fiat on/off-ramp fees)) at live Reflector rates; the wire and card figures are typical published retail benchmarks, not quotes. *Single Invoice* defaults to 10 EUR settled in USDC; issue it with your passkey or the relayer, then pay its `W...` address with the demo payer (which buys its missing USDC on the SDEX first) or your own passkey. *Payroll Batch* creates one invoice, `W...` address and Pay Link per contractor.
3. **Milestones & Escrow.** A strip of live showcase invoices (#1003 in XLM, #1008 in USDC) sits above the list, which opens on #1003. Automated test runs (`Smoke...`, `QA...`) sit behind **Show automated test runs (N)**. The **Tax & Split Summary** totals every funded invoice from on-chain receipts with a **0 stroops stranded** badge. Approve milestones with a passkey, mark delivered, dispute or claim after review, and cancel: **Cancel Invoice with my Passkey (0 XLM Fee)** for invoices your passkey issued, or **Cancel unreleased invoice** with the stored `cancelCode` for relayer-issued ones. Export bookkeeping CSV, receipts as JSON or CSV, print, share a verified receipt or download the offline recovery HTML.
4. **On-Chain Proofs.** Contracts, the 16 proof transactions (with their related transactions), RP ID pinning, TTL horizon, the offline refund exit, signed webhooks and the Testnet vs Mainnet scope table.

## API

The full route list is at `/llms.txt`. Routes for the flows above:

| Route | Purpose |
| --- | --- |
| `POST /api/invoices/create` | Quick demo: the relayer is the creator; returns the invoice, its live quote and a one-time 32-character `cancelCode` (`HMAC-SHA256(channel seed, "waybill-invoice-cancel-v1\|" \|\| id)`). |
| `POST /api/invoices/prepare-create` | Same body plus `creatorAccount` (a deployed `C...` passkey account): simulates `create_invoice` with that creator and returns `{ prepareId, challengeHex32, challengeBase64Url, signer, action }`. 400 `CreatorNotPasskey` for any other creator. |
| `POST /api/invoices/submit-create` | `{ prepareId, signatureHex64, authenticatorDataHex, clientDataJsonBase64 }`: attaches the assertion, fee-bumps and submits; returns `{ invoiceId, muxedAddress, creator, txHash, tx, quote }` with `creator === creatorAccount` and no `cancelCode`. |
| `POST /api/invoices/:id/prepare-cancel`, `.../submit-cancel` | `cancel_invoice` signed by `invoice.creator`'s passkey, fee-bumped; refunds unreleased escrow to the payer. 409 `CreatorNotPasskey` for relayer-created invoices, 409 `InvalidInvoiceState` when `Completed` or `Refunded`. A prepare id only submits through its own action and invoice (409 `PrepareMismatch`). |
| `POST /api/invoices/:id/cancel` | Relayer-created invoices only, with `{ cancelCode }` (403 `InvalidCancelCode` without it). `POST /api/invoices/:id/refund` with `execute: true` needs the same code. |
| `POST /api/invoices/:id/fund-demo`, `.../fund/prepare`, `.../fund/submit` | Demo payer or browser passkey funding to the `W...` address. For USDC the sponsor buys the shortfall plus 0.5 USDC on the SDEX (at most 25 USDC) and returns the top-up as `topUpTxHash`. `fund-demo` only funds invoices up to 50 EUR / 55 USD (`invoice_amount_e7 <= 500_000_000` EUR, `<= 550_000_000` USD), otherwise 400 `DemoAmountLimitExceeded`; `fund/prepare` only tops a passkey up within the same ceiling, and above it the passkey must already hold the funds. |
| `POST /api/invoices/:id/release/prepare`, `.../release/submit`, `.../release` | Passkey-signed or demo milestone release. |
| `POST /api/invoices/:id/milestones/:idx/deliver/prepare`, `.../dispute/prepare`, `POST /api/invoices/:id/milestones/submit`, `.../milestones/:idx/claim` | Contractor review window. |
| `POST /api/invoices/:id/reconcile` | Arbiter-signed reconcile of a plain SAC transfer to `W...` after its transfer event is verified (403 `PayerNotVerified`, 409 `TxAlreadyReconciled`, 409 `ArbiterNotManaged`). |
| `POST /api/passkey/deploy`, `GET /api/passkey/:accountId`, `POST /api/passkey/rotate` | Passkey account deployment, live `get_signer`, CAP-71 guardian rotation (needs the recovery code). |
| `GET /api/invoices/:id/receipt` | Canonical receipt JSON and its SHA-256 fingerprint. |

Upstream errors from RPC or Horizon are returned as readable text with code `UpstreamError`, never as `[object Object]`.

## Honest scope

| Area | Testnet today | Not done |
| --- | --- | --- |
| Contracts | Deployed and exercised on Testnet | No Mainnet deployment, no external audit |
| Settlement | USDC (default) and XLM end to end: Proofs 12, 13 and 16, and `fund-demo` buys Testnet USDC on the SDEX from the browser | EUR invoices settle in USDC or XLM priced through Reflector `EURC/USD`; native EURC settlement waits for a Testnet EURC SAC with usable liquidity. At most 25 USDC per demo funding; thin SDEX liquidity answers with a readable 409 or 502 |
| Fees and FX | 0 XLM user fees (sponsor fee bumps) and 0% protocol FX markup at the Reflector mid-market rate | Third-party fiat on/off-ramp fees are outside Waybill and not included in the savings calculator |
| Seller identity | Studios can issue and cancel from their own passkey account (Proof #15) | The relayer quick-demo path is kept for zero-setup testing; its cancel code lives in the creating browser |
| Passkey recovery | CAP-71 guardian rotation; the guardian can only invoke `rotate_passkey`, but rotation grants future signing power | On Testnet the guardian is the API sponsor, gated by a per-account recovery code; production should use an independent multisig or hardware guardian |
| Demo payer | Server-held Testnet software passkey so anyone can pay without a biometric device; its release button says **as Demo Client (Server Test Key)**. Sponsor-paid funding (`fund-demo`, `simulate-external`, passkey top-ups) is capped at 50 EUR / 55 USD per invoice (400 `DemoAmountLimitExceeded`) | Would not exist in production; larger invoices need the payer's own Testnet funds |
| Slippage | `waybill-escrow` re-quotes live FX at funding and rejects drift from the creation quote beyond `max_slippage_bps` (default 150 bps, configurable up to 1,000 bps at creation) | No on-chain `requote_invoice` yet. USDC-settled EUR invoices drift little (EUR/USD moves); a volatile XLM invoice left unfunded across a sharp move needs a wider `slippageBps` at creation or a new invoice |
| Direct transfers | Reconciled by the escrow arbiter after it verifies the transfer event; single-use `tx_ref` | The arbiter is trusted to verify; RPC keeps events for about 7 days; overpayment beyond the invoice target stays unallocated (no sweep); see `SECURITY.md` |
| Disputes | 7-day review window; arbiter decides within a 14-day on-chain timeout | No independent arbitration service; a silent arbiter means the payer side wins by default (refund after expiry) |
| Smoke test | `pnpm smoke` needs no secrets: 33 live checks plus a 409 `ArbiterNotManaged` guard check, 3 arbiter-signed checks SKIP | 36/36 needs the deployer's `.env`, whose sponsor is the deployed escrow arbiter |
| External wallets | `stellar` CLI 30 and `@stellar/stellar-sdk` 17.5 send SAC transfers to `W...` addresses today; the checkout shows a ready-to-copy `stellar contract invoke ... -- transfer --to W...` command, a SEP-0007 URI, and a server-held Testnet wallet that simulates the transfer (XLM only, up to 50 EUR / 55 USD) | Consumer browser wallets and exchanges still need CAP-84 muxed contract support to pay `W...` addresses directly |
| Biometric passkeys | Real WebAuthn; needs `localhost` or an https domain as relying party | IP-address origins (such as 127.0.0.1) cannot use platform passkeys, so the app offers the instant P-256 key there |

## Additional integrations

- **Live stats and heartbeat.** `/?view=stats` shows cumulative on-chain totals, the 0-stroops-stranded invariant per asset, unallocated balances, the TTL horizon and live Reflector prices, each with a SHA-256 fingerprint the browser recomputes. `pnpm heartbeat` appends 15 read-only live runs (0 XLM) to `deployments/live-runs.json`.
- **Signed webhooks.** Mutations emit `invoice.created`, `invoice.funded`, `milestone.released`, `invoice.completed`, `invoice.refunded` and `invoice.reconciled`, signed as `X-Waybill-Signature-256: sha256=<HMAC-SHA256 of the raw payload>` (`WAYBILL_WEBHOOK_SECRET`, or a random per-process key). `GET /api/webhooks/events`, `POST /api/webhooks/verify` and `POST /api/webhooks/test`.
- **Telegram bot and Mini App.** An optional read-only bot (`@waybill_pay_bot`, `POST /api/telegram/webhook`) answers `/start`, `/help`, `/quote`, `/invoice`, `/stats` and `/proofs` with HTML cards (every dynamic string escaped) and spends 0 XLM. Anything that moves funds opens the Mini App through a self-hosted bridge (`apps/web/src/telegramWebApp.ts`, no external script). Settings live in `.env` (`WAYBILL_TELEGRAM_BOT_TOKEN`, `WAYBILL_TELEGRAM_WEBHOOK_SECRET`, `WAYBILL_PUBLIC_ORIGIN`).
- **Agent discovery.** `/llms.txt` and `/.well-known/waybill.json` list contracts, routes, seller identity flows, showcase invoices, webhook spec and every proof transaction, built from the live origin.

## Repository layout

```text
contracts/   waybill-types, waybill-fx-guard, waybill-passkey-account, waybill-account-factory, waybill-escrow
packages/    sdk (@waybill/sdk), cli (@waybill/cli)
apps/        api (Express relayer, Telegram webhook, static host), web (React 19, Vite, Tailwind 4, Vitest + jsdom tests)
scripts/     deploy-testnet, prove-usdc-invoice, prove-passkey-seller, create-usdc-showcase, extend-ttl, smoke-test, run-live-heartbeat, check-hygiene, build-recovery
recovery/    waybill-refund-exit.html (generated, committed, works offline)
tests/e2e/   waybill.e2e.test.mjs (pnpm test:e2e)
deployments/ testnet.json, live-runs.json (heartbeat log)
```

See `ARCHITECTURE.md`, `SECURITY.md`, `AUDIT_REPORT.md` and `DIFFICULTIES.md` (engineering problems we hit on Testnet and how they were fixed) for details. License: MIT.

## Development timeline

Waybill was developed locally and tested against Stellar Testnet before the initial commit.
The repository history therefore starts with a working codebase; later commits are the audit rounds and hardening fixes described in `AUDIT_REPORT.md`.

# Waybill

![Waybill CI](https://github.com/bck-stack/waybill/actions/workflows/ci.yml/badge.svg)

**Bill in euros. Get paid in USDC.**

| What | Link |
| --- | --- |
| Live App | https://waybill-pay.onrender.com |
| Live Client Checkout, USDC showcase (#1014) | https://waybill-pay.onrender.com/?invoice=1014 |
| Live Client Checkout, XLM showcase (#1003) | https://waybill-pay.onrender.com/?invoice=1003 |
| Live Stats & SHA-256 Heartbeat | https://waybill-pay.onrender.com/?view=stats |
| Offline Recovery HTML | https://waybill-pay.onrender.com/recovery |

Waybill is invoicing and milestone escrow for freelancers and studios on Stellar Protocol 30. A studio bills a client in EUR or USD. The client pays in Circle USDC (the default rail) or XLM from a passkey smart account that holds 0 XLM for fees. Every invoice has its own CAP-84 `W...` deposit address, so no memo is ever needed, and each milestone release splits the money atomically between contractor, tax vault and studio accounts. The studio itself can also be a passkey smart account: its own `C...` address signs `create_invoice` and `cancel_invoice` as the on-chain seller.

**What is live and what is a demo convenience.** Every contract call, FX quote, passkey check and settlement described here runs live on **Stellar Testnet (Protocol 30)** against the contracts in `deployments/testnet.json`; nothing is deployed on Mainnet. One part is a convenience for visitors: the one-click showcase demo payer signs with a server-held Testnet software P-256 key, so anyone without a biometric device can try gasless approval immediately. Tab 1 creates a real browser WebAuthn passkey (FaceID, TouchID, Windows Hello, or a non-extractable WebCrypto key) that you control.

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
| FX risk | Reflector fiat feed for the real EUR/USD rate, RedStone cross-check on XLM and USDC, staleness, depeg and slippage guards | `waybill-fx-guard` |

### How it compares

| | Waybill | [Trustless Work](https://docs.trustlesswork.com/) (Stellar escrow API) | Bank wire or card invoice |
| --- | --- | --- | --- |
| Price | billed in EUR or USD, settled in USDC or XLM at an on-chain oracle rate | escrow amount set in a Stellar asset such as USDC | billed in fiat, FX spread set by the bank or processor |
| Client signs with | a passkey (FaceID, TouchID, Windows Hello); the fee is sponsored | a Stellar wallet that signs the API's unsigned transaction | bank app or card |
| Deposit address | one `W...` address per invoice on one shared contract | the escrow contract's address | IBAN plus a reference text |
| Release | each milestone splits to up to 5 recipients in one call | single release or multi release, each payout to its own receiver | no escrow |
| Client goes silent | contractor claims after a 7-day review window; unreleased funds refund after expiry | release signer and dispute resolver roles decide | collections |

The Trustless Work column follows its public docs as read on 23 December 2026.

### Invoicing and client checkout

The invoice builder (tab 2) bills EUR or USD, settles in USDC by default, and keeps XLM as a second rail; **EUR -> USDC demo** and **EUR -> XLM demo** fill in both. It shows the live Reflector quote, milestones (up to 5) and the split (up to 5 recipients). Each invoice gets a shareable client checkout at `/?invoice=<id>`: status, amount, live quote with the slippage guard, a QR code with a **No memo required (CAP-84)** callout, the full `W...` address with **Copy Address**, milestones, split recipients and who issued the invoice. The client pays with **Pay Gaslessly on Testnet (Demo Payer)**, **Pay with my Passkey (Gasless)**, or an external wallet through a SEP-0007 `web+stellar:pay?destination=W...&amount=...` URI (never a memo) or a ready-to-copy `stellar contract invoke ... -- transfer --to W... --amount <stroops>` command (**Copy CLI Command**), then **Reconcile Already-Sent Deposit**. Release buttons say who signs: **Approve & Release Milestone with My Passkey (0 XLM Fee)** when the payer is the passkey created in this browser, and **Approve & Release as Demo Client (Server Test Key, 0 XLM Fee)** on showcase invoices paid by the server-held Testnet demo key. Showcase checkouts, tab 1 and tab 2 also offer **Try with your own Passkey (Be the Client)**: without a passkey it points to tab 1; with one, **Create & Open 2 EUR -> USDC Invoice for My Passkey** (or XLM) creates a Draft bound to `payer = your C... account` and opens its checkout, where you click **Pay with my Passkey (Gasless)** and then release with your own key. When an invoice is already `Completed` or `Refunded`, **Open a fresh live demo invoice ->** creates and funds a new one on the same rail (5 EUR in USDC, or 25 EUR in XLM), so there is always a milestone left to approve.

### Passkey seller and buyer identity

- **Buyer.** The payer is a `waybill-passkey-account`. The contract verifies the full W3C assertion on-chain: User Present flag, `webauthn.get` type, challenge bound to the Soroban authorization payload, then `secp256r1_verify` over `SHA-256(authenticatorData || SHA-256(clientDataJSON))`. An account can pin its relying party (`rp_id_hash = SHA-256(rpId)`); an assertion made for another origin fails with `RpIdMismatch` (#26). The factory derives each address from a salt over `credential_id`, `public_key`, `rp_id_hash` and `guardian`, so nobody can squat an address with another key, guardian or RP ID, and the API refuses (409 `AccountParamsMismatch`) to hand back an existing account whose guardian or RP ID differs.
- **Seller.** `waybill-escrow.create_invoice(creator, ...)` calls `creator.require_auth()` and `cancel_invoice(id)` calls `invoice.creator.require_auth()`. With a passkey active, tab 2's primary button is **Issue with my Passkey (On-Chain Seller Identity, 0 XLM Fee)**: `POST /api/invoices/prepare-create` returns the auth payload as the WebAuthn challenge, the browser signs it, and `POST /api/invoices/submit-create` submits the fee-bumped transaction, so the invoice's on-chain `creator` is the studio's own `C...` account. Tab 3 then shows **Cancel Invoice with my Passkey (0 XLM Fee)** (`prepare-cancel` / `submit-cancel`), which refunds unreleased escrow to the payer. The **Quick demo: issue via relayer** fallback keeps the zero-setup path: the API's relayer is the creator and the creating browser keeps a per-invoice HMAC `cancelCode`. Checkout and tab 3 label every invoice's creator as "Your passkey smart account", "Passkey smart account" or "Demo relayer (quick demo)". Proof #15 records a live passkey-signed create and cancel.
- **Recovery.** An optional CAP-71 guardian (on by default in the web app) can swap a lost passkey for a new one on the same `C...` address through `delegate_auth`. The guardian can only invoke `rotate_passkey` (direct transfers from the guardian fail with `Error(Auth, InvalidAction)`), but rotation grants future signing power, so see the trust model below.

### USDC settlement

Invoices denominated in EUR are priced with the real EUR/USD rate of the Reflector fiat feed, not with the market price of a euro stablecoin, and settle in Circle Testnet USDC (SAC `CBIEL...DAMA`) or XLM. Contract accounts (`C...`) hold USDC without a trustline; classic `G...` recipients need one, so USDC invoices split to USDC-capable vaults by default, and the API refuses (400 `RecipientNoUsdcTrustline`) a USDC split to a classic account without a USDC trustline, before anything is signed. `fund-demo` buys the demo payer's missing USDC on the Testnet SDEX (`pathPaymentStrictReceive`, bounded `sendMax`, at most 25 USDC per funding) and sends it by SAC transfer. Invoice **#1014** (5.00 EUR billed, 5.3433745 USDC locked, milestones 50/50, split 80/15/5 to the contractor passkey account and two USDC trustline vaults) is left `Funded` for live testing (Proof #16); Proofs #12 and #13 are an earlier USDC invoice settled end to end.

### Getting USDC in and out

- **Anchor (SEP-45 and SEP-24).** The passkey account signs in to the SDF Test Anchor with its own `C...` address: the anchor's `web_auth_verify` runs the account's `__check_auth`, so FaceID replaces the usual `G...` key. The anchor then opens an interactive USDC deposit or withdrawal (1 to 10 USDC on Testnet). `node scripts/prove-anchor-sep45.mjs` records the challenge, the accepted token and both SEP-24 sessions under `anchor` in `deployments/testnet.json`.
- **USDC from another chain (Circle CCTP V2, domain 27).** The checkout builds the `depositForBurnWithHook` parameters for Ethereum, Base, Arbitrum, OP, Polygon or Avalanche testnets, decodes Circle's attestation, checks that the message routes through `CctpForwarder` to the buyer's `C...` account, and relays `mint_and_forward` with the fee sponsored. One passkey tap then pays the invoice.
- **Pay button.** `/embed/waybill-button.js` puts a "Pay with Waybill" link on any website: one script tag, 0 dependencies, 0 network requests.

### CAP-84 `W...` routing

One escrow contract, one address per invoice: invoice `1014` on escrow `CAWJ...RKL5` is paid at `WAWJ...D62HEO`, `1003` at `WAWJ...D5MJII`; `pnpm waybill address <id>` derives any id from the deployment file. `deposit_for_invoice` reads the invoice id from the address itself. A plain SAC `transfer` from any wallet to `W...` can be locked into the invoice afterwards with `reconcile_direct_muxed_deposit(invoice_id, payer, tx_ref)`. Only the escrow arbiter (a key of its own, separate from the fee sponsor) may call it: it first verifies the CAP-67 `transfer` event (`from`, `to`, `to_muxed_id == invoice_id`, `amount`) and passes that transaction's hash as `tx_ref`, which the contract accepts once (`TxAlreadyReconciled` #28). A permissionless reconcile would let someone lock another payer's deposit into an invoice bound to themselves and cancel it.

### Milestone escrow and splits

- **FX lock.** At creation the escrow records a quote: EUR/USD from the Reflector fiat feed, XLM and USDC from the Reflector crypto feed. When a fresh RedStone price for XLM or USDC is more than 200 bps away, the quote fails (`OracleDivergence` #33). At funding the escrow quotes live again, rejects moves beyond the invoice's slippage guard (default 150 bps), stale prices (older than 900 s, 3,600 s for the fiat feed), prices dated more than 60 s in the future (`FuturePriceTimestamp` #27) and USDC or USDT outside $0.98 to $1.02, then locks the amount and rate.
- **Requote.** If the rate moved past the guard before the client paid, the creator refreshes a `Draft` with `requote_invoice` (passkey or `cancelCode`); the invoice, its `W...` address and its link stay the same (Proof #18).
- **Atomic splits with 0 dust.** Each release splits across up to 5 recipients; the last milestone takes the exact remainder and the last recipient absorbs rounding. "0 stroops stranded" is the locked-escrow accounting invariant: per invoice `funded = released + held + refunded`, and per token the contract's tracked balance equals what every invoice still holds. Money that no invoice holds (an overpaid, underpaid, repeated or late direct `W...` transfer) is counted separately as unallocated on `/?view=stats`.
- **Stray deposits go back.** `refund_unallocated_deposit(token, recipient, amount, tx_ref)` returns such a transfer to the account that sent it. It is arbiter-only, limited to `balance - tracked`, so it can never touch a funded invoice, and each `tx_ref` works once (`TxAlreadyReconciled`). The checkout offers it as **Return my deposit** (Proof #17).
- **Contractor protection.** The lead contractor (first split recipient) can `mark_milestone_delivered`; the client then has 7 days to `dispute_milestone`, after which anyone can `claim_milestone_after_review`. While a delivered milestone is in review or disputed, `refund_expired` and `cancel_invoice` fail with `MilestonePendingReview` (#29) or `MilestoneDisputed` (#30). The arbiter settles disputes with `resolve_dispute` within 14 days (`DISPUTE_TIMEOUT_SECS`); after that the dispute stops blocking `refund_expired`, so escrow is never locked forever.
- **Refunds.** Unreleased funds go back to the payer after expiry (permissionless `refund_expired`) or on creator cancellation (`cancel_invoice`).
- **Offline refund exit.** `recovery/waybill-refund-exit.html` is one self-contained file (0 external scripts, 0 stylesheets, 0 CDNs, `default-src 'none'` CSP) that derives any invoice's `W...` address offline and prints the `stellar contract invoke` commands for `get_invoice` and `refund_expired`.
- **Verifiable receipts.** Every funded invoice has a frozen receipt at `/?receipt=<id>` with a canonical SHA-256 fingerprint; **Verify SHA-256 in Browser** rebuilds it from fresh `get_invoice` and `get_receipts` reads and hashes it with `crypto.subtle`.

### Trust model

The API holds four Testnet keys with separate powers: the **fee sponsor** pays fee bumps and Testnet top-ups, the **escrow arbiter** signs `reconcile_direct_muxed_deposit`, `refund_unallocated_deposit` and `resolve_dispute`, the optional **recovery guardian** signs `rotate_passkey` only (gated by a per-account recovery code), and the **relayer channel** is the inner transaction source and the creator of quick-demo invoices. No key can do another key's job; the addresses are under `roleSeparation` in `deployments/testnet.json`. A production deployment should also separate who runs them: a sponsor with budgets and abuse controls, an arbiter service with a service level, and a guardian chosen by the user (a multisig or hardware key). Studios issue invoices from their own passkey accounts, so the relayer is never a creator there.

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
pnpm test                          # Vitest: sdk 129, cli 9, api 233, web 65 (436 tests; web runs in jsdom, no browser)
pnpm test:e2e                      # 27 tests: built API on an ephemeral port vs live Testnet, read-only, 0 XLM
cargo test --workspace             # Rust unit and integration tests (145); 581 tests in total with Vitest
stellar contract build             # 4 Soroban Wasm files
pnpm smoke                         # live Testnet API smoke test, 42 checks (starts the API on a free port; see below)
pnpm heartbeat                     # 15 read-only live checks appended to deployments/live-runs.json
pnpm hygiene                       # repo hygiene gate, including the 0-CDN recovery page audit
pnpm build:recovery                # regenerate recovery/waybill-refund-exit.html only
pnpm waybill status                # CLI, see below
pnpm deploy:testnet                # redeploy everything and re-record proofs
pnpm extend:ttl                    # extend code, instance and invoice TTLs (default +700,000 ledgers)
node scripts/prove-passkey-seller.mjs   # re-record Proof #15 (passkey-signed create_invoice and cancel_invoice)
node scripts/create-usdc-showcase.mjs   # create and fund a new USDC showcase invoice (Proof #16)
node scripts/prove-anchor-sep45.mjs     # sign in to the SDF Test Anchor with a passkey account (SEP-45, SEP-24)
```

`pnpm smoke` needs no secrets. In a fresh clone without `.env` the API runs with ephemeral keys, so its arbiter key is not the deployed escrow arbiter. The smoke test detects this, checks that reconcile answers 409 `ArbiterNotManaged` and that a draft cancels only with its `cancelCode`, and reports the 4 arbiter-signed checks as SKIP: 39 passed, 0 failed, 4 skipped. With the deployer's `.env` all 42 checks run end to end.

## CLI

```text
$ pnpm waybill status
Stellar Testnet  protocol 30  ledger 6401505
Reflector        EUR/USD $1.0685  USDC $0.9999  XLM $0.1141
RedStone         XLM $0.1138  USDC $0.9997  (within 200 bps)
Oracle guard     fresh  USDC peg healthy
Escrow           19 invoices, 13 funded, 8 completed, 3 direct reconciliations, next id 1020

$ pnpm waybill quote --currency EUR --amount 250 --pay XLM
250.00 EUR = 2,340.6219497 XLM

$ pnpm waybill address 1003
WAWJTYECUID75CTAJA6GQ4VQZMII2I7Z37DA7QJJU5ZS66ZKLVRMQAAAAAAAAAAD5MJII

$ pnpm waybill verify-passkey
on-chain secp256r1_verify (waybill-account-factory.verify_assertion, RP ID waybill.local pinned): true  cpu 3720920
wrong-origin assertion (rpId waybill-login.evil, same key): rejected with RpIdMismatch
```

Also `pnpm waybill invoice <id>` for live invoice, milestone and receipt data. Output above is from a real run; prices move.

## Live Testnet deployment

| Contract | Contract id | Wasm |
| --- | --- | --- |
| `waybill-fx-guard` | [`CCITDHEQ3T23R4XUSGHKLDT73HCSVPJTWJCVADMGSVBAANOFLLXWV7G3`](https://stellar.expert/explorer/testnet/contract/CCITDHEQ3T23R4XUSGHKLDT73HCSVPJTWJCVADMGSVBAANOFLLXWV7G3) | 19,205 B |
| `waybill-account-factory` | [`CCW5M7KBEITQK7NURBXAJWDSXL344KUAS7GL4XGD4DQE7MYORBD2KIKL`](https://stellar.expert/explorer/testnet/contract/CCW5M7KBEITQK7NURBXAJWDSXL344KUAS7GL4XGD4DQE7MYORBD2KIKL) | 10,523 B |
| `waybill-escrow` | [`CAWJTYECUID75CTAJA6GQ4VQZMII2I7Z37DA7QJJU5ZS66ZKLVRMRKL5`](https://stellar.expert/explorer/testnet/contract/CAWJTYECUID75CTAJA6GQ4VQZMII2I7Z37DA7QJJU5ZS66ZKLVRMRKL5) | 41,257 B |
| `waybill-passkey-account` | one instance per user, deployed by the factory (Wasm `225742d1...f91a`) | 14,080 B |

All 4 deployed Wasm hashes match `stellar contract build` byte-for-byte. `scripts/extend-ttl.mjs` extended the code entries, the contract instances, the passkey accounts and the recorded invoices to ledger 7,101,229 or later (about 1 February 2027).

References: Reflector crypto feed `CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63`, Reflector fiat feed `CCSSOHTBL3LEWUCBBEB5NJFC2OKFRC74OWEIJIZLRJBGAAU4VMU5NV4W`, RedStone adapter `CBIHT4HVRIT5OMVLSXZ44J2ZAXYBDDGOSCN3LTN2DOC6SWHDS5IP6BK3`, Circle `CctpForwarder` `CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ`, native XLM SAC `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`, Testnet USDC SAC `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`. USDC split vaults (receive-only `G...` accounts with a USDC trustline): tax `GAQL...VOS3`, studio ops `GDVC...OPL7`.

### Proof transactions

Recorded in `deployments/testnet.json` by `scripts/deploy-testnet.mjs` (1 to 11, 14, 17, 18), `scripts/prove-usdc-invoice.mjs` (12, 13), `scripts/prove-passkey-seller.mjs` (15) and `scripts/create-usdc-showcase.mjs` (16). CPU is the enforcing-mode simulation of the submitted transaction; `__check_auth` is the difference between the enforcing pass (with the passkey signature) and the recording pass (without), so it approximates the cost of WebAuthn verification.

| # | What it proves | Tx | CPU instructions | `__check_auth` | Fee bump |
| --- | --- | --- | --- | --- | --- |
| 1 | `fx-guard.quote_settlement`: 25 EUR to XLM from the Reflector fiat EUR/USD rate and the Reflector XLM price, cross-checked against RedStone | [994f7b7046ae...](https://stellar.expert/explorer/testnet/tx/994f7b7046aef22f7bb2d646fd70648da4b1c31bd6824fbfc6908637a58ee508) | 3,870,915 |  | no |
| 2 | `account-factory.deploy_passkey_account`: demo payer passkey account, pinned to RP ID `waybill.local` | [872d5acee110...](https://stellar.expert/explorer/testnet/tx/872d5acee110d0306e881e318786d90a11d475ee9a346a3294af6ffc92df6f80) | 1,623,676 |  | yes |
| 3 | `account-factory.deploy_passkey_account`: contractor passkey account, pinned to RP ID `waybill.local` | [0140f46c091a...](https://stellar.expert/explorer/testnet/tx/0140f46c091a423237c36c2237187b369432b72e5c6912b1451f0c9c0fa5de4a) | 1,623,676 |  | yes |
| 4 | `escrow.create_invoice` #1001: 25 EUR, milestones 50/50, split 80/15/5 | [65ee88c61724...](https://stellar.expert/explorer/testnet/tx/65ee88c61724a394f723e38993de3786b60fd548b4310bc290eb590a76cece92) | 5,045,471 |  | no |
| 5 | `escrow.deposit_for_invoice` #1001: XLM to `WAWJ...D5FIKI`, no memo, passkey-signed | [054e79e6a8b6...](https://stellar.expert/explorer/testnet/tx/054e79e6a8b624aa3ac0602a48126a10cd428a991d4bef5540e2faeef0ba461a) | 9,523,708 | 3,277,398 | yes |
| 6 | `escrow.release_milestone` #1001 m0: WebAuthn `secp256r1` `__check_auth`, gasless `FeeBumpTransaction` | [eb5941a509f9...](https://stellar.expert/explorer/testnet/tx/eb5941a509f942a1b60bef58256448d8d8836fbdbed123e8847f202f89df02f3) | 6,125,486 | 3,231,000 | yes |
| 7 | `escrow.release_milestone` #1001 m1: invoice Completed, 3-way split with 0 stroop dust | [812059a0dbb3...](https://stellar.expert/explorer/testnet/tx/812059a0dbb3ad37ecd147ae1351c5bb8c76f73e3aac28971d216521cc972e72) | 6,260,101 | 3,228,181 | yes |
| 8 | Plain SAC `transfer` from an external wallet straight to invoice #1002's `W...` address | [b3a893690022...](https://stellar.expert/explorer/testnet/tx/b3a893690022e74a449f4abb765846c814d6a05f321ff88b3faa9804924af1be) | 274,328 |  | no |
| 9 | `escrow.reconcile_direct_muxed_deposit` #1002: arbiter-signed memo-less reconciliation with Proof #8 tx hash as single-use `tx_ref` | [38e6ce7d2e4f...](https://stellar.expert/explorer/testnet/tx/38e6ce7d2e4f7d55804ca4c2ddc93797a6f60243f5a9faa173b03f739be99ee9) | 6,524,645 |  | no |
| 10 | `escrow.deposit_for_invoice` #1003: funded and left open for live release testing | [5122cd16f0ef...](https://stellar.expert/explorer/testnet/tx/5122cd16f0ef7dce7988c1b686c4f4774f50e8154d9194334c8c08970a52f016) | 9,567,342 | 3,278,064 | yes |
| 11 | `passkey-account.verify_assertion_preview` on the RP-ID-pinned demo payer: `waybill.local` verifies; `waybill-login.evil` rejected with `RpIdMismatch` (#26) | [c0983a726533...](https://stellar.expert/explorer/testnet/tx/c0983a726533d14d7c6e0121621ecf797da988801e95e7c7f2d4ffaa1024cbc7) | 3,754,724 |  | no |
| 12 | `escrow.deposit_for_invoice` #1006: live Testnet **USDC** (`2.50 EUR` in Circle USDC), passkey-signed | [8a2ec8240ab9...](https://stellar.expert/explorer/testnet/tx/8a2ec8240ab993192345a48cb0aefbb68ccfba002d6ab5617e8a90366731bff2) | 9,547,669 | 3,274,316 | yes |
| 13 | `escrow.release_milestone` #1006 final milestone: live **USDC** invoice `Completed`, 80/20 split to passkey contractor + studio with 0 stroop dust | [760ac0fb5ecc...](https://stellar.expert/explorer/testnet/tx/760ac0fb5ecc696ad5df2c0becc2aad311f9a4a4b6b3dbb23c4b83f81cef978b) | 6,109,506 | 3,234,904 | yes |
| 14 | `passkey-account.rotate_passkey` on `CC6S...3YKE`: live **CAP-71** guardian recovery via `delegate_auth` (`ADDRESS_WITH_DELEGATES`), same `C...` address; guardian SAC transfer rejected | [82059f07cedb...](https://stellar.expert/explorer/testnet/tx/82059f07cedb23ffbb22d717b8d0dc77032e9e61e4387fe739471f53fb00e4f1) | 2,013,844 |  | yes |
| 15 | **Passkey seller identity**: `escrow.create_invoice` #1007 with the studio passkey account `CDTD...XCX5` as `creator`, then `cancel_invoice` #1007 signed by the same passkey ([cdd73cefca8e...](https://stellar.expert/explorer/testnet/tx/cdd73cefca8e94c64a07a302d1abe97d2b716a9fe03f7b5754d459c51e991662)), refunding the funded 18.7064319 XLM to the payer; the relayer cancel route answered 403 | [c72a566aa3b3...](https://stellar.expert/explorer/testnet/tx/c72a566aa3b3a2e4abb6cd47c02f34375256e690fe05243f494db492acf83505) | 8,984,518 | 3,316,780 | yes |
| 16 | `escrow.deposit_for_invoice` #1014: **USDC showcase**, 5.00 EUR billed and 5.3433745 USDC paid to `WAWJ...D62HEO` after an SDEX top-up ([2339f83b2aca...](https://stellar.expert/explorer/testnet/tx/2339f83b2aca4b301f446c1eaf344f36cc090e2f34ba84165e0f319312cbc6ad)), passkey-signed, left `Funded` with 2 unreleased milestones (80/15/5) | [985d22b6dac0...](https://stellar.expert/explorer/testnet/tx/985d22b6dac0afc27c14864cf96e9ac86023bd42cc39decf93717fa5b9bfaca3) | 9,575,939 | 3,266,614 | yes |
| 17 | `escrow.refund_unallocated_deposit`: an underpaid direct transfer to invoice #1004 ([57a88eec0f53...](https://stellar.expert/explorer/testnet/tx/57a88eec0f531e638ddf071f1ae5237084051fcc99c4982f180c4262387df936)) returned in full, 116.8309957 XLM, to its sender; a second refund of the same transfer fails with `TxAlreadyReconciled` (#28) | [5dc64d7036dd...](https://stellar.expert/explorer/testnet/tx/5dc64d7036dd25d4802e41d56668c9d1c2554fe6076e852eb7a5f6c4d8bd4efe) | 1,995,680 |  | yes |
| 18 | `escrow.requote_invoice` #1005: the creator refreshes the quote of a `Draft` from the live FX guard | [5cc08921493b...](https://stellar.expert/explorer/testnet/tx/5cc08921493bb8562a2fc21de1e90ca2094530cf5577888d3c83993985f8028c) | 4,986,645 |  | no |

In tx 6 the fee-bump fee source is the sponsor, the inner source is the relayer `GCTE...NCJO`, and the passkey account's XLM balance did not change. Tx 7 paid out exactly the funded 2,336,619,915 stroops with 0 dust. Before #1014 was recorded, `create-usdc-showcase.mjs` simulated both releases and checked that all 3 recipients can be paid. The recorded invoices are #1001 (Completed), #1002 (Funded by direct transfer), #1003 (Funded, XLM showcase), #1004 and #1005 (Draft, refund and requote proofs) and #1014 (Funded, USDC showcase).

## Using the app

The header carries the **Plain | Technical** toggle (persisted, mirrored in `?mode=plain|technical`), a **Live Stats** link and the network badges. Below 768 px the header stacks into a brand row and an action row and the 4 tabs become a 2 x 2 grid; from 768 px both are single rows. No page scrolls sideways at 390 or 1440 px.

1. **Passkey Wallet.** Create a biometric or instant passkey; the account is deployed with 0 XLM user fee, pinned to the page's RP ID, and receives 300 Testnet XLM of settlement funds. **Attach CAP-71 Recovery Guardian** is checked by default and returns a recovery code. **Sign & Verify On-Chain** shows a real assertion verified by the deployed account. **Lost Device? Recover Account (CAP-71 Guardian Rotation)** rotates to a fresh key on the same `C...` address.
2. **Issue & Fund Invoice.** The **Cross-Border Fee & FX Savings Calculator** compares a bank wire ($35 + 3.5% FX spread), a card processor (2.9% + $0.30 + 1.5% FX markup) and Waybill ($0.00 payer gas, 0% protocol FX markup (excludes third-party fiat on/off-ramp fees)) at live Reflector rates; the wire and card figures are typical published retail benchmarks, not quotes. *Single Invoice* defaults to 10 EUR settled in USDC; issue it with your passkey or the relayer, then pay its `W...` address with the demo payer (which buys its missing USDC on the SDEX first) or your own passkey. *Payroll Batch* creates one invoice, `W...` address and Pay Link per contractor.
3. **Milestones & Escrow.** A strip of live showcase invoices (#1003 in XLM, #1014 in USDC) sits above the list, which opens on #1003. Automated test runs (`Smoke...`, `QA...`) sit behind **Show automated test runs (N)**. The **Tax & Split Summary** totals every funded invoice from on-chain receipts with a **0 stroops stranded** badge. Approve milestones with a passkey, mark delivered, dispute or claim after review, and cancel: **Cancel Invoice with my Passkey (0 XLM Fee)** for invoices your passkey issued, or **Cancel unreleased invoice** with the stored `cancelCode` for relayer-issued ones. The same creators can refresh the rate of an unpaid draft. Export bookkeeping CSV, receipts as JSON or CSV, print, share a verified receipt or download the offline recovery HTML.
4. **On-Chain Proofs.** Contracts, the 18 proof transactions (with their related transactions), RP ID pinning, TTL horizon, the offline refund exit, signed webhooks and the Testnet vs Mainnet scope table.

## API

The full route list is at `/llms.txt`. Routes for the flows above:

| Route | Purpose |
| --- | --- |
| `POST /api/invoices/create` | Quick demo: the relayer is the creator; returns the invoice, its live quote and a one-time 32-character `cancelCode` (`HMAC-SHA256(channel seed, "waybill-invoice-cancel-v1\|" \|\| id)`). |
| `POST /api/invoices/prepare-create` | Same body plus `creatorAccount` (a deployed `C...` passkey account): simulates `create_invoice` with that creator and returns `{ prepareId, challengeHex32, challengeBase64Url, signer, action }`. 400 `CreatorNotPasskey` for any other creator. |
| `POST /api/invoices/submit-create` | `{ prepareId, signatureHex64, authenticatorDataHex, clientDataJsonBase64 }`: attaches the assertion, fee-bumps and submits; returns `{ invoiceId, muxedAddress, creator, txHash, tx, quote }` with `creator === creatorAccount` and no `cancelCode`. |
| `POST /api/invoices/:id/prepare-cancel`, `.../submit-cancel` | `cancel_invoice` signed by `invoice.creator`'s passkey, fee-bumped; refunds unreleased escrow to the payer. 409 `CreatorNotPasskey` for relayer-created invoices, 409 `InvalidInvoiceState` when `Completed` or `Refunded`. A prepare id only submits through its own action and invoice (409 `PrepareMismatch`). |
| `POST /api/invoices/:id/cancel` | Relayer-created invoices only, with `{ cancelCode }` (403 `InvalidCancelCode` without it). `POST /api/invoices/:id/refund` with `execute: true` needs the same code. |
| `POST /api/invoices/:id/prepare-requote`, `.../submit-requote`, `.../requote` | `requote_invoice` on an unpaid draft: signed by the creator's passkey, or with `{ cancelCode }` for relayer-created invoices. |
| `POST /api/invoices/:id/fund-demo`, `.../fund/prepare`, `.../fund/submit` | Demo payer or browser passkey funding to the `W...` address. For USDC the sponsor buys the shortfall plus 0.5 USDC on the SDEX (at most 25 USDC) and returns the top-up as `topUpTxHash`. `fund-demo` only funds invoices up to 50 EUR / 55 USD (`invoice_amount_e7 <= 500_000_000` EUR, `<= 550_000_000` USD), otherwise 400 `DemoAmountLimitExceeded`; `fund/prepare` only tops a passkey up within the same ceiling, and above it the passkey must already hold the funds. |
| `POST /api/invoices/:id/release/prepare`, `.../release/submit`, `.../release` | Passkey-signed or demo milestone release. |
| `POST /api/invoices/:id/milestones/:idx/deliver/prepare`, `.../dispute/prepare`, `POST /api/invoices/:id/milestones/submit`, `.../milestones/:idx/claim` | Contractor review window. |
| `POST /api/invoices/:id/reconcile` | Arbiter-signed reconcile of a plain SAC transfer to `W...` after its transfer event is verified (403 `PayerNotVerified`, 409 `TxAlreadyReconciled`, 409 `ArbiterNotManaged`). |
| `POST /api/invoices/:id/refund-unallocated` | `{ payer }`: finds the transfers this sender made to the invoice's `W...` address and returns what no invoice holds, only to that sender (409 `NothingToRefund`, 409 `ReconcilableDeposit` when the deposit can still pay the invoice). |
| `GET /api/anchor/info`, `POST /api/anchor/sep45/challenge`, `.../sep45/token`, `.../sep24/interactive` | SDF Test Anchor sign-in with a passkey account, USDC deposit and withdrawal. |
| `GET /api/cctp/config`, `GET /api/cctp/attestation/:domain/:txHash`, `POST /api/cctp/receive` | Circle CCTP V2: live contract check, decoded attestation, relayed `mint_and_forward`. |
| `POST /api/passkey/deploy`, `GET /api/passkey/:accountId`, `POST /api/passkey/rotate` | Passkey account deployment, live `get_signer`, CAP-71 guardian rotation (needs the recovery code). |
| `GET /api/invoices/:id/receipt` | Canonical receipt JSON and its SHA-256 fingerprint. |

Upstream errors from RPC or Horizon are returned as readable text with code `UpstreamError`, never as `[object Object]`.

## Scope and limits

| Area | Testnet today | Not done |
| --- | --- | --- |
| Contracts | Deployed and exercised on Testnet | No Mainnet deployment, no external audit |
| Settlement | USDC (default) and XLM end to end: Proofs 12, 13 and 16, and `fund-demo` buys Testnet USDC on the SDEX from the browser | EUR invoices settle in USDC or XLM priced at the Reflector fiat EUR/USD rate; native EURC settlement waits for a Testnet EURC SAC with usable liquidity. At most 25 USDC per demo funding; thin SDEX liquidity answers with a readable 409 or 502 |
| Fees and FX | 0 XLM user fees (sponsor fee bumps) and 0% protocol FX markup at the Reflector mid-market rate | Third-party fiat on/off-ramp fees are outside Waybill and not included in the savings calculator |
| Seller identity | Studios can issue and cancel from their own passkey account (Proof #15) | The relayer quick-demo path is kept for zero-setup testing; its cancel code lives in the creating browser |
| Passkey recovery | CAP-71 guardian rotation; the guardian can only invoke `rotate_passkey`, but rotation grants future signing power | On Testnet the guardian is an API key of its own, gated by a per-account recovery code; production should use an independent multisig or hardware guardian |
| Demo payer | Server-held Testnet software passkey so anyone can pay without a biometric device; its release button says **as Demo Client (Server Test Key)**. Sponsor-paid funding (`fund-demo`, `simulate-external`, passkey top-ups) is capped at 50 EUR / 55 USD per invoice (400 `DemoAmountLimitExceeded`) | Would not exist in production; larger invoices need the payer's own Testnet funds |
| Slippage | `waybill-escrow` quotes live FX at funding and rejects drift from the recorded quote beyond `max_slippage_bps` (default 150 bps, up to 1,000 bps at creation); the creator refreshes a drifted draft with `requote_invoice` | A requote needs the creator's signature, so a payer who meets a drifted draft waits for the studio |
| Direct transfers | Reconciled by the escrow arbiter after it verifies the transfer event; what no invoice holds is returned to its sender; single-use `tx_ref` for both | The arbiter is trusted to verify; RPC keeps events for about 7 days; see `SECURITY.md` |
| Disputes | 7-day review window; arbiter decides within a 14-day on-chain timeout | No independent arbitration service; a silent arbiter means the payer side wins by default (refund after expiry) |
| Smoke test | `pnpm smoke` needs no secrets: 39 passed, 0 failed, 4 skipped | All 42 checks need the deployer's `.env`, which holds the deployed escrow arbiter key |
| External wallets | `stellar` CLI 30 and `@stellar/stellar-sdk` 17.5 send SAC transfers to `W...` addresses today; the checkout shows a ready-to-copy `stellar contract invoke ... -- transfer --to W...` command, a SEP-0007 URI, and a server-held Testnet wallet that simulates the transfer (XLM only, up to 50 EUR / 55 USD) | Consumer browser wallets and exchanges still need CAP-84 muxed contract support to pay `W...` addresses directly |
| Biometric passkeys | Real WebAuthn; needs `localhost` or an https domain as relying party | IP-address origins (such as 127.0.0.1) cannot use platform passkeys, so the app offers the instant P-256 key there |

## Additional integrations

- **Live stats and heartbeat.** `/?view=stats` shows cumulative on-chain totals, the 0-stroops-stranded invariant per asset, unallocated balances, the TTL horizon and live Reflector prices, each with a SHA-256 fingerprint the browser recomputes. `pnpm heartbeat` appends 15 read-only live runs (0 XLM) to `deployments/live-runs.json`.
- **Signed webhooks.** Mutations emit `invoice.created`, `invoice.requoted`, `invoice.funded`, `milestone.released`, `invoice.completed`, `invoice.refunded` and `invoice.reconciled`, signed as `X-Waybill-Signature-256: sha256=<HMAC-SHA256 of the raw payload>` (`WAYBILL_WEBHOOK_SECRET`, or a random per-process key). `GET /api/webhooks/events`, `POST /api/webhooks/verify` and `POST /api/webhooks/test`.
- **Telegram bot and Mini App.** An optional read-only bot (`@waybill_pay_bot`, `POST /api/telegram/webhook`) answers `/start`, `/help`, `/quote`, `/invoice`, `/stats` and `/proofs` with HTML cards (every dynamic string escaped) and spends 0 XLM. Anything that moves funds opens the Mini App through a self-hosted bridge (`apps/web/src/telegramWebApp.ts`, no external script). Settings live in `.env` (`WAYBILL_TELEGRAM_BOT_TOKEN`, `WAYBILL_TELEGRAM_WEBHOOK_SECRET`, `WAYBILL_PUBLIC_ORIGIN`).
- **Agent discovery.** `/llms.txt` and `/.well-known/waybill.json` list contracts, routes, seller identity flows, showcase invoices, webhook spec and every proof transaction, built from the live origin.

## Repository layout

```text
contracts/   waybill-types, waybill-fx-guard, waybill-passkey-account, waybill-account-factory, waybill-escrow
packages/    sdk (@waybill/sdk), cli (@waybill/cli)
apps/        api (Express relayer, Telegram webhook, static host), web (React 19, Vite, Tailwind 4, Vitest + jsdom tests)
scripts/     deploy-testnet, prove-usdc-invoice, prove-passkey-seller, prove-anchor-sep45, create-usdc-showcase, extend-ttl, smoke-test, run-live-heartbeat, check-hygiene, build-recovery
recovery/    waybill-refund-exit.html (generated, committed, works offline)
tests/e2e/   waybill.e2e.test.mjs (pnpm test:e2e)
deployments/ testnet.json, live-runs.json (heartbeat log)
```

See `ARCHITECTURE.md`, `SECURITY.md`, `AUDIT_REPORT.md` and `DIFFICULTIES.md` (engineering problems I hit on Testnet and how they were fixed) for details. License: MIT.

## Development timeline

Waybill was developed locally and tested against Stellar Testnet before the initial commit.
The repository history therefore starts with a working codebase; the later commits are the fixes described in `AUDIT_REPORT.md`.

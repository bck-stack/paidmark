# Paidmark technical reference

[Back to the README](../README.md)

Paidmark is invoicing and milestone escrow for freelancers and studios on Stellar Protocol 30. A studio bills a client in EUR or USD. The client pays in Circle EURC (the default for EUR invoices, at face value), Circle USDC or XLM from a passkey smart account that holds 0 XLM for fees. Every invoice has its own CAP-84 `W...` deposit address, so no memo is ever needed, and each milestone release splits the money atomically between contractor, tax vault and studio accounts. The studio itself can also be a passkey smart account: its own `C...` address signs `create_invoice` and `cancel_invoice` as the on-chain seller.

## How it works

### Invoicing and client checkout

The invoice builder (tab 2) bills EUR or USD. EUR invoices settle one to one in EURC by default, USD invoices in USDC, and XLM is another rail; **EUR -> USDC demo** and **EUR -> XLM demo** fill in both. It shows the live Reflector quote, milestones (up to 5), the split (up to 5 recipients) and **Who decides a dispute**: Paidmark, or an address that studio and client agreed on. Each invoice gets a shareable client checkout at `/?invoice=<id>`, with a QR code that opens it on a phone: status, amount, the ways to pay, live quote with the slippage guard, the invoice's `W...` address, milestones, split recipients and who issued the invoice. A client who opens the link for the first time presses **Pay with Face ID or Fingerprint**: that makes a passkey on the device, opens the smart account and pays from it, without a wallet, a seed phrase or a fee. The other ways are **Pay with my Passkey (Gasless)** for a returning client, **Pay Gaslessly on Testnet (Demo Payer)**, **Any Stellar Wallet** and **Bank or Other Chain**. With the Freighter (Varial) extension the client signs the deposit once (`signAuthEntry`), the sponsor pays the network fee, and the same key approves the milestones later. From every other wallet the payer enters the account that owns the payment and gets a deposit address of their own (`C...`) with a QR code, a SEP-0007 `web+stellar:pay` link and a ready-to-copy `stellar` CLI command, never a memo. The page watches that address and locks the payment by itself once it covers the invoice; it also says how much is missing after a partial payment, and what was too much goes back to the payer in a second transaction (**Let it pay 0.50 too much** shows that with the demo wallet). The address belongs to one invoice and one payer; the browser derives it by itself and compares it with the server's answer. A client who only has euros in a bank opens **Bank or Other Chain** on a USDC invoice: the account signs in to the SDF Test Anchor, the deposit runs in the anchor's own window, and the invoice is paid when the USDC arrives.

After the payment the page becomes a review: what was delivered and when, the SHA-256 on the ledger, a preview, the time left, **Approve & Release** and **Something is wrong**. A client who closes the page can still be told: **Tell me in Telegram** follows this invoice in the bot, and **Put the deadline in my calendar** saves an `.ics` file made in the browser. On demo invoices the studio is a small program with its own passkey account. It hears about the payment through its webhook, delivers a watermarked preview with `mark_milestone_delivered`, and hands over the file only after it is paid; the page compares that file with the hash on the ledger. When a visitor disputes, the two buttons of the arbiter appear, so both outcomes can be tried.

 Release buttons say who signs: **Approve & Release Milestone with My Passkey (0 XLM Fee)** when the payer is the passkey created in this browser, **Approve & Release Milestone with Freighter (0 XLM Fee)** when a classic `G...` account paid, and **Approve & Release as Demo Client (Server Test Key, 0 XLM Fee)** on showcase invoices paid by the server-held Testnet demo key. Showcase checkouts, tab 1 and tab 2 also offer **Try with your own Passkey (Be the Client)**: without a passkey it points to tab 1; with one, **Create & Open 2 EUR -> USDC Invoice for My Passkey** (or XLM) creates a Draft bound to `payer = your C... account` and opens its checkout, where you click **Pay with my Passkey (Gasless)** and then release with your own key. When an invoice is already `Completed` or `Refunded`, **Open a fresh live demo invoice ->** creates and funds a new one on the same rail (5 EUR in USDC, or 25 EUR in XLM), so there is always a milestone left to approve.

### Passkey seller and buyer identity

- **Buyer.** The payer is a `paidmark-passkey-account`. The contract verifies the full W3C assertion on-chain: User Present flag, `webauthn.get` type, challenge bound to the Soroban authorization payload, then `secp256r1_verify` over `SHA-256(authenticatorData || SHA-256(clientDataJSON))`. An account can pin its relying party (`rp_id_hash = SHA-256(rpId)`); an assertion made for another origin fails with `RpIdMismatch` (#26). The factory derives each address from a salt over `credential_id`, `public_key`, `rp_id_hash` and `guardian`, so nobody can squat an address with another key, guardian or RP ID, and the API refuses (409 `AccountParamsMismatch`) to hand back an existing account whose guardian or RP ID differs.
- **Seller.** `paidmark-escrow.create_invoice(creator, ...)` calls `creator.require_auth()` and `cancel_invoice(id)` calls `invoice.creator.require_auth()`. With a passkey active, tab 2's primary button is **Issue with my Passkey (On-Chain Seller Identity, 0 XLM Fee)**: `POST /api/invoices/prepare-create` returns the auth payload as the WebAuthn challenge, the browser signs it, and `POST /api/invoices/submit-create` submits the fee-bumped transaction, so the invoice's on-chain `creator` is the studio's own `C...` account. Tab 3 then shows **Cancel Invoice with my Passkey (0 XLM Fee)** (`prepare-cancel` / `submit-cancel`), which refunds unreleased escrow to the payer. The **Quick demo: issue via relayer** fallback keeps the zero-setup path: the API's relayer is the creator and the creating browser keeps a per-invoice HMAC `cancelCode`. Checkout and tab 3 label every invoice's creator as "Your passkey smart account", "Passkey smart account" or "Demo relayer (quick demo)". Proof #15 records a live passkey-signed create and cancel.
- **Recovery.** An optional CAP-71 guardian (on by default in the web app) can swap a lost passkey for a new one on the same `C...` address through `delegate_auth`. The guardian can only invoke `rotate_passkey` (direct transfers from the guardian fail with `Error(Auth, InvalidAction)`), but rotation grants future signing power, so see the trust model below.

### USDC and EURC settlement

Invoices denominated in EUR are priced with the real EUR/USD rate of the Reflector fiat feed, not with the market price of a euro stablecoin, and settle in Circle Testnet USDC (SAC `CBIEL...DAMA`) or XLM. In Circle Testnet EURC (SAC `CCUUD...MCGZ`) an EUR invoice settles at face value: the guard reads no price, 2 EUR are exactly 2 EURC (Proofs 22 and 23), and USD invoices cannot choose it. The demo payer's EURC comes from a stock filled at Circle's faucet, because Testnet EURC has no market on the SDEX. Contract accounts (`C...`) hold USDC without a trustline; classic `G...` recipients need one, so USDC invoices split to USDC-capable vaults by default, and the API refuses (400 `RecipientNoUsdcTrustline`) a USDC split to a classic account without a USDC trustline, before anything is signed. `fund-demo` buys the demo payer's missing USDC on the Testnet SDEX (`pathPaymentStrictReceive`, bounded `sendMax`, at most 25 USDC per funding) and sends it by SAC transfer. Invoice **#1009** (5.00 EUR billed, 5.3435710 USDC locked, milestones 50/50, split 80/15/5 to the contractor passkey account and two USDC trustline vaults) is left `Funded` for live testing (Proof #16); Proofs #12 and #13 are an earlier USDC invoice settled end to end.

### Getting USDC in and out

- **Anchor (SEP-45 and SEP-24).** The passkey account signs in to the SDF Test Anchor with its own `C...` address: the anchor's `web_auth_verify` runs the account's `__check_auth`, so FaceID replaces the usual `G...` key. The anchor then opens an interactive USDC deposit or withdrawal (1 to 10 USDC on Testnet). The page follows the transfer, and for a withdrawal one passkey tap sends the USDC the anchor waits for. Both directions were completed on the hosted app: [2.7 USDC in](https://stellar.expert/explorer/testnet/tx/1b3ef7ed3f6134b6e89faf2a3a1d11d8e9ad0e51f1600ba750aff80cd987e359), [1 USDC out to a test bank account](https://stellar.expert/explorer/testnet/tx/72265157709e2920b39bf405af4dcdf3d19a91f70c6352da75564410352c8820). `node scripts/prove-anchor-sep45.mjs` records the challenge, the accepted token and both SEP-24 sessions under `anchor` in `deployments/testnet.json`.
- **USDC from another chain (Circle CCTP V2, domain 27).** The checkout builds the `depositForBurnWithHook` parameters for Ethereum, Base, Arbitrum, OP, Polygon or Avalanche testnets, decodes Circle's attestation, checks that the message routes through `CctpForwarder` to the buyer's `C...` account, and relays `mint_and_forward` with the fee sponsored. One passkey tap then pays the invoice. A complete run on the hosted app took 68 seconds from opening the page to the released milestone: [burn on Base Sepolia](https://sepolia.basescan.org/tx/0x1c0943614b27de300c6074026b5f6adc14a5554f65e76266c90eccdcf25d88ca), [mint on Stellar](https://stellar.expert/explorer/testnet/tx/7209ca4f3e35f94c7014944f5d67ad32c61ec854ccaef93ee9c8175cfa351255), [invoice paid](https://stellar.expert/explorer/testnet/tx/dffbe5bc9df18e5106e23de5e30e1ae10e747ca181ae6f5a31b3baeee28fe83e), [milestone released](https://stellar.expert/explorer/testnet/tx/409a76f13ab92f4e0bb9e23f8d4b0940ec0982e856bfa13b5cb562017ab2658b).
- **Pay button.** `/embed/paidmark-button.js` puts a "Pay with Paidmark" link on any website: one script tag, 0 dependencies, 0 network requests.

### Paying from any wallet

A passkey signs `deposit_for_invoice`; a normal wallet can only send tokens. For those payers the escrow derives an address from the invoice id and the payer (`deposit_box(invoice_id, payer)`), and any wallet that can send XLM or USDC to a contract address can pay it. `fund_from_box` then locks the balance into that invoice, and `refund_box` returns money that came too late or twice to that payer. Both can be called by anyone and need no signature from the arbiter or the payer, because the address itself says whose money it is and what it is for. The browser derives the address on its own and refuses to show one the server disagrees with (Proofs #19 and #20).

### CAP-84 `W...` routing

One escrow contract, one address per invoice: invoice `1009` on escrow `CDXS...QO3X` is paid at `WDXS...D6F2FU`, `1003` at `WDXS...D5MH6S`; `pnpm paidmark address <id>` derives any id from the deployment file. `deposit_for_invoice` reads the invoice id from the address itself. A plain SAC `transfer` sent to `W...` itself can be locked into the invoice afterwards with `reconcile_direct_muxed_deposit(invoice_id, payer, tx_ref)`. Only the escrow arbiter (a key of its own, separate from the fee sponsor) may call it: it first verifies the CAP-67 `transfer` event (`from`, `to`, `to_muxed_id == invoice_id`, `amount`) and passes that transaction's hash as `tx_ref`, which the contract accepts once (`TxAlreadyReconciled` #28). A permissionless reconcile would let someone lock another payer's deposit into an invoice bound to themselves and cancel it.

### Milestone escrow and splits

- **FX lock.** At creation the escrow records a quote: EUR/USD from the Reflector fiat feed, XLM and USDC from the Reflector crypto feed. Every price has a second source, Chainlink for EUR and RedStone for XLM and USDC; when a fresh second price is more than 200 bps away, the quote fails (`OracleDivergence` #33). At funding the escrow quotes live again, rejects moves beyond the invoice's slippage guard (default 150 bps), stale prices (older than 900 s, 3,600 s for the fiat feed), prices dated more than 60 s in the future (`FuturePriceTimestamp` #27) and USDC or USDT outside $0.98 to $1.02, then locks the amount and rate.
- **Requote.** If the rate moved past the guard before the client paid, the creator refreshes a `Draft` with `requote_invoice` (passkey or `cancelCode`); the invoice, its `W...` address and its link stay the same (Proof #18).
- **Atomic splits with 0 dust.** Each release splits across up to 5 recipients; the last milestone takes the exact remainder and the last recipient absorbs rounding. "0 stroops stranded" is the locked-escrow accounting invariant: per invoice `funded = released + held + refunded`, and per token the contract's tracked balance equals what every invoice still holds. Money that no invoice holds (an overpaid, underpaid, repeated or late direct `W...` transfer) is counted separately as unallocated on `/?view=stats`.
- **Stray deposits go back.** Money in a deposit box returns through `refund_box`, without a trusted party. For a transfer to the shared `W...` address, `refund_unallocated_deposit(token, recipient, amount, tx_ref)` returns such a transfer to the account that sent it. It is arbiter-only, limited to `balance - tracked`, so it can never touch a funded invoice, and each `tx_ref` works once (`TxAlreadyReconciled`). The checkout offers both as **Return my deposit** (Proofs #17 and #20).
- **Contractor protection.** The lead contractor (first split recipient) can `mark_milestone_delivered` with the SHA-256 of the file, one milestone at a time; the client then has 7 days to `dispute_milestone`, after which anyone can `claim_milestone_after_review`. While a delivered milestone is in review or disputed, `refund_expired` and `cancel_invoice` fail with `MilestonePendingReview` (#29) or `MilestoneDisputed` (#30). The arbiter settles disputes with `resolve_dispute` within 14 days (`DISPUTE_TIMEOUT_SECS`). An invoice can name its own arbiter when it is created, any account that is neither the payer nor a recipient; then only that account can decide, on the invoice's own page with its passkey, and the escrow's arbiter cannot (Proof #24): either the milestone is paid, or everything still held returns to the client in the same transaction (Proof #21). After 14 days without a decision the dispute stops blocking `refund_expired`, so escrow is never locked forever.
- **Refunds.** Unreleased funds go back to the payer after expiry (permissionless `refund_expired`) or on creator cancellation (`cancel_invoice`).
- **Offline refund exit.** `recovery/paidmark-refund-exit.html` is one self-contained file (0 external scripts, 0 stylesheets, 0 CDNs, `default-src 'none'` CSP) that derives any invoice's `W...` address offline and prints the `stellar contract invoke` commands for `get_invoice` and `refund_expired`.
- **Verifiable receipts.** Every funded invoice has a frozen receipt at `/?receipt=<id>` with a canonical SHA-256 fingerprint; **Verify SHA-256 in Browser** rebuilds it from fresh `get_invoice` and `get_receipts` reads and hashes it with `crypto.subtle`.

### Trust model

The API holds four Testnet keys with separate powers: the **fee sponsor** pays fee bumps and Testnet top-ups, the **escrow arbiter** signs `reconcile_direct_muxed_deposit`, `refund_unallocated_deposit` and, on invoices that name no arbiter of their own, `resolve_dispute`, the optional **recovery guardian** signs `rotate_passkey` only (gated by a per-account recovery code), and the **relayer channel** is the inner transaction source and the creator of quick-demo invoices. No key can do another key's job; the addresses are under `roleSeparation` in `deployments/testnet.json`. A production deployment should also separate who runs them: a sponsor with budgets and abuse controls, an arbiter service with a service level, and a guardian chosen by the user (a multisig or hardware key). Studios issue invoices from their own passkey accounts, so the relayer is never a creator there.

### Webhooks

`POST /api/invoices/create` and `.../submit-create` take a `webhookUrl`. The answer carries `webhook: { endpoint, signingSecret }`; the secret belongs to that invoice and address and is returned once. An invoice is watched until it is completed or refunded.

- **Where events come from.** The API does not send what it believes it did. It reads the events the escrow contract emitted, so a step taken by any other client is reported too, and an API that was down reads what it missed from the ledger.
- **Order and repetition.** Events of one invoice go out in ledger order, each until it is answered with 2xx. A message can come twice; its `id` (`evt_...`, derived from the ledger event) stays the same.
- **Retries.** The wait grows between tries. After 72 hours an endpoint is given up on, and `POST /api/invoices/:id/notifications/retry` starts it again. One slow or dead server does not hold up any other invoice.
- **Signature.** `X-Paidmark-Signature-256: sha256=<HMAC-SHA256 of the raw body>`.
- **Allowed addresses.** `https` on the public internet. The check runs on the address the connection really uses, so a name that later points to a private address is refused. Redirects are not followed.
- **Storage.** Subscriptions and progress are kept in a file (`PAIDMARK_STORE_FILE`) or in a small key-value service (`PAIDMARK_STORE_URL`, `PAIDMARK_STORE_TOKEN`).
- **Demo studio.** `webhookUrl: "demo-studio"` sends the events to a second server inside the API process. It answers 503 while it is switched off (at most 10 minutes) and opens a file per paid milestone. Only this part is a demo; signing, queue and retries are the ones every endpoint gets.

### Audit

`pnpm paidmark audit`, `GET /api/audit` and **Check the books** in tab 4 list every invoice the escrow holds, replay its receipts, and compare three numbers per asset: the sum that should still be held, the balance the contract tracks, and the balance the token contract reports. `pnpm paidmark verify-deployment --wasm-dir target/wasm32v1-none/release` downloads the code from the ledger and compares its hash with the recorded one and with your own build; CI runs it on every push.

## How to run

Docker:

```bash
docker build -t paidmark .
docker run -p 8788:8788 paidmark
```

Other commands:

```bash
pnpm typecheck                     # all TypeScript packages
pnpm test                          # Vitest: sdk 165, cli 11, api 295, web 107 (578 tests; web runs in jsdom, no browser)
pnpm test:e2e                      # 27 tests: built API on an ephemeral port vs live Testnet, read-only, 0 XLM
cargo test --workspace             # Rust unit and integration tests (164); 740 tests in total with Vitest
stellar contract build             # 5 Soroban Wasm files
pnpm smoke                         # live Testnet API smoke test, 42 checks (starts the API on a free port; see below)
pnpm heartbeat                     # 15 read-only live checks appended to deployments/live-runs.json
pnpm hygiene                       # repo hygiene gate, including the 0-CDN recovery page audit
pnpm build:recovery                # regenerate recovery/paidmark-refund-exit.html only
pnpm paidmark status               # CLI, see below
pnpm paidmark audit                # recompute every invoice from its receipts and compare with the money held
pnpm deploy:testnet                # redeploy everything and re-record proofs
pnpm extend:ttl                    # extend code, instance and invoice TTLs (default +700,000 ledgers)
node scripts/prove-passkey-seller.mjs   # re-record Proof #15 (passkey-signed create_invoice and cancel_invoice)
node scripts/create-usdc-showcase.mjs   # create and fund a new USDC showcase invoice (Proof #16)
node scripts/prove-eurc-invoice.mjs     # bill 2 EUR, pay and split exactly 2 EURC; needs Testnet EURC on the sponsor
node scripts/prove-anchor-sep45.mjs     # sign in to the SDF Test Anchor with a passkey account (SEP-45, SEP-24)
```

`pnpm smoke` needs no secrets. In a fresh clone without `.env` the API runs with ephemeral keys, so its arbiter key is not the deployed escrow arbiter. The smoke test detects this, checks that reconcile answers 409 `ArbiterNotManaged` and that a draft cancels only with its `cancelCode`, and reports the arbiter-signed check as SKIP: 42 passed, 0 failed, 1 skipped. With the deployer's `.env` all 42 checks run end to end.

## Using the app

The first screen is an invoice as the client sees it: **Pay it as your client** writes a 2 EUR invoice to Testnet and opens its checkout, where one more press pays it with a face or fingerprint. **Bill a client of your own** jumps to the invoice form. Inside Telegram, which does not let a page ask for a face or fingerprint, the payment is signed with a key kept in the app instead.

The header carries the **Plain | Technical** toggle (persisted, mirrored in `?mode=plain|technical`) and a **Live Stats** link; live rates, the Telegram bot and the network state are in the footer. Below 768 px the header keeps the name and the toggle and the 4 tabs become a 2 x 2 grid. No page scrolls sideways at 390 or 1440 px.

1. **Passkey Wallet.** Create a biometric or instant passkey; the account is deployed with 0 XLM user fee, pinned to the page's RP ID, and receives 300 Testnet XLM of settlement funds. **Attach CAP-71 Recovery Guardian** is checked by default and returns a recovery code. **Sign & Verify On-Chain** shows a real assertion verified by the deployed account. **Lost Device? Recover Account (CAP-71 Guardian Rotation)** rotates to a fresh key on the same `C...` address.
2. **Issue & Fund Invoice.** The **Cross-Border Fee & FX Savings Calculator** compares a bank wire ($5 + 2.95% in the exchange rate), a card processor (2.9% + $0.30 + 1.5% FX markup), Wise (0.57%), SEPA Instant (free or the price of an ordinary euro transfer) and Paidmark ($0.00 payer gas, 0% protocol FX markup (excludes third-party fiat on/off-ramp fees)) at live Reflector rates. The wire and Wise figures are the quotes for 2,500 USD to EUR in Wise's public price comparison on 24 December 2026, the card figure is published card pricing. *Single Invoice* defaults to 10 EUR settled in USDC; issue it with your passkey or the relayer, then pay its `W...` address with the demo payer (which buys its missing USDC on the SDEX first) or your own passkey. *Payroll Batch* creates one invoice, `W...` address and Pay Link per contractor.
3. **Milestones & Escrow.** A strip of live showcase invoices (#1003 in XLM, #1009 in USDC) sits above the list, which opens on #1003. Automated test runs (`Smoke...`, `QA...`) sit behind **Show automated test runs (N)**. The **Tax & Split Summary** totals every funded invoice from on-chain receipts with a **0 stroops stranded** badge. Approve milestones with a passkey, mark delivered, dispute or claim after review, and cancel: **Cancel Invoice with my Passkey (0 XLM Fee)** for invoices your passkey issued, or **Cancel unreleased invoice** with the stored `cancelCode` for relayer-issued ones. The same creators can refresh the rate of an unpaid draft. Export bookkeeping CSV, receipts as JSON or CSV, print, share a verified receipt or download the offline recovery HTML.
4. **On-Chain Proofs.** Contracts, the 23 proof transactions (with their related transactions), RP ID pinning, TTL horizon, the offline refund exit, signed webhooks and the Testnet vs Mainnet scope table.

## CLI

```text
$ pnpm paidmark status
Stellar Testnet  protocol 30  ledger 6412361
Reflector        EUR/USD $1.0683  USDC $0.9998  XLM $0.1141
Chainlink        EUR/USD $1.0682  (1 bps apart)
RedStone         XLM $0.1144  USDC $0.9997  (within 200 bps)
Oracle guard     fresh  USDC peg healthy
Escrow           22 invoices, 16 funded, 7 completed, 1 direct reconciliations, next id 1023

$ pnpm paidmark quote --currency EUR --amount 250 --pay XLM
250.00 EUR = 2,337.9988096 XLM

$ pnpm paidmark address 1003
WDXSPGHPHQVS3TPI5XPQQUK5EWQD4WD3PQJUIRZRRINZMFNMIA3PQAAAAAAAAAAD5MH6S

$ pnpm paidmark verify-passkey
on-chain secp256r1_verify (paidmark-account-factory.verify_assertion, RP ID paidmark.local pinned): true  cpu 3721030
wrong-origin assertion (rpId paidmark-login.evil, same key): rejected with RpIdMismatch

$ pnpm paidmark audit
XLM   owed to invoices 701.3729006  tracked 701.3729006  held by the contract 701.3729006
USDC  owed to invoices 9.6175770  tracked 9.6175770  held by the contract 9.6175770
EURC  owed to invoices 2.0000000  tracked 2.0000000  held by the contract 2.0000000
The books add up: 22 invoices, 108 comparisons at ledger 6412361
```

Also `pnpm paidmark invoice <id>` for live invoice, milestone and receipt data, `audit` and `verify-deployment`. Output above is from a real run; prices move.

## Live Testnet deployment

| Contract | Contract id | Wasm |
| --- | --- | --- |
| `paidmark-fx-guard` | [`CAJAT2DMZNCIA5PTYNRANA2SGDSEDR4ZJU4IYEKXOB4KXI64XS2WPMSK`](https://stellar.expert/explorer/testnet/contract/CAJAT2DMZNCIA5PTYNRANA2SGDSEDR4ZJU4IYEKXOB4KXI64XS2WPMSK) | 21,143 B |
| `paidmark-account-factory` | [`CDQ35L6IH3TAN423BMGOTDKR7LN35YYX2SUIU346NLWGEYHPBEZ65OUQ`](https://stellar.expert/explorer/testnet/contract/CDQ35L6IH3TAN423BMGOTDKR7LN35YYX2SUIU346NLWGEYHPBEZ65OUQ) | 10,667 B |
| `paidmark-escrow` | [`CDXSPGHPHQVS3TPI5XPQQUK5EWQD4WD3PQJUIRZRRINZMFNMIA3PQO3X`](https://stellar.expert/explorer/testnet/contract/CDXSPGHPHQVS3TPI5XPQQUK5EWQD4WD3PQJUIRZRRINZMFNMIA3PQO3X) | 46,463 B |
| `paidmark-passkey-account` | one instance per user, deployed by the factory (Wasm `36a41790...f20b`) | 14,224 B |
| `paidmark-deposit-box` | one instance per invoice and payer, deployed by the escrow (Wasm `32c1cd93...9b80`) | 1,301 B |

All 5 deployed Wasm hashes match a Linux build with Rust 1.100.1 (`rust-toolchain.toml`) byte for byte; CI rebuilds and compares them on every push. A build on another system can differ in a few bytes. `scripts/extend-ttl.mjs` extended the code entries, the contract instances, the passkey accounts and the recorded invoices to ledger 7,111,818 or later (about 2 February 2027).

References: Reflector crypto feed `CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63`, Reflector fiat feed `CCSSOHTBL3LEWUCBBEB5NJFC2OKFRC74OWEIJIZLRJBGAAU4VMU5NV4W`, Chainlink Data Feeds proxy `CBUF6IADAWPWIDWRTHJNINKXHG2UTIQ6TU2F2HRAXWAI7OT3KJPKK6O4`, RedStone adapter `CBIHT4HVRIT5OMVLSXZ44J2ZAXYBDDGOSCN3LTN2DOC6SWHDS5IP6BK3`, Circle `CctpForwarder` `CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ`, native XLM SAC `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`, Testnet USDC SAC `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`. USDC split vaults (receive-only `G...` accounts with a USDC trustline): tax `GDMP...KFBO`, studio ops `GA5P...RBQ4`.

### Proof transactions

Recorded in `deployments/testnet.json` by `scripts/deploy-testnet.mjs` (1 to 11, 14, 17 to 21), `scripts/prove-usdc-invoice.mjs` (12, 13), `scripts/prove-passkey-seller.mjs` (15), `scripts/create-usdc-showcase.mjs` (16) and `scripts/prove-eurc-invoice.mjs` (22, 23). CPU is the enforcing-mode simulation of the submitted transaction; `__check_auth` is the difference between the enforcing pass (with the passkey signature) and the recording pass (without), so it approximates the cost of WebAuthn verification.

| # | What it proves | Tx | CPU instructions | `__check_auth` | Fee bump |
| --- | --- | --- | --- | --- | --- |
| 1 | `fx-guard.quote_settlement`: 25 EUR to XLM from the Reflector fiat EUR/USD rate and the Reflector XLM price, cross-checked against Chainlink and RedStone | [c4c45a5399b2...](https://stellar.expert/explorer/testnet/tx/c4c45a5399b2c368543c709abaf44b093ff29914d55fc0917c9f50a9e192d53e) | 5,891,523 |  | no |
| 2 | `account-factory.deploy_passkey_account`: demo payer passkey account, pinned to RP ID `paidmark.local` | [a920edeec5ae...](https://stellar.expert/explorer/testnet/tx/a920edeec5ae3fcd22e51292b43ac7d1876464905b10b39baa6c2b73728fae2e) | 1,623,799 |  | yes |
| 3 | `account-factory.deploy_passkey_account`: contractor passkey account, pinned to RP ID `paidmark.local` | [648e80ac8fa6...](https://stellar.expert/explorer/testnet/tx/648e80ac8fa6c2388e44e5b9f93799767e6f36eafa919a9f2c38e2827e90ea0d) | 1,623,799 |  | yes |
| 4 | `escrow.create_invoice` #1001: 25 EUR, milestones 50/50, split 80/15/5 | [af59c6853252...](https://stellar.expert/explorer/testnet/tx/af59c68532523cbfb90db3944f07be8e161913fa08257d959f60b7e70f6949e0) | 7,153,161 |  | no |
| 5 | `escrow.deposit_for_invoice` #1001: XLM to `WDXS...D5FG4S`, no memo, passkey-signed | [92c9f15d2074...](https://stellar.expert/explorer/testnet/tx/92c9f15d20744d57ef8009cb0eacf480278649611d24d23f1bac9ae83009b5b1) | 11,664,069 | 3,277,212 | yes |
| 6 | `escrow.release_milestone` #1001 m0: WebAuthn `secp256r1` `__check_auth`, gasless `FeeBumpTransaction` | [049a4579588e...](https://stellar.expert/explorer/testnet/tx/049a4579588eba26374db19fb06962b8acd8a6db4343c17e8e3b5fe1fe95cf87) | 6,220,852 | 3,233,335 | yes |
| 7 | `escrow.release_milestone` #1001 m1: invoice Completed, 3-way split with 0 stroop dust | [d206f774497a...](https://stellar.expert/explorer/testnet/tx/d206f774497aa124be001e78a3afc2cdf8d937f31e36ef8f37cb3b3200710a1d) | 6,359,012 | 3,233,334 | yes |
| 8 | Plain SAC `transfer` from an external wallet straight to invoice #1002's `W...` address | [6adf5c693dda...](https://stellar.expert/explorer/testnet/tx/6adf5c693ddaf434f43e26bc80a334a53dbe232e66f7ace00df4381bb1704936) | 274,328 |  | no |
| 9 | `escrow.reconcile_direct_muxed_deposit` #1002: arbiter-signed memo-less reconciliation with Proof #8 tx hash as single-use `tx_ref` | [63ebe12220bc...](https://stellar.expert/explorer/testnet/tx/63ebe12220bced1afbefdf5702f3c9e458e5477be49a98bfda75e7ba8cf9fc43) | 8,673,563 |  | no |
| 10 | `escrow.deposit_for_invoice` #1003: funded and left open for live release testing | [f9baca5331ce...](https://stellar.expert/explorer/testnet/tx/f9baca5331cef846dfdd2123478daa423a58bd8bba8ca9eae9a9e92c8c1764ab) | 11,706,199 | 3,277,057 | yes |
| 11 | `passkey-account.verify_assertion_preview` on the RP-ID-pinned demo payer: `paidmark.local` verifies; `paidmark-login.evil` rejected with `RpIdMismatch` (#26) | [bcf2d1b9d14f...](https://stellar.expert/explorer/testnet/tx/bcf2d1b9d14f6d9c0ed0f260c9de352337e07792a894fbe0456e103569f13e58) | 3,754,835 |  | no |
| 12 | `escrow.deposit_for_invoice` #1008: live Testnet **USDC** (`2.50 EUR` in Circle USDC), passkey-signed | [6941435c69c3...](https://stellar.expert/explorer/testnet/tx/6941435c69c304fce15fef5e8648c69fbd076d66c6c72c311ef71b770dd57e72) | 11,694,937 | 3,281,774 | yes |
| 13 | `escrow.release_milestone` #1008 final milestone: live **USDC** invoice `Completed`, 80/20 split to passkey contractor + studio with 0 stroop dust | [b5a4a8d2034e...](https://stellar.expert/explorer/testnet/tx/b5a4a8d2034e2beda1fd7d7987dc051aa4a92a180b2c5a8dc40b7c399884a779) | 6,220,423 | 3,242,483 | yes |
| 14 | `passkey-account.rotate_passkey` on `CDWI...TEYQ`: live **CAP-71** guardian recovery via `delegate_auth` (`ADDRESS_WITH_DELEGATES`), same `C...` address; guardian SAC transfer rejected | [e9ef84027177...](https://stellar.expert/explorer/testnet/tx/e9ef8402717708c535aaa9ef8e9b423de08c0a7d48eb66fbf9337389c07b8091) | 2,013,915 |  | yes |
| 15 | **Passkey seller identity**: `escrow.create_invoice` #1010 with the studio passkey account `CCDK...6U3T` as `creator`, then `cancel_invoice` #1010 signed by the same passkey ([448413e24520...](https://stellar.expert/explorer/testnet/tx/448413e245202d87059699458d4a5508aba7cb992fbce603803aad5ed51edcc6)), refunding the funded 18.3345698 XLM to the payer; the relayer cancel route answered 403 | [3e964c9c262b...](https://stellar.expert/explorer/testnet/tx/3e964c9c262b3c220ba742b8ab4b42171914b8eca857a5e79b0a9c807bbb9b0f) | 11,105,545 | 3,318,159 | yes |
| 16 | `escrow.deposit_for_invoice` #1009: **USDC showcase**, 5.00 EUR billed and 5.3435710 USDC paid to `WDXS...D6F2FU`, passkey-signed, left `Funded` with 2 unreleased milestones (80/15/5) | [734993e70e5c...](https://stellar.expert/explorer/testnet/tx/734993e70e5ce6c07bbfe720602121d121b7d51368abe2229e8efe3722aeb9df) | 11,729,574 | 3,278,890 | yes |
| 17 | `escrow.refund_unallocated_deposit`: an underpaid direct transfer to invoice #1004 ([9281c4136711...](https://stellar.expert/explorer/testnet/tx/9281c4136711050acaeb87b827ebabd6cb25c6992d1a22d8b5fe34a657d8325f)) returned in full, 114.6003490 XLM, to its sender; a second refund of the same transfer fails with `TxAlreadyReconciled` (#28) | [64a9afee3465...](https://stellar.expert/explorer/testnet/tx/64a9afee3465d7d9e9f159cb90004497021c592c8b4717db532af3a73eebbd69) | 2,067,511 |  | yes |
| 18 | `escrow.requote_invoice` #1005: the creator refreshes the quote of a `Draft` from the live FX guard | [54485957608e...](https://stellar.expert/explorer/testnet/tx/54485957608e3433b420d0075b7e06362dd63494d9d928aa7ab591928957fdd3) | 7,094,724 |  | no |
| 19 | `escrow.fund_from_box` #1006: a plain transfer from an outside wallet to the payer's deposit address ([cf047256feb8...](https://stellar.expert/explorer/testnet/tx/cf047256feb825e6ba3c58ebb249b05a812250dbc71c17d114b6c6c78d844a12)) locked into the invoice by an unrelated account; no arbiter, no payer signature | [8288a8337500...](https://stellar.expert/explorer/testnet/tx/8288a833750028127715aec795a24e04f1353f525f917ac7c55baa652ada7abc) | 8,882,072 |  | yes |
| 20 | `escrow.refund_box` #1006: a second transfer that came after funding ([1b89c88c258e...](https://stellar.expert/explorer/testnet/tx/1b89c88c258ed989dd0c4a0e04a81d53d7dff2c87605fa065017a3dc13ba7e4b), 3 XLM) returned in full to the payer, again submitted by an unrelated account | [121ce1011b4f...](https://stellar.expert/explorer/testnet/tx/121ce1011b4f4c09ff9ecbff2b142d66c7db04a1b51446b89425b566f48e0914) | 1,555,720 |  | yes |
| 21 | `escrow.resolve_dispute` #1007: the contractor delivered a file by its SHA-256, the client disputed it with its passkey, and the arbiter's decision returned all 229.2006980 XLM to the client in one transaction; the invoice is `Refunded` | [37f38d3ceb73...](https://stellar.expert/explorer/testnet/tx/37f38d3ceb7350e2ae646f06bb79091a367ad95da6ec048ca8e850a00b13b3c4) | 2,950,606 |  | no |
| 22 | `escrow.deposit_for_invoice` #1011: a 2.00 EUR invoice paid with exactly 2.0000000 Circle Testnet **EURC**, no exchange rate, passkey-signed | [9724373d46d0...](https://stellar.expert/explorer/testnet/tx/9724373d46d087de5557cf69d3e7b012542ab85f792da814736a472fea6d17cb) | 9,649,895 | 3,272,818 | yes |
| 23 | `escrow.release_milestone` #1011 final milestone: **EURC** invoice `Completed`, 80/15/5 split of exactly 2.0000000 EURC with 0 stroop dust | [c77476c1c20c...](https://stellar.expert/explorer/testnet/tx/c77476c1c20c9d548a435e0652692286a92901cf56efad51b9d1c5251519e6ab) | 6,350,544 | 3,240,882 | yes |
| 24 | `escrow.resolve_dispute` #1014: decided by **the arbiter that the invoice names**, a passkey account whose key the server does not hold; the server's own arbiter was refused before that (409 `ArbiterNotManaged`), and 18.3223389 XLM returned to the client | [132d0acb8625...](https://stellar.expert/explorer/testnet/tx/132d0acb862532fd7ada03d491f509f914d7eeb94414f3b04c15528ce6189d1a) | 5,922,474 | 3,242,615 | yes |

In tx 6 the fee-bump fee source is the sponsor, the inner source is the relayer `GCTE...NCJO`, and the passkey account's XLM balance did not change. Tx 7 paid out exactly the funded 2,292,006,980 stroops with 0 dust. Before #1009 was recorded, `create-usdc-showcase.mjs` simulated both releases and checked that all 3 recipients can be paid. The recorded invoices are #1001 (Completed), #1002 (Funded by direct transfer), #1003 (Funded, XLM showcase), #1004 and #1005 (Draft, refund and requote proofs), #1006 (Funded from a deposit box), #1007 (Refunded after a dispute), #1009 (Funded, USDC showcase), #1011 (Completed, EURC) and #1014 (Refunded by its own arbiter).

## API

The full route list is at `/llms.txt`. Routes for the flows above:

| Route | Purpose |
| --- | --- |
| `POST /api/invoices/create` | Quick demo: the relayer is the creator; returns the invoice, its live quote and a one-time 32-character `cancelCode` (`HMAC-SHA256(channel seed, "paidmark-invoice-cancel-v1\|" \|\| id)`). |
| `POST /api/invoices/prepare-create` | Same body plus `creatorAccount` (a deployed `C...` passkey account): simulates `create_invoice` with that creator and returns `{ prepareId, challengeHex32, challengeBase64Url, signer, action }`. 400 `CreatorNotPasskey` for any other creator. |
| `POST /api/invoices/submit-create` | `{ prepareId, signatureHex64, authenticatorDataHex, clientDataJsonBase64 }`: attaches the assertion, fee-bumps and submits; returns `{ invoiceId, muxedAddress, creator, txHash, tx, quote }` with `creator === creatorAccount` and no `cancelCode`. |
| `POST /api/invoices/:id/prepare-cancel`, `.../submit-cancel` | `cancel_invoice` signed by `invoice.creator`'s passkey, fee-bumped; refunds unreleased escrow to the payer. 409 `CreatorNotPasskey` for relayer-created invoices, 409 `InvalidInvoiceState` when `Completed` or `Refunded`. A prepare id only submits through its own action and invoice (409 `PrepareMismatch`). |
| `POST /api/invoices/:id/cancel` | Relayer-created invoices only, with `{ cancelCode }` (403 `InvalidCancelCode` without it). `POST /api/invoices/:id/refund` with `execute: true` needs the same code. |
| `POST /api/invoices/:id/prepare-requote`, `.../submit-requote`, `.../requote` | `requote_invoice` on an unpaid draft: signed by the creator's passkey, or with `{ cancelCode }` for relayer-created invoices. |
| `POST /api/invoices/:id/fund-demo`, `.../fund/prepare`, `.../fund/submit` | Demo payer, browser passkey or classic wallet funding to the `W...` address. For a `G...` payer `prepare` also returns `authPreimageXdr` for the wallet's `signAuthEntry`, and `submit` takes `walletSignatureBase64` instead of the WebAuthn assertion. For USDC the sponsor buys the shortfall plus 0.5 USDC on the SDEX (at most 25 USDC) and returns the top-up as `topUpTxHash`. `fund-demo` only funds invoices up to 50 EUR / 55 USD (`invoice_amount_e7 <= 500_000_000` EUR, `<= 550_000_000` USD), otherwise 400 `DemoAmountLimitExceeded`; `fund/prepare` only tops a passkey up within the same ceiling, and above it the passkey must already hold the funds; a `G...` payer always pays with its own. |
| `POST /api/invoices/:id/release/prepare`, `.../release/submit`, `.../release` | Milestone release signed by the payer's passkey or wallet, or by the demo key. |
| `POST /api/invoices/:id/milestones/:idx/deliver/prepare`, `.../dispute/prepare`, `.../resolve/prepare`, `POST /api/invoices/:id/milestones/submit`, `.../milestones/:idx/claim` | Review window. `resolve/prepare` takes `{ payStudio }` and is signed by the arbiter that the invoice names. `deliver/prepare` takes `{ fileHash }`, the SHA-256 of the file (hex). |
| `GET /api/invoices/:id/deposit-box?payer=` | The payer's deposit address for this invoice, its balance, the live amount due, and whether it can fund the invoice or be returned. |
| `POST /api/invoices/:id/fund-from-box` | `{ mode: "already-sent", payer }` locks the deposit; `{ mode: "demo-wallet" }` first sends it from the server's Testnet wallet (XLM, up to 50 EUR / 55 USD). 422 `AmountTooLow` when the balance does not cover the invoice. Money above the amount due goes back to the payer at once (`returned: { txHash, amountStroops }`). |
| `POST /api/invoices/:id/refund-box` | `{ payer }`: returns a deposit the invoice cannot take any more (409 `NothingToRefund`, 409 `DepositStillPayable`). |
| `POST /api/invoices/:id/reconcile` | Arbiter-signed reconcile of a plain SAC transfer to the shared `W...` address after its transfer event is verified (403 `PayerNotVerified`, 409 `TxAlreadyReconciled`, 409 `ArbiterNotManaged`). |
| `POST /api/invoices/:id/refund-unallocated` | `{ payer }`: finds the transfers this sender made to the invoice's `W...` address and returns what no invoice holds, only to that sender (409 `NothingToRefund`, 409 `ReconcilableDeposit` when the deposit can still pay the invoice). |
| `GET /api/anchor/info`, `POST /api/anchor/sep45/challenge`, `.../sep45/token`, `.../sep24/interactive` | SDF Test Anchor sign-in with a passkey account, USDC deposit and withdrawal. |
| `GET /api/cctp/config`, `GET /api/cctp/attestation/:domain/:txHash`, `POST /api/cctp/receive` | Circle CCTP V2: live contract check, decoded attestation, relayed `mint_and_forward`. |
| `POST /api/passkey/deploy`, `GET /api/passkey/:accountId`, `POST /api/passkey/rotate` | Passkey account deployment, live `get_signer`, CAP-71 guardian rotation (needs the recovery code). |
| `GET /api/invoices/:id/notifications`, `POST .../notifications/retry` | Which events the studio's server has received, tries, last answer and next try. |
| `POST /api/invoices/:id/studio`, `.../studio/deliver`, `.../studio/arbitrate`, `GET .../studio/previews/:idx`, `.../studio/files/:idx` | Demo studio: `{ online }` switches its server, `deliver` delivers the next milestone, `{ milestoneIndex, payStudio }` is the arbiter's decision on a dispute, and a paid milestone's file can be opened. |
| `GET /api/audit` | Invoices recomputed from receipts against the money held (cached for 60 seconds). |
| `GET /api/invoices/:id/receipt` | Canonical receipt JSON and its SHA-256 fingerprint. |

Upstream errors from RPC or Horizon are returned as readable text with code `UpstreamError`, never as `[object Object]`.

## Additional integrations

- **Live stats and heartbeat.** `/?view=stats` shows cumulative on-chain totals, the 0-stroops-stranded invariant per asset, unallocated balances, the TTL horizon and live Reflector prices, each with a SHA-256 fingerprint the browser recomputes. `pnpm heartbeat` appends 15 read-only live runs (0 XLM) to `deployments/live-runs.json`.
- **Webhook events.** `invoice.created`, `invoice.requoted`, `invoice.funded`, `milestone.delivered`, `milestone.disputed`, `milestone.dispute_resolved`, `milestone.released`, `invoice.completed`, `invoice.refunded` and `invoice.reconciled`; delivery is described under [webhooks](#webhooks). `GET /api/webhooks/events`, `POST /api/webhooks/verify` and `POST /api/webhooks/test`.
- **Telegram bot and Mini App.** An optional read-only bot (`@paidmark_bot`, `POST /api/telegram/webhook`) answers `/start`, `/help`, `/quote`, `/invoice`, `/stats` and `/proofs` with HTML cards (every dynamic string escaped) and spends 0 XLM. Anything that moves funds opens the Mini App through a self-hosted bridge (`apps/web/src/telegramWebApp.ts`, no external script). Settings live in `.env` (`PAIDMARK_TELEGRAM_BOT_TOKEN`, `PAIDMARK_TELEGRAM_WEBHOOK_SECRET`, `PAIDMARK_PUBLIC_ORIGIN`); the webhook has to allow `message` and `callback_query`, or the buttons of the cards do nothing.
- **Agent discovery.** `/llms.txt` and `/.well-known/paidmark.json` list contracts, routes, seller identity flows, showcase invoices, webhook spec and every proof transaction, built from the live origin.

## Repository layout

```text
contracts/   paidmark-types, paidmark-fx-guard, paidmark-passkey-account, paidmark-account-factory, paidmark-escrow, paidmark-deposit-box
packages/    sdk (@paidmark/sdk), cli (@paidmark/cli)
apps/        api (Express relayer, Telegram webhook, static host), web (React 19, Vite, Tailwind 4, Vitest + jsdom tests)
examples/    create-invoice.mjs, webhook-receiver.mjs (run by the API tests)
scripts/     deploy-testnet, prove-usdc-invoice, prove-passkey-seller, prove-anchor-sep45, prove-eurc-invoice, create-usdc-showcase, extend-ttl, smoke-test, run-live-heartbeat, check-hygiene, build-recovery
recovery/    paidmark-refund-exit.html (generated, committed, works offline)
tests/e2e/   paidmark.e2e.test.mjs (pnpm test:e2e)
deployments/ testnet.json, live-runs.json (heartbeat log)
```

See `ARCHITECTURE.md`, `SECURITY.md`, `AUDIT_REPORT.md` and `DIFFICULTIES.md` (engineering problems I hit on Testnet and how they were fixed) for details. License: MIT.

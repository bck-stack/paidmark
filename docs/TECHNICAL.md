# Paidmark technical reference

[Back to the README](../README.md)

Paidmark is invoicing for freelancers and studios on Stellar Protocol 30, where the payment opens the delivered file. A studio bills a client in EUR or USD. The client pays in Circle EURC (at face value on euro invoices), Circle USDC or XLM from a passkey smart account that holds 0 XLM for fees. The studio's browser locks the finished file and fixes its hashes on the ledger; the transaction that approves a milestone splits the money between contractor, tax vault and studio accounts and publishes the key to the file. Every invoice has its own CAP-84 `W...` deposit address, so no memo is ever needed. The studio itself can also be a passkey smart account: its own `C...` address signs `create_invoice` and `cancel_invoice` as the on-chain seller.

## How it works

### Invoicing and client checkout

The invoice builder (tab 2) bills EUR or USD. EUR invoices settle one to one in EURC by default, USD invoices in USDC, and XLM is another rail. One switch lets the client choose between EURC and USDC on the payment page. The form shows the live Reflector quote, milestones (up to 5), the split (up to 5 recipients), an early payment discount, a due date with a late fee, and what happens **If the client says something is wrong**: the two sides settle it themselves or name somebody they both know, and after how many days the contract splits the milestone if nobody has settled it. An e-invoice file (XML, or a PDF that contains one) dropped on the form fills it in; the file stays on the device and only its SHA-256 goes on the ledger. Each invoice gets a shareable client checkout at `/?invoice=<id>`, with a QR code that opens it on a phone: status, amount, the ways to pay, live quote with the slippage guard, the invoice's `W...` address, milestones, split recipients and who issued the invoice. A client who opens the link for the first time presses **Pay with Face ID or Fingerprint**: that makes a passkey on the device, opens the smart account and pays from it, without a wallet, a seed phrase or a fee. The other ways are **Pay with my Passkey (Gasless)** for a returning client, **Pay Gaslessly on Testnet (Demo Payer)**, **Any Stellar Wallet** and **Bank or Other Chain**. With the Freighter (Varial) extension the client signs the deposit once (`signAuthEntry`), the sponsor pays the network fee, and the same key approves the milestones later. From every other wallet the payer enters the account that owns the payment and gets a deposit address of their own (`C...`) with a QR code, a SEP-0007 `web+stellar:pay` link and a ready-to-copy `stellar` CLI command, never a memo. The page watches that address and locks the payment by itself once it covers the invoice; it also says how much is missing after a partial payment, and what was too much goes back to the payer in the transaction that pays the invoice (**Let it pay 0.50 too much** shows that with the demo wallet). The address belongs to one invoice and one payer; the browser derives it by itself and compares it with the server's answer. A client who only has euros in a bank opens **Bank or Other Chain** on a USDC invoice: the account signs in to the SDF Test Anchor, the deposit runs in the anchor's own window, and the invoice is paid when the USDC arrives.

After the payment the page becomes a review: what was delivered and when, the locked file with its blurred preview, up to five squares the client may open, the time left, **Approve & Release** and **Something is wrong**. A client who closes the page can still be told: **Tell me in Telegram** follows this invoice in the bot, and **Put the deadline in my calendar** saves an `.ics` file made in the browser. On demo invoices the studio is a small program with its own passkey account. It hears about the payment through its webhook, delivers a locked file with `mark_milestone_delivered`, and the browser opens it with the key that the payment published. When a visitor disputes, the studio answers a sealed offer by sealing 50%, and the two buttons of the test arbiter appear, so every way out can be tried.

Release buttons say who signs: **Approve & Release Milestone with My Passkey (0 XLM Fee)** when the payer is the passkey created in this browser, **Approve & Release Milestone with Freighter (0 XLM Fee)** when a classic `G...` account paid, and **Approve & Release as Demo Client (Server Test Key, 0 XLM Fee)** on showcase invoices paid by the server-held Testnet demo key. Showcase checkouts, tab 1 and tab 2 also offer **Try with your own Passkey (Be the Client)**: without a passkey it points to tab 1; with one, **Create & Open 2 EUR -> USDC Invoice for My Passkey** (or XLM) creates a Draft bound to `payer = your C... account` and opens its checkout, where you click **Pay with my Passkey (Gasless)** and then release with your own key. When an invoice is already `Completed` or `Refunded`, **Open a fresh live demo invoice ->** creates and funds a new one on the same rail (5 EUR in USDC, or 25 EUR in XLM), so there is always a milestone left to approve.

### Passkey seller and buyer identity

- **Buyer.** The payer is a `paidmark-passkey-account`. The contract verifies the full W3C assertion on-chain: User Present flag, `webauthn.get` type, challenge bound to the Soroban authorization payload, then `secp256r1_verify` over `SHA-256(authenticatorData || SHA-256(clientDataJSON))`. An account can pin its relying party (`rp_id_hash = SHA-256(rpId)`); an assertion made for another origin fails with `RpIdMismatch` (#26). The factory derives each address from a salt over `credential_id`, `public_key`, `rp_id_hash` and `guardian`, so nobody can squat an address with another key, guardian or RP ID, and the API refuses (409 `AccountParamsMismatch`) to hand back an existing account whose guardian or RP ID differs.
- **Seller.** `paidmark-escrow.create_invoice(creator, ...)` calls `creator.require_auth()` and `cancel_invoice(id)` calls `invoice.creator.require_auth()`. With a passkey active, tab 2's primary button is **Issue with my Passkey (On-Chain Seller Identity, 0 XLM Fee)**: `POST /api/invoices/prepare-create` returns the auth payload as the WebAuthn challenge, the browser signs it, and `POST /api/invoices/submit-create` submits the fee-bumped transaction, so the invoice's on-chain `creator` is the studio's own `C...` account. Tab 3 then shows **Cancel Invoice with my Passkey (0 XLM Fee)** (`prepare-cancel` / `submit-cancel`), which refunds unreleased escrow to the payer. The **Quick demo: issue via relayer** fallback keeps the zero-setup path: the API's relayer is the creator and the creating browser keeps a per-invoice HMAC `cancelCode`. Checkout and tab 3 label every invoice's creator as "Your passkey smart account", "Passkey smart account" or "Demo relayer (quick demo)". Proof #15 records a live passkey-signed create and cancel.
- **Website.** A seller can name its website. Its payment links then carry `&from=studio.example`, and the checkout checks that the site's `stellar.toml` lists the seller's account (`GET /api/seller-check`). If it does not, the ways to pay are replaced by a warning.
- **Recovery.** An optional CAP-71 guardian (on by default in the web app) can swap a lost passkey for a new one on the same `C...` address through `delegate_auth`. The guardian can only invoke `rotate_passkey` (direct transfers from the guardian fail with `Error(Auth, InvalidAction)`), but rotation grants future signing power, so see the trust model below.

### USDC and EURC settlement

Invoices denominated in EUR are priced with the real EUR/USD rate of the Reflector fiat feed, not with the market price of a euro stablecoin, and settle in Circle Testnet USDC (SAC `CBIEL...DAMA`) or XLM. In Circle Testnet EURC (SAC `CCUUD...MCGZ`) an EUR invoice settles at face value: the guard reads no price, 2 EUR are exactly 2 EURC (Proofs 22 and 23), and USD invoices cannot choose it. The demo payer's EURC comes from a stock filled at Circle's faucet, because Testnet EURC has no market on the SDEX. Contract accounts (`C...`) hold USDC without a trustline; classic `G...` recipients need one, so USDC invoices split to USDC-capable vaults by default, and the API refuses (400 `RecipientNoUsdcTrustline`) a USDC split to a classic account without a USDC trustline, before anything is signed. `fund-demo` buys the demo payer's missing USDC on the Testnet SDEX (`pathPaymentStrictReceive`, bounded `sendMax`, at most 25 USDC per funding) and sends it by SAC transfer. Invoice **#1011** (5.00 EUR billed, 5.3489051 USDC locked, milestones 50/50, split 80/15/5 to the contractor passkey account and two USDC trustline vaults) is left `Funded` for live testing (Proof #16); Proofs #12 and #13 are an earlier USDC invoice settled end to end.

### Getting USDC in and out

- **Anchor (SEP-45 and SEP-24).** The passkey account signs in to the SDF Test Anchor with its own `C...` address: the anchor's `web_auth_verify` runs the account's `__check_auth`, so FaceID replaces the usual `G...` key. The anchor then opens an interactive USDC deposit or withdrawal (1 to 10 USDC on Testnet). The page follows the transfer, and for a withdrawal one passkey tap sends the USDC the anchor waits for. Both directions were completed on the hosted app: [2.7 USDC in](https://stellar.expert/explorer/testnet/tx/1b3ef7ed3f6134b6e89faf2a3a1d11d8e9ad0e51f1600ba750aff80cd987e359), [1 USDC out to a test bank account](https://stellar.expert/explorer/testnet/tx/72265157709e2920b39bf405af4dcdf3d19a91f70c6352da75564410352c8820). `node scripts/prove-anchor-sep45.mjs` records the challenge, the accepted token and both SEP-24 sessions under `anchor` in `deployments/testnet.json`.
- **Paying from a bank.** On a USDC invoice, **Bank or Other Chain** lets the client sign the payment first: one transfer of the amount due to the invoice's own deposit address, valid for about a day. Then the client signs in at the exchange and makes the bank transfer. When the USDC is in the account, the API submits the signed transfer and locks it into the invoice, also when the page is closed (`/api/invoices/:id/autopay`, Proof 26).
- **USDC from another chain (Circle CCTP V2, domain 27).** The checkout builds the `depositForBurnWithHook` parameters for Ethereum, Base, Arbitrum, OP, Polygon or Avalanche testnets, decodes Circle's attestation, checks that the message routes through `CctpForwarder` to the buyer's `C...` account, and relays `mint_and_forward` with the fee sponsored. One passkey tap then pays the invoice. A complete run on the hosted app took 68 seconds from opening the page to the released milestone: [burn on Base Sepolia](https://sepolia.basescan.org/tx/0x1c0943614b27de300c6074026b5f6adc14a5554f65e76266c90eccdcf25d88ca), [mint on Stellar](https://stellar.expert/explorer/testnet/tx/7209ca4f3e35f94c7014944f5d67ad32c61ec854ccaef93ee9c8175cfa351255), [invoice paid](https://stellar.expert/explorer/testnet/tx/dffbe5bc9df18e5106e23de5e30e1ae10e747ca181ae6f5a31b3baeee28fe83e), [milestone released](https://stellar.expert/explorer/testnet/tx/409a76f13ab92f4e0bb9e23f8d4b0940ec0982e856bfa13b5cb562017ab2658b).
- **Sell on your own website.** `/embed/paidmark-button.js` is one script tag without dependencies. With `data-invoice` it puts a "Pay with Paidmark" link on the page and makes no request. With `data-locked` it draws a card that shows the blurred file and its price and follows the sale (`GET /embed/locked/:id`); the visitor pays and opens the file on Paidmark's page. `examples/locked-sale.html` is a whole shop in one file, live at `/example/shop`. `examples/sell-file.mjs` sells from a server: it creates the invoice, waits for the payment into escrow, locks the file and delivers it.
  One invoice serves one buyer. The payment publishes the key of the file on the ledger, so two buyers must never receive the same locked copy; `apps/api/test/locked-sale.test.ts` checks that every copy has its own key.

### Paying from any wallet

A passkey signs `deposit_for_invoice`; a normal wallet can only send tokens. For those payers the escrow derives an address from the invoice id and the payer (`deposit_box(invoice_id, payer)`), and any wallet that can send XLM or USDC to a contract address can pay it. `fund_from_box` then locks the balance into that invoice, and `refund_box` returns money that came too late or twice to that payer. Both can be called by anyone and need no signature from the arbiter or the payer, because the address itself says whose money it is and what it is for. The browser derives the address on its own and refuses to show one the server disagrees with (Proofs #19 and #20).

### CAP-84 `W...` routing

One escrow contract, one address per invoice: invoice `1011` on escrow `CAN5...HBG4` is paid at `WAN5...6PWVE`; `pnpm paidmark address <id>` derives any id from the deployment file. `deposit_for_invoice` reads the invoice id from the address itself. A plain SAC `transfer` sent to `W...` itself can be locked into the invoice afterwards with `reconcile_direct_muxed_deposit(invoice_id, payer, pay_symbol, tx_ref)`. Only the escrow arbiter (a key of its own, separate from the fee sponsor) may call it: it first verifies the CAP-67 `transfer` event (`from`, `to`, `to_muxed_id == invoice_id`, `amount`) and passes that transaction's hash as `tx_ref`, which the contract accepts once (`TxAlreadyReconciled` #28). A permissionless reconcile would let someone lock another payer's deposit into an invoice bound to themselves and cancel it.

### Locked files

1. The studio picks a file (up to 8 MB). Its browser makes a random key, seals the file with AES-256-GCM, renders a blurred preview and, for a picture, cuts it into up to 64 squares.
2. The slip lists the SHA-256 of the finished file, the sealed file, the key, the preview and every square, and names the escrow, invoice and milestone. `mark_milestone_delivered(id, index, SHA-256(slip), SHA-256(key))` puts it on the ledger, signed with the studio's passkey.
3. The browser uploads the parts. The API checks them against the ledger and opens the file once before it accepts them.
4. The client's browser takes the sealed file at once. The client opens up to five squares; each is compared with the slip, and the slip with the ledger.
5. `release_milestone(id, index, file_key)` pays only when `SHA-256(file_key)` is the hash of step 2 (`FileKeyNeeded` #41 otherwise). The key is then part of `get_milestone_review`, and the browser opens the file it already has.

The client signs the invoice and the milestone. The key stands beside that signature, so the client does not have to know it in advance and cannot be charged when it is wrong. A delivery without a key hash, only a fingerprint of a file that was sent another way, works as before. The limits and what remains a matter of trust: [`SECURITY.md`](../SECURITY.md#locked-files).

`/?view=work` starts at step 4 with an invoice that was paid in advance with test money. The visitor's first touch puts their own passkey on the paying account (`rotate_passkey`), the second approves.

### Milestone escrow and splits

- **FX lock.** At creation the escrow records a quote: EUR/USD from the Reflector fiat feed, XLM and USDC from the Reflector crypto feed. Every price has a second source, Chainlink for EUR and RedStone for XLM and USDC; when a fresh second price is more than 200 bps away, the quote fails (`OracleDivergence` #33). With no fresh second price, one source alone prices at most 1,000 USD (`SecondPriceMissing` #37). At funding the escrow quotes live again, rejects moves beyond the invoice's slippage guard (default 150 bps), stale prices (older than 900 s, 3,600 s for the fiat feed), prices dated more than 60 s in the future (`FuturePriceTimestamp` #27) and USDC or USDT outside $0.98 to $1.02, then locks the amount and rate.
- **Requote.** If the rate moved past the guard before the client paid, the creator refreshes a `Draft` with `requote_invoice` (passkey or `cancelCode`); the invoice, its `W...` address and its link stay the same (Proof #18).
- **Atomic splits with 0 dust.** Each release splits across up to 5 recipients; the last milestone takes the exact remainder and the last recipient absorbs rounding. "0 stroops stranded" is the locked-escrow accounting invariant: per invoice `funded = released + held + refunded`, and per token the contract's tracked balance equals what every invoice still holds. Money that no invoice holds (an overpaid, underpaid, repeated or late direct `W...` transfer) is counted separately as unallocated on `/?view=stats`.
- **A share that cannot be delivered waits.** If a recipient has no USDC trustline when a milestone is approved, the others are paid, and the contract keeps this share. The invoice page shows it with a button that pays it out (`POST /api/invoices/:id/claim-held-share`, Proof 25). Only the recipient can receive it.
- **Stray deposits go back.** Money in a deposit box returns through `refund_box`, without a trusted party. For a transfer to the shared `W...` address, `refund_unallocated_deposit(token, recipient, amount, tx_ref)` returns such a transfer to the account that sent it. It is arbiter-only, limited to `balance - tracked`, so it can never touch a funded invoice, and each `tx_ref` works once (`TxAlreadyReconciled`). The checkout offers both as **Return my deposit** (Proofs #17 and #20).
- **Date terms.** An invoice can give a discount until a date and add a fee after its due date, each at most 25%. The discount returns to the payer in the transaction that pays; the fee is added once (Proof #31).
- **Any accepted token.** An invoice takes its first token and up to 3 more. All of them arrive at the same deposit address, and `fund_from_box(id, payer, symbol)` locks the one that came (Proof #30).
- **Contractor protection.** The lead contractor (first split recipient) can `mark_milestone_delivered`, one milestone at a time; the client then has 7 days to `dispute_milestone`, after which anyone can `claim_milestone_after_review`. While a delivered milestone is in review or disputed, `refund_expired` and `cancel_invoice` fail with `MilestonePendingReview` (#29) or `MilestoneDisputed` (#30).
- **Disputes.** Four ways end one, and each pays with the same split code:
  - Both sides name the same split with `offer_split`; the second signature pays (Proof #28).
  - Both sides seal a number with `seal_offer`, then open it. If the client gives at least what the studio takes, the middle is paid (Proof #33). Nobody has to name a number first.
  - The arbiter that the invoice names decides with `resolve_dispute`, with its own passkey on the invoice's page. No other key can, the server's included (Proof #24). The milestone is paid, or everything still held returns to the client in the same transaction (Proof #21).
  - The deadline on the invoice passes. Anyone may then call `settle_lapsed_dispute`, which splits the milestone as the invoice says (Proof #29).
- **Refunds.** Unreleased funds go back to the payer after expiry (permissionless `refund_expired`) or on creator cancellation (`cancel_invoice`).
- **Offline refund exit.** `recovery/paidmark-refund-exit.html` is one self-contained file (0 external scripts, 0 stylesheets, 0 CDNs, `default-src 'none'` CSP) that derives any invoice's `W...` address offline and prints the `stellar contract invoke` commands for `get_invoice` and `refund_expired`.
- **Verifiable receipts.** Every funded invoice has a frozen receipt at `/?receipt=<id>` with a canonical SHA-256 fingerprint; **Verify SHA-256 in Browser** rebuilds it from fresh `get_invoice` and `get_receipts` reads and hashes it with `crypto.subtle`.

### Trust model

The API holds four Testnet keys with separate powers: the **fee sponsor** pays fee bumps and Testnet top-ups, the **escrow arbiter** signs `reconcile_direct_muxed_deposit` and `refund_unallocated_deposit` and has no say in a dispute, the optional **recovery guardian** signs `rotate_passkey` only (gated by a per-account recovery code), and the **relayer channel** is the inner transaction source and the creator of quick-demo invoices. No key can do another key's job; the addresses are under `roleSeparation` in `deployments/testnet.json`. A production deployment should also separate who runs them: a sponsor with budgets and abuse controls, an arbiter service with a service level, and a guardian chosen by the user (a multisig or hardware key). Studios issue invoices from their own passkey accounts, so the relayer is never a creator there.

### Webhooks

`POST /api/invoices/create` and `.../submit-create` take a `webhookUrl`. The answer carries `webhook: { endpoint, signingSecret }`; the secret belongs to that invoice and address and is returned once. An invoice is watched until it is completed or refunded.

- **Where events come from.** The API does not send what it believes it did. It reads the events the escrow contract emitted, so a step taken by any other client is reported too, and an API that was down reads what it missed from the ledger.
- **Order and repetition.** Events of one invoice go out in ledger order, each until it is answered with 2xx. A message can come twice; its `id` (`evt_...`, derived from the ledger event) stays the same.
- **Retries.** The wait grows between tries. After 72 hours an endpoint is given up on, and `POST /api/invoices/:id/notifications/retry` starts it again. One slow or dead server does not hold up any other invoice.
- **Signature.** `X-Paidmark-Signature-256: sha256=<HMAC-SHA256 of the raw body>`.
- **Allowed addresses.** `https` on the public internet. The check runs on the address the connection really uses, so a name that later points to a private address is refused. Redirects are not followed.
- **Storage.** Subscriptions and progress are kept in a file (`PAIDMARK_STORE_FILE`) or in a small key-value service (`PAIDMARK_STORE_URL`, `PAIDMARK_STORE_TOKEN`).
- **Demo studio.** `webhookUrl: "demo-studio"` sends the events to a second server inside the API process. It answers 503 while it is switched off (at most 10 minutes) and delivers the next milestone when it hears about a payment. Only this part is a demo; signing, queue and retries are the ones every endpoint gets.

### Audit

`pnpm paidmark audit`, `GET /api/audit` and **Check the books** in tab 4 list every invoice the escrow holds, replay its receipts, and compare three numbers per asset: the sum that should still be held, the balance the contract tracks, and the balance the token contract reports. `pnpm paidmark verify-deployment --wasm-dir target/wasm32v1-none/release` downloads the code from the ledger and compares its hash with the recorded one and with your own build; CI runs it on every push.

The audit, the stats page and the split summary read the escrow's storage directly (`getLedgerEntries`, 200 entries per request) instead of calling the contract once per invoice. For the 37 invoices on 25 December 2026 that took 0.3 seconds instead of 1.2, and every invoice and receipt was identical to what `get_invoice` and `get_receipts` returned.

## How to run

Docker:

```bash
docker build -t paidmark .
docker run -p 8788:8788 paidmark
```

Other commands:

```bash
pnpm typecheck                     # all TypeScript packages
pnpm test                          # Vitest: sdk 217, cli 17, api 315, web 123 (672 tests; web runs in jsdom, no browser)
pnpm test:e2e                      # 27 tests: built API on an ephemeral port vs live Testnet, read-only, 0 XLM
cargo test --workspace             # Rust unit and integration tests (166); 838 tests in total with Vitest
stellar contract build             # 5 Soroban Wasm files
pnpm smoke                         # live Testnet API smoke test, 42 checks (starts the API on a free port; see below)
pnpm heartbeat                     # 15 read-only live checks appended to deployments/live-runs.json
pnpm hygiene                       # repo hygiene gate: secrets, local paths, the recovery page, and documents against deployments/testnet.json
node scripts/update-docs.mjs       # write the contract, proof and cost tables of this document
pnpm build:recovery                # regenerate recovery/paidmark-refund-exit.html only
pnpm paidmark status               # CLI, see below
pnpm paidmark audit                # recompute every invoice from its receipts and compare with the money held
pnpm paidmark rescue <file>        # open a recovery file: look at the account, or move its money with --to <address>
pnpm paidmark proofs               # read every recorded proof transaction and compare it with its description
pnpm deploy:testnet                # redeploy everything and re-record proofs
pnpm extend:ttl                    # extend code, instance and invoice TTLs (default +700,000 ledgers)
node scripts/prove-passkey-seller.mjs   # re-record Proof #15 (passkey-signed create_invoice and cancel_invoice)
node scripts/create-usdc-showcase.mjs   # create and fund a new USDC showcase invoice (Proof #16)
node scripts/prove-eurc-invoice.mjs     # bill 2 EUR, pay and split exactly 2 EURC; needs Testnet EURC on the sponsor
node scripts/prove-terms.mjs            # split, deadline, second token, dates, locked file, sealed offers (Proofs 28 to 33)
node scripts/prove-anchor-sep45.mjs     # sign in to the SDF Test Anchor with a passkey account (SEP-45, SEP-24)
```

`pnpm smoke` needs no secrets. In a fresh clone without `.env` the API runs with ephemeral keys, so its arbiter key is not the deployed escrow arbiter. The smoke test detects this, checks that reconcile answers 409 `ArbiterNotManaged` and that a draft cancels only with its `cancelCode`, and reports the arbiter-signed check as SKIP: 42 passed, 0 failed, 1 skipped. With the deployer's `.env` all 42 checks run end to end.

## Using the app

The first screen is finished work as the client sees it: **See the work, press your finger** opens `/?view=work`. The link below it writes a new 2 EUR invoice to Testnet and opens its checkout, where one more press pays it with a face or fingerprint. **Bill a client of your own** jumps to the invoice form. Inside Telegram, which does not let a page ask for a face or fingerprint, the payment is signed with a key kept in the app instead.

The header carries the **Plain | Technical** toggle (persisted, mirrored in `?mode=plain|technical`) and a **Live Stats** link; live rates, the Telegram bot and the network state are in the footer. Below 768 px the header keeps the name and the toggle and the 4 tabs become a 2 x 2 grid. No page scrolls sideways at 390 or 1440 px.

1. **Passkey Wallet.** Create a biometric or instant passkey; the account is deployed with 0 XLM user fee, pinned to the page's RP ID, and receives 300 Testnet XLM of settlement funds. **If you lose this device** offers three ways: only your own recovery file (default), Paidmark's helper with a recovery code, or none. **Save recovery file** keeps the way back in; `/?view=recover` opens that file on another device, puts a new key on the account, or sends its money elsewhere. **Sign & Verify On-Chain** shows a real assertion verified by the deployed account. **Lost Device? Recover Account (CAP-71 Guardian Rotation)** rotates to a fresh key on the same `C...` address.
2. **Issue & Fund Invoice.** The **Cross-Border Fee & FX Savings Calculator** compares a bank wire ($5 + 2.95% in the exchange rate), a card processor (2.9% + $0.30 + 1.5% FX markup), Wise (0.57%), SEPA Instant (free or the price of an ordinary euro transfer) and Paidmark ($0.00 payer gas, 0% protocol FX markup (excludes third-party fiat on/off-ramp fees)) at live Reflector rates. The wire and Wise figures are the quotes for 2,500 USD to EUR in Wise's public price comparison on 24 December 2026, the card figure is published card pricing. *Single Invoice* defaults to 10 EUR, payable in EURC or USDC; issue it with your passkey or the relayer, then pay its `W...` address with the demo payer (which buys its missing USDC on the SDEX first) or your own passkey. *Payroll Batch* creates one invoice, `W...` address and Pay Link per contractor.
3. **Milestones & Escrow.** A strip of live showcase invoices, one in XLM and one in USDC, sits above the list. Automated test runs (`Smoke...`, `QA...`) sit behind **Show automated test runs (N)**. The **Tax & Split Summary** totals every funded invoice from on-chain receipts with a **0 stroops stranded** badge. Approve milestones with a passkey, mark delivered, dispute or claim after review, and cancel: **Cancel Invoice with my Passkey (0 XLM Fee)** for invoices your passkey issued, or **Cancel unreleased invoice** with the stored `cancelCode` for relayer-issued ones. The same creators can refresh the rate of an unpaid draft. Export bookkeeping CSV, receipts as JSON or CSV, print, share a verified receipt or download the offline recovery HTML.
4. **On-Chain Proofs.** Contracts, the proof transactions with their related transactions, RP ID pinning, TTL horizon, the offline refund exit, signed webhooks and the Testnet vs Mainnet scope table.

## CLI

```text
$ pnpm paidmark status
Stellar Testnet  protocol 30  ledger 6425065
Reflector        EUR/USD $1.0695  USDC $0.9996  XLM $0.1176
Chainlink        EUR/USD $1.0681  (12 bps apart)
RedStone         XLM $0.1181  USDC $0.9997  (within 200 bps)
Oracle guard     fresh  USDC peg healthy
Escrow           39 invoices, 36 funded, 11 completed, 1 direct reconciliations, next id 1040

$ pnpm paidmark quote --currency EUR --amount 250 --pay XLM
250.00 EUR = 2,273.1454796 XLM

$ pnpm paidmark address 1003
WAN5RBZ3B6DAIGSLUFZHE6PWP4OYHWKX57MZWQQDB4JKSXEK6HEYGAAAAAAAAAAD5PKMC

$ pnpm paidmark verify-passkey
on-chain secp256r1_verify (paidmark-account-factory.verify_assertion, RP ID paidmark.local pinned): true  cpu 3721328
wrong-origin assertion (rpId paidmark-login.evil, same key): rejected with RpIdMismatch

$ pnpm paidmark audit
XLM   owed to invoices 795.4350204  tracked 795.4350204  held by the contract 795.4350204
USDC  owed to invoices 24.6082641  tracked 24.6082641  held by the contract 24.6082641
EURC  owed to invoices 4.0600000  tracked 4.0600000  held by the contract 4.0600000
The books add up: 39 invoices, 276 comparisons at ledger 6425067
```

Also `pnpm paidmark invoice <id>` for live invoice, milestone and receipt data, `audit`, `verify-deployment` and `proofs`. `.github/workflows/ledger.yml` runs those three every day. Output above is from a real run; prices move.

## Live Testnet deployment

<!-- contracts: written by scripts/update-docs.mjs -->
| Contract | Contract id | Wasm hash | Size |
| --- | --- | --- | --- |
| `paidmark-escrow` | [`CAN5RBZ3B6DAIGSLUFZHE6PWP4OYHWKX57MZWQQDB4JKSXEK6HEYHBG4`](https://stellar.expert/explorer/testnet/contract/CAN5RBZ3B6DAIGSLUFZHE6PWP4OYHWKX57MZWQQDB4JKSXEK6HEYHBG4) | `fe4150d2...aeae` | 71,831 B |
| `paidmark-account-factory` | [`CAPQEYW6MNLAEEQHK4BFOVUIRVRENSQER2BY32RQCQYSO74FH5E66MR4`](https://stellar.expert/explorer/testnet/contract/CAPQEYW6MNLAEEQHK4BFOVUIRVRENSQER2BY32RQCQYSO74FH5E66MR4) | `eb57799b...941e` | 11,463 B |
| `paidmark-fx-guard` | [`CCTEE4NDHTQHIEN2DGTTUIN6MDGTKXVPXADW3TZYBSWC4UZCKDTAUCGK`](https://stellar.expert/explorer/testnet/contract/CCTEE4NDHTQHIEN2DGTTUIN6MDGTKXVPXADW3TZYBSWC4UZCKDTAUCGK) | `d8d49302...e2bd` | 22,078 B |
| `paidmark-passkey-account` | one per user, deployed by the factory | `674837fd...9d11` | 15,020 B |
| `paidmark-deposit-box` | one per invoice and payer, deployed by the escrow | `32c1cd93...9b80` | 1,301 B |
<!-- end of contracts -->

All 5 deployed Wasm hashes match a Linux build with Rust 1.100.1 (`rust-toolchain.toml`) byte for byte; CI rebuilds and compares them on every push. A build on another system can differ in a few bytes. `scripts/extend-ttl.mjs` extended the code entries, the contract instances, the passkey accounts and the recorded invoices to ledger 7,120,415 or later (about 3 February 2027).

References: Reflector crypto feed `CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63`, Reflector fiat feed `CCSSOHTBL3LEWUCBBEB5NJFC2OKFRC74OWEIJIZLRJBGAAU4VMU5NV4W`, Chainlink Data Feeds proxy `CBUF6IADAWPWIDWRTHJNINKXHG2UTIQ6TU2F2HRAXWAI7OT3KJPKK6O4`, RedStone adapter `CBIHT4HVRIT5OMVLSXZ44J2ZAXYBDDGOSCN3LTN2DOC6SWHDS5IP6BK3`, Circle `CctpForwarder` `CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ`, native XLM SAC `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`, Testnet USDC SAC `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`. USDC split vaults (receive-only `G...` accounts with a USDC trustline): tax `GCKY...ZO6W`, studio ops `GBMN...FCSM`.

### Proof transactions

Recorded in `deployments/testnet.json` by `scripts/deploy-testnet.mjs` (1 to 11, 14, 17 to 21), `scripts/prove-usdc-invoice.mjs` (12, 13), `scripts/prove-passkey-seller.mjs` (15), `scripts/create-usdc-showcase.mjs` (16), `scripts/prove-eurc-invoice.mjs` (22, 23), `scripts/prove-own-arbiter.mjs` (24), `scripts/prove-held-share.mjs` (25), `scripts/prove-bank-payment.mjs` (26), `scripts/prove-own-recovery.mjs` (27) and `scripts/prove-terms.mjs` (28 to 33). CPU is the enforcing-mode simulation of the submitted transaction; `__check_auth` is the difference between the enforcing pass (with the passkey signature) and the recording pass (without), so it approximates the cost of WebAuthn verification.

<!-- proofs: written by scripts/update-docs.mjs -->
| # | What happened | Transaction | CPU instructions | `__check_auth` |
| --- | --- | --- | --- | --- |
| 1 | `fx-guard.quote_settlement`: 25 EUR to XLM from the live Reflector fiat EUR/USD rate and the Reflector XLM price, cross-checked against Chainlink and RedStone | [1825b25771...](https://stellar.expert/explorer/testnet/tx/1825b257717887a6f868fd6661235804207e3396f497300d9ddff2843f5786c1) | 5,895,167 |  |
| 2 | `account-factory.deploy_passkey_account`: demo payer passkey smart account pinned to RP ID paidmark.local (sponsored fee bump) | [73de65814e...](https://stellar.expert/explorer/testnet/tx/73de65814e3985b09e17a85f743c8e8dfc17301f9eeeadf4993089225785ce48) | 1,621,834 |  |
| 3 | `account-factory.deploy_passkey_account`: contractor passkey smart account pinned to RP ID paidmark.local (sponsored fee bump) | [60b235fd19...](https://stellar.expert/explorer/testnet/tx/60b235fd1939d5394f0e0b4b91f5bd0e1ccc3990c111d9acb2ff10a617492ac5) | 1,621,834 |  |
| 4 | `escrow.create_invoice` #1001: 25 EUR, milestones 50/50, split 80/15/5 | [8347c8b9f1...](https://stellar.expert/explorer/testnet/tx/8347c8b9f1ec0496336105f8b3d23fa9b16b9bc19949abb936f5c27b365a5bd3) | 7,367,531 |  |
| 5 | `escrow.deposit_for_invoice` #1001: XLM paid to CAP-84 address `WAN5...GLOC` with no memo, passkey-signed, fee-bumped | [e17bd5c674...](https://stellar.expert/explorer/testnet/tx/e17bd5c6745c85c4222869488ee6741ed6421853c0f7fe02769492d207c7aca8) | 11,950,260 | 3,240,370 |
| 6 | `escrow.release_milestone` #1001 milestone 0: WebAuthn secp256r1 __check_auth by passkey account, gasless FeeBumpTransaction | [1f2d305228...](https://stellar.expert/explorer/testnet/tx/1f2d3052289d8998ea50052080ff89480435cab952c77712f3256b9a4e1fce5d) | 6,986,411 | 3,222,959 |
| 7 | `escrow.release_milestone` #1001 milestone 1: invoice Completed, 3-way split with 0 stroop dust | [7b5f72f1af...](https://stellar.expert/explorer/testnet/tx/7b5f72f1af94ede10b69b8891072c2944dc956db79e9ccbba72e4be03eef0ac3) | 7,126,851 | 3,225,934 |
| 8 | Plain SAC token.transfer from an external wallet straight to `WAN5...L25C` (invoice #1002), no memo | [0ce279c6d1...](https://stellar.expert/explorer/testnet/tx/0ce279c6d14def02664e9b56f21f12a0a9d48b8357f86006ff1635922d918b2a) | 274,328 |  |
| 9 | `escrow.reconcile_direct_muxed_deposit` #1002: arbiter-signed memo-less reconciliation, tx_ref = Proof #8 tx hash (single use) | [8a88df9252...](https://stellar.expert/explorer/testnet/tx/8a88df9252f70459feedf143cd805ce82b9a23a19673cd055d0440399328fda7) | 9,002,190 |  |
| 10 | `escrow.deposit_for_invoice` #1003: funded and left open for live release testing | [141294ad7c...](https://stellar.expert/explorer/testnet/tx/141294ad7c7806218fe954c74f04b65b9b5e60907e1d9bf092fa332563aa46b0) | 11,988,946 | 3,235,701 |
| 11 | `passkey-account.verify_assertion_preview` on the RP-ID-pinned demo payer: assertion for paidmark.local verified on-chain; the same key signing for paidmark-login.evil is rejected with RpIdMismatch (#26) | [135b6772b0...](https://stellar.expert/explorer/testnet/tx/135b6772b0edce1424d23a1951e0a95cc8bc4105830667d84b60a4cf75872db0) | 3,755,134 |  |
| 12 | `escrow.deposit_for_invoice` #1009: live Testnet USDC stablecoin (CBIEL...DAMA) paid for 2.50 EUR invoice to CAP-84 `WAN5...GXXE`, passkey-signed, fee-bumped | [7b60c9c250...](https://stellar.expert/explorer/testnet/tx/7b60c9c2501545a9c8cf4ffbf713b1ec78cf0b0a808006b175d51dc4c1cc5051) | 11,981,456 | 3,258,524 |
| 13 | `escrow.release_milestone` #1009 final milestone: live USDC stablecoin invoice Completed, 80/20 split to passkey contractor + studio with 0 stroop dust | [acba40738c...](https://stellar.expert/explorer/testnet/tx/acba40738ce572f617475888edbb692530b8ecb47d2b46220187c8233510346e) | 6,949,752 | 3,211,542 |
| 14 | `passkey-account.rotate_passkey` on `CAP4...Y4RN`: live CAP-71 guardian recovery, authorized by the guardian through delegate_auth (ADDRESS_WITH_DELEGATES), FeeBumpTransaction; same C... address, guardian payment attempt rejected | [1293547058...](https://stellar.expert/explorer/testnet/tx/1293547058204a7df4b233222c3e1cd8865680f679624735d3604297221aa0db) | 2,014,304 |  |
| 15 | `escrow.create_invoice` #1010 and cancel_invoice #1010: on-chain passkey seller identity; the studio's own passkey smart account `CB7U...AFNR` is the creator and signs both calls (WebAuthn __check_auth, FeeBumpTransaction, 0 XLM for the seller); cancel refunds the funded escrow to the payer. Also: [cancel_invoice (creator passkey)](https://stellar.expert/explorer/testnet/tx/be9adc088dcd65323fa4d758083d019ac4b1fd5c180ccf3f73b9374d18fa7f6a), [deposit_for_invoice (demo payer)](https://stellar.expert/explorer/testnet/tx/fc1e044557cf97975571a0e4179fba26d62859c1e34eac751326f16f779ad70a), [deploy_passkey_account (studio)](https://stellar.expert/explorer/testnet/tx/5c3e4771c2ec062feb0daf637c0a130d7d3ca32ddbc6d5e298c962bd3489c048) | [cb3abed7cb...](https://stellar.expert/explorer/testnet/tx/cb3abed7cb5e60000913dc0e5ae10949041bfc3b8c2c49ffbe450010f7cf7e72) | 11,351,301 | 3,321,444 |
| 16 | `escrow.deposit_for_invoice` #1011: live USDC showcase, 5.00 EUR billed and paid in Circle Testnet USDC (SDEX top-up) to CAP-84 `WAN5...PWVE`, passkey-signed, fee-bumped, left Funded with 2 unreleased milestones (80/15/5 split). Also: [create_invoice](https://stellar.expert/explorer/testnet/tx/3507f26560b5f60d1a31b830eef76f6e1be51dbf2963abb145da7befa12ecd33), [USDC SAC top-up (bought on the SDEX)](https://stellar.expert/explorer/testnet/tx/0ea6fadb5f48e5b07493cf9a0b2db66ac3266b68f9cae03317ec2abefc96b08a) | [23c86f9fc1...](https://stellar.expert/explorer/testnet/tx/23c86f9fc1e2b057d73852a1f18a9ac050862ed2f0f56eb4ac99d267b6e3d751) | 12,057,832 | 3,255,053 |
| 17 | `escrow.refund_unallocated_deposit`: an underpaid direct transfer to `WAN5...QZ3C` (invoice #1004, half the quote, AmountTooLow on reconcile) returned 100% to its sender by the arbiter; tx_ref = that transfer's hash, replay rejected with TxAlreadyReconciled (#28), tracked escrow unchanged | [6487dc7b1d...](https://stellar.expert/explorer/testnet/tx/6487dc7b1d2dbb7b5594fd00430c06e87dd9291a4b6d78c1748ca63cf934760a) | 2,161,126 |  |
| 18 | `escrow.requote_invoice` #1005: the creator refreshed a Draft quote from the live fx-guard (226.4261561 -> 226.4261561 XLM), so a long-lived invoice stays payable after XLM moves beyond its slippage guard | [6229ed78d3...](https://stellar.expert/explorer/testnet/tx/6229ed78d3f0010ad8079efab12a49d3c1673ed0b981da8d0154e3656976deef) | 7,291,894 |  |
| 19 | `escrow.fund_from_box` #1006: a plain transfer to the payer's deposit address `CAOI...IY6B` locked into the escrow by an unrelated account, without the arbiter and without a payer signature; the 3.0000000 XLM paid too much went back in the same transaction | [fa24c7f0ec...](https://stellar.expert/explorer/testnet/tx/fa24c7f0ec794cda7aefdf3991ed5d5daa1b5324dc1781cbb33b981acd7f27c7) | 9,655,492 |  |
| 20 | `escrow.refund_box` #1006: a second transfer that arrived after funding returned in full to the payer, submitted by an unrelated account that cannot choose the destination | [90d5b9cddc...](https://stellar.expert/explorer/testnet/tx/90d5b9cddc72af35044a1433f35191f77d7745265eb4c48e04ef9d84ada97b75) | 1,643,331 |  |
| 21 | `escrow.resolve_dispute` #1007: the contractor delivered a file by its SHA-256, the client disputed it with its passkey, and the arbiter's decision returned all 226.4261561 XLM to the client in one transaction. Also: [deposit_for_invoice](https://stellar.expert/explorer/testnet/tx/7b88eed887f70fc0c49b91be2f1fc4206bcc08037a7e9822c12da109a711f510), [mark_milestone_delivered](https://stellar.expert/explorer/testnet/tx/08feb2ef3034abc62ed80e0cfed51060c9a865fb5a8cd8b469fb7c8779a019c7), [dispute_milestone](https://stellar.expert/explorer/testnet/tx/a2e4f3aed36d7033c6e2a028179632c89a76bcf1fd88610b45ddf7c17fedbbcf) | [ba6f9b1349...](https://stellar.expert/explorer/testnet/tx/ba6f9b1349dd520dca38ca488cd0c1dbb4bf4ea9fd3fca73bb1f59c8ed62dfbc) | 3,617,651 |  |
| 22 | `escrow.deposit_for_invoice` #1012: a 2.00 EUR invoice paid with exactly 2.0000000 Circle Testnet EURC, no exchange rate, passkey-signed, fee-bumped. Also: [create_invoice](https://stellar.expert/explorer/testnet/tx/d4f72aa72135454994ba50d3879c33268fa87fa8589d040085e99a1094fbdf19), [EURC SAC transfer to the payer](https://stellar.expert/explorer/testnet/tx/3b2eaa4c4288016c98b037b988669eec2610f578a8b3c83bacd4b82411073860) | [5073bbed3a...](https://stellar.expert/explorer/testnet/tx/5073bbed3a705dfbe13af52e6d10cbcceafff548717618054be3a83674f54579) | 9,984,452 | 3,260,640 |
| 23 | `escrow.release_milestone` #1012 final milestone: EURC invoice Completed, 80/15/5 split of exactly 2.0000000 EURC with 0 stroop dust. Also: [release_milestone 0](https://stellar.expert/explorer/testnet/tx/8c0b760147dff250e3fde4854ed18616c52403933132a54a5831ccf8c9b2b8c5) | [1a8f3cd3b7...](https://stellar.expert/explorer/testnet/tx/1a8f3cd3b7f328f44ae8aec6ab2a769aeabee9d8dba9e9fd7483617cee630dae) | 7,123,148 | 3,237,743 |
| 24 | `escrow.resolve_dispute` #1013: decided by the arbiter that the invoice names, a passkey account whose key the server does not hold; 18.0890465 XLM returned to the client. Also: [create_invoice](https://stellar.expert/explorer/testnet/tx/46ec24ba41e3d21a5e56fa603f7f30e06e15cee02b7026ea89aadeb8b4df5ec1), [deposit_for_invoice](https://stellar.expert/explorer/testnet/tx/80e62df0720bbf0b073e124553f4a2353b3cf910e047b630e735744cf339699e), [dispute_milestone](https://stellar.expert/explorer/testnet/tx/2a743535cd2f1c9b3a5bf6c5d48ab07af65cc532029c34a02b529e2763147d6c) | [58ead08454...](https://stellar.expert/explorer/testnet/tx/58ead08454d27f4963c46f81f1f5198037c2ff4c5ecedd9151276ae0101dfb94) | 6,630,305 | 3,202,281 |
| 25 | `escrow.claim_held_share` #1014: one of two recipients had no USDC trustline when the client approved, the other was paid at once, and 0.6419392 USDC waited in the contract until the trustline was open again. Also: [create_invoice](https://stellar.expert/explorer/testnet/tx/c055943a86c7e6b16db284e1517c90f3b4ccd6b332b3d109c61effeaf8aed774), [trustline removed](https://stellar.expert/explorer/testnet/tx/6cf365de6afa9da361266f37f6847407f7cca6ec2c010817345d4046921a4513), [deposit_for_invoice](https://stellar.expert/explorer/testnet/tx/35cc20ee1d974049872a91b8c2007ac0d2efb6bc5a0c1d2f12f4a41bccdfc9cc), [release_milestone](https://stellar.expert/explorer/testnet/tx/e47738ee470b52bb4244d4cd540e1cb7868133a5d1c428481fc9be9d0b644d10), [trustline opened](https://stellar.expert/explorer/testnet/tx/bd0698d219fc53e3e3d2ac638ed2abb16ef307d4d68aeb2fd7c2f2c7b9959771) | [1bc8069b30...](https://stellar.expert/explorer/testnet/tx/1bc8069b304e9826afe421a4ff5ab63a7ba5af684000a82827db4df52bbc130e) | 1,400,386 |  |
| 27 | `passkey-account.rotate_passkey` on `CCJ7...WOBP`: recovered with a key that only the owner has, with Paidmark's API stopped; the 300.0000000 XLM in the account then went to an address the owner chose. Also: [deploy_passkey_account](https://stellar.expert/explorer/testnet/tx/511685b9b26d70e8918269a51f53bb4762011ddecb843b489c9035724f4738b6), [transfer of 300.0000000 XLM, signed with the new passkey](https://stellar.expert/explorer/testnet/tx/3d540a5bd7a3512ef882d35d36863c52f16d530e0031d9b63905bc5d49b5bfad) | [b3ef8f56db...](https://stellar.expert/explorer/testnet/tx/b3ef8f56db3a5bf55054130584f8b0035200813dc25e26ad1a72647511c1eaf8) | 2,014,304 |  |
| 28 | `escrow.offer_split` #1015: client and seller, two passkey accounts, signed the same split of a disputed milestone; 10.8592410 XLM (60%) went to the seller and 7.2394940 XLM back to the client, and no third party took part. Also: [create_invoice](https://stellar.expert/explorer/testnet/tx/e761ce4ec6cea72d7b30f67f64627e11d32a47c2f8f62f46ddd9189d537f20b2), [deposit_for_invoice](https://stellar.expert/explorer/testnet/tx/e061b90522341e8516a36ef141f3e6c3984027c746f4a5cd948dba54aa1120f4), [mark_milestone_delivered](https://stellar.expert/explorer/testnet/tx/941b2410c98a60f4ad7278c96a8084bc5ad34ca24f155267bd8b1293525536b7), [dispute_milestone](https://stellar.expert/explorer/testnet/tx/f82c0fd9df05b70d888a5e136d5e4889ef085fa9eec8513e41f37fb4625dd895), [offer_split by the client](https://stellar.expert/explorer/testnet/tx/890505cd0839085fc375b93a52201849f1dad4cccbf241a11d12f82b31cbde68) | [355d3380b6...](https://stellar.expert/explorer/testnet/tx/355d3380b6b8431ebf319fccd424ed1f3cfc3cce064702efc62bdd8e5e16bddd) | 6,874,440 | 3,208,837 |
| 30 | `escrow.deposit_for_invoice` #1016: an invoice priced at 2.0000000 EURC, paid with 2.1397174 USDC at the same deposit address; the client chose the token, the rate came from the live oracle. Also: [create_invoice](https://stellar.expert/explorer/testnet/tx/3da1d667cf86c6ece93d937fe98669fb4936664cae7e7c8a6c69c21934699cbd) | [f2c8346b71...](https://stellar.expert/explorer/testnet/tx/f2c8346b714e13ddfd8581d1896569ef7d8d55c45cf68feca5bc2613bb357178) | 12,066,603 | 3,254,795 |
| 31 | `escrow.deposit_for_invoice` #1017: paid within the discount days, 0.0400000 of 2.0000000 EURC went back to the client in the payment itself; #1018, paid after its due date, cost 2.1000000 EURC with the 5% late fee it names. Also: [create_invoice](https://stellar.expert/explorer/testnet/tx/290c67de3f8e75e6bb5a57e4e294a7e97ec907a321751a558626de755b2b10d6), [create_invoice (late)](https://stellar.expert/explorer/testnet/tx/21eb305c6679356bfb40066d6a800f49a50e77be53a93c22d3fdf109aeb23521), [deposit_for_invoice (late)](https://stellar.expert/explorer/testnet/tx/0d2876c70169b1d3d0fc0ec8cb1ea19b66cb6b6c060ef0164c5e9442305297d4) | [368dda69b7...](https://stellar.expert/explorer/testnet/tx/368dda69b7ea3096167b74fbbbdd69a054f5631f17b6e7ac7b5e7ae85cbc35a9) | 10,155,293 | 3,266,812 |
| 32 | `escrow.release_milestone` #1019: the approval carried the key to the delivered file, so the payment and the opening of the file are one transaction; the sealed file downloaded before it opened with the key read from the ledger (168548 bytes, SHA-256 as delivered). Also: [create_invoice](https://stellar.expert/explorer/testnet/tx/6744e4125b8129f017967ececa0cd6bfe8554a92c50c871d75736453b48aa444), [deposit_for_invoice](https://stellar.expert/explorer/testnet/tx/3842a53cfc8225b658f55d53db2363e2f01de5498121e9e88d37f30b9d44bb5e) | [169ae743e4...](https://stellar.expert/explorer/testnet/tx/169ae743e4778ba2a8a0fd0e6410b46538827dcf39d3f20c6ee0dfe3825da6bc) | 7,067,147 | 3,220,107 |
| 33 | `escrow.open_offer` #1020: the client sealed at most 70% for the seller, the seller at least 50%; each number was opened only after both seals were on the ledger, and the second opening paid the middle, 10.8592410 XLM (60%) to the seller and 7.2394940 XLM back to the client. Also: [create_invoice](https://stellar.expert/explorer/testnet/tx/5e2b2e2205a28d26503ef0a9eb20c876bab673891c9a2ad76fa4daa2dc6284fa), [deposit_for_invoice](https://stellar.expert/explorer/testnet/tx/4c7bdc3e25d18e27be7a210249b424ac72fec9bee2051f84f0ec6a1f3be0e64f), [mark_milestone_delivered](https://stellar.expert/explorer/testnet/tx/a284510d8389ae9bd80f9ef3be2c3cf0dbc856287f112bcf6d8dcb68ff4cf03c), [dispute_milestone](https://stellar.expert/explorer/testnet/tx/85cf8bcc41a1613197dfc9baf58e23f90fcfd386a867619ae8e1e86727c1bdb0), [seal_offer by the client](https://stellar.expert/explorer/testnet/tx/b910e938af29aa891cf033953d13b966a970d519b80b686cf48b7f20bf81645c), [seal_offer by the seller](https://stellar.expert/explorer/testnet/tx/3d578aede905de1a4d5a940a6c00b4898a18431c573e4b554a6ce16ad2673af8), [open_offer of the seller](https://stellar.expert/explorer/testnet/tx/b41861a22a91104402bea79ea9941eaba4a4557a446f030c6acb3179a6f15eea) | [c07986b0ef...](https://stellar.expert/explorer/testnet/tx/c07986b0efbb179b51a558bf0163f11a080dfb62abe934cb25b8afaba9e6a251) | 3,179,491 |  |
| 26 | `escrow.fund_from_box` #1039: 2.1611074 USDC that the client signed for before having it, paid by itself when a SEP-24 bank deposit reached the client's passkey account. Also: [create_invoice](https://stellar.expert/explorer/testnet/tx/b77d3c90ec5de8a1c805200032a41865758ff8e370f4672f873df819558894c9), [anchor deposit](https://stellar.expert/explorer/testnet/tx/55c3df1fa823bbf72f1b0030d36ca8a0c01a6e5c8b20cbf832d0fb49c6595cb6), [signed transfer](https://stellar.expert/explorer/testnet/tx/821655093201c740c40cff5933a9d5c2a03acb1df75206d0e311bf9f6613732c) | [949da96a88...](https://stellar.expert/explorer/testnet/tx/949da96a880a4a647083e1c9d95643ee9bf2f1bc9dd26d2219c502faa40a61dc) |  |  |
<!-- end of proofs -->

In proof 6 the fee source of the fee bump is the sponsor, the inner source is the relayer, and the XLM balance of the passkey account did not change. Before the USDC showcase was recorded, `create-usdc-showcase.mjs` simulated both releases and checked that all 3 recipients can be paid.

### What each step costs

Fees that the network charged for the transactions above. The sponsor pays them, so the client and the studio need no XLM.

<!-- costs: written by scripts/update-docs.mjs -->
| Step | Fee in XLM | Signed by | Transaction |
| --- | --- | --- | --- |
| Open a passkey account | 0.00721 | nobody yet, the passkey is made on the device | [73de65814e...](https://stellar.expert/explorer/testnet/tx/73de65814e3985b09e17a85f743c8e8dfc17301f9eeeadf4993089225785ce48) |
| Create an invoice with two milestones and three recipients | 0.02112 | the studio | [8347c8b9f1...](https://stellar.expert/explorer/testnet/tx/8347c8b9f1ec0496336105f8b3d23fa9b16b9bc19949abb936f5c27b365a5bd3) |
| Pay it in XLM | 0.01457 | the client's passkey | [e17bd5c674...](https://stellar.expert/explorer/testnet/tx/e17bd5c6745c85c4222869488ee6741ed6421853c0f7fe02769492d207c7aca8) |
| Pay it in USDC | 0.01464 | the client's passkey | [7b60c9c250...](https://stellar.expert/explorer/testnet/tx/7b60c9c2501545a9c8cf4ffbf713b1ec78cf0b0a808006b175d51dc4c1cc5051) |
| Approve the first milestone, three payouts | 0.02195 | the client's passkey | [1f2d305228...](https://stellar.expert/explorer/testnet/tx/1f2d3052289d8998ea50052080ff89480435cab952c77712f3256b9a4e1fce5d) |
| Approve the last milestone, three payouts | 0.01123 | the client's passkey | [7b5f72f1af...](https://stellar.expert/explorer/testnet/tx/7b5f72f1af94ede10b69b8891072c2944dc956db79e9ccbba72e4be03eef0ac3) |
| Approve a locked file: the payment opens it | 0.01429 | the client | [169ae743e4...](https://stellar.expert/explorer/testnet/tx/169ae743e4778ba2a8a0fd0e6410b46538827dcf39d3f20c6ee0dfe3825da6bc) |
| Settle money sent by plain transfer | 0.00527 | nobody, the transfer was enough | [fa24c7f0ec...](https://stellar.expert/explorer/testnet/tx/fa24c7f0ec794cda7aefdf3991ed5d5daa1b5324dc1781cbb33b981acd7f27c7) |
| Return a transfer that came too late | 0.00076 | nobody, anyone may send it | [90d5b9cddc...](https://stellar.expert/explorer/testnet/tx/90d5b9cddc72af35044a1433f35191f77d7745265eb4c48e04ef9d84ada97b75) |
| Decide a dispute | 0.00310 | the arbiter | [ba6f9b1349...](https://stellar.expert/explorer/testnet/tx/ba6f9b1349dd520dca38ca488cd0c1dbb4bf4ea9fd3fca73bb1f59c8ed62dfbc) |
| Open the second sealed offer and pay the middle | 0.01837 | nobody, both seals were signed before | [c07986b0ef...](https://stellar.expert/explorer/testnet/tx/c07986b0efbb179b51a558bf0163f11a080dfb62abe934cb25b8afaba9e6a251) |
| Replace a lost passkey | 0.00099 | the guardian | [1293547058...](https://stellar.expert/explorer/testnet/tx/1293547058204a7df4b233222c3e1cd8865680f679624735d3604297221aa0db) |

Invoice #1001 cost 0.06887 XLM from creation to the last payout, in four transactions, whatever the size of the invoice.
<!-- end of costs -->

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
| `POST /api/invoices/:id/milestones/:idx/deliver/prepare`, `.../dispute/prepare`, `.../resolve/prepare`, `POST /api/invoices/:id/milestones/submit`, `.../milestones/:idx/claim` | Review window. `deliver/prepare` takes `{ fileHash, keyHash }` (hex, `keyHash` only for a locked file). `resolve/prepare` takes `{ payStudio }` and is signed by the arbiter that the invoice names. |
| `POST /api/invoices/:id/milestones/:idx/parcel` | The locked delivery after its hash is on the ledger: slip, preview, squares, sealed file and key in one body. 422 `BadParcel` when a part differs from the slip or the file does not open. |
| `GET /api/invoices/:id/parcels`, `GET .../milestones/:idx/parcel/sealed`, `POST .../parcel/squares`, `GET .../parcel/key` | For the client, with the secret of the client's link: the deliveries, the sealed file, one square (5 per milestone, then 409 `SquaresUsed`), and the key once the milestone is paid (403 `NotPaidYet` before). |
| `POST /api/invoices/:id/milestones/:idx/offer/prepare`, `.../seal/prepare`, `POST .../open-offer`, `POST /api/invoices/:id/settle-dispute` | Split offers, open or sealed; opening a sealed one; the split after the deadline of a dispute. |
| `POST /api/ready`, `POST /api/ready/:id/take` | The paid invoice of `/?view=work`: `{ rpId }` lends one to a visitor for 15 minutes, `take` puts the visitor's passkey on its account. |
| `GET /api/invoices/:id/deposit-box?payer=` | The payer's deposit address for this invoice, its balance, the live amount due, and whether it can fund the invoice or be returned. |
| `POST /api/invoices/:id/fund-from-box` | `{ mode: "already-sent", payer }` locks the deposit; `{ mode: "demo-wallet" }` first sends it from the server's Testnet wallet (XLM, up to 50 EUR / 55 USD). 422 `AmountTooLow` when the balance does not cover the invoice. Money above the amount due goes back to the payer at once (`returned: { txHash, amountStroops }`). |
| `POST /api/invoices/:id/autopay/prepare`, `.../autopay/submit`, `GET .../autopay?payer=` | A payment the client signs before the money is there; paid when the balance covers it. |
| `POST /api/invoices/:id/claim-held-share` | `{ recipient }`: pays a split recipient the share it could not receive (422 `NothingHeld`, `RecipientCannotReceive`). |
| `GET /api/seller-check?account=&domain=` | Whether the website lists the account in its `stellar.toml`. |
| `POST /api/invoices/:id/refund-box` | `{ payer }`: returns a deposit the invoice cannot take any more (409 `NothingToRefund`, 409 `DepositStillPayable`). |
| `POST /api/invoices/:id/reconcile` | Arbiter-signed reconcile of a plain SAC transfer to the shared `W...` address after its transfer event is verified (403 `PayerNotVerified`, 409 `TxAlreadyReconciled`, 409 `ArbiterNotManaged`). |
| `POST /api/invoices/:id/refund-unallocated` | `{ payer }`: finds the transfers this sender made to the invoice's `W...` address and returns what no invoice holds, only to that sender (409 `NothingToRefund`, 409 `ReconcilableDeposit` when the deposit can still pay the invoice). |
| `GET /api/anchor/info`, `POST /api/anchor/sep45/challenge`, `.../sep45/token`, `.../sep24/interactive` | SDF Test Anchor sign-in with a passkey account, USDC deposit and withdrawal. |
| `GET /api/cctp/config`, `GET /api/cctp/attestation/:domain/:txHash`, `POST /api/cctp/receive` | Circle CCTP V2: live contract check, decoded attestation, relayed `mint_and_forward`. |
| `POST /api/passkey/deploy`, `GET /api/passkey/:accountId`, `POST /api/passkey/rotate` | Passkey account deployment, live `get_signer`, CAP-71 guardian rotation (needs the recovery code). |
| `GET /api/invoices/:id/notifications`, `POST .../notifications/retry` | Which events the studio's server has received, tries, last answer and next try. |
| `POST /api/invoices/:id/studio`, `.../studio/deliver`, `.../studio/arbitrate` | Demo studio: `{ online }` switches its server, `deliver` delivers the next milestone, `{ milestoneIndex, payStudio }` is the arbiter's decision on a dispute. |
| `GET /api/audit` | Invoices recomputed from receipts against the money held (cached for 60 seconds). |
| `GET /api/invoices/:id/receipt` | Canonical receipt JSON and its SHA-256 fingerprint. |

Upstream errors from RPC or Horizon are returned as readable text with code `UpstreamError`, never as `[object Object]`.

## Additional integrations

- **Live stats and heartbeat.** `/?view=stats` shows cumulative on-chain totals, the 0-stroops-stranded invariant per asset, unallocated balances, the TTL horizon and live Reflector prices, each with a SHA-256 fingerprint the browser recomputes. `pnpm heartbeat` appends 15 read-only live runs (0 XLM) to `deployments/live-runs.json`.
- **Webhook events.** `invoice.created`, `invoice.requoted`, `invoice.funded`, `milestone.delivered`, `milestone.disputed`, `milestone.split_offered`, `milestone.offer_sealed`, `milestone.offer_opened`, `milestone.split`, `milestone.dispute_resolved`, `milestone.released`, `invoice.completed`, `invoice.refunded` and `invoice.reconciled`; delivery is described under [webhooks](#webhooks). `GET /api/webhooks/events`, `POST /api/webhooks/verify` and `POST /api/webhooks/test`.
- **Telegram bot and Mini App.** An optional read-only bot (`@paidmark_bot`, `POST /api/telegram/webhook`) answers `/start`, `/help`, `/quote`, `/invoice`, `/stats` and `/proofs` with HTML cards (every dynamic string escaped) and spends 0 XLM. Anything that moves funds opens the Mini App through a self-hosted bridge (`apps/web/src/telegramWebApp.ts`, no external script). Settings live in `.env` (`PAIDMARK_TELEGRAM_BOT_TOKEN`, `PAIDMARK_TELEGRAM_WEBHOOK_SECRET`, `PAIDMARK_PUBLIC_ORIGIN`); the webhook has to allow `message` and `callback_query`, or the buttons of the cards do nothing.
- **Agent discovery.** `/llms.txt` and `/.well-known/paidmark.json` list contracts, routes, seller identity flows, showcase invoices, webhook spec and every proof transaction, built from the live origin.

## Repository layout

```text
contracts/   paidmark-types, paidmark-fx-guard, paidmark-passkey-account, paidmark-account-factory, paidmark-escrow, paidmark-deposit-box
packages/    sdk (@paidmark/sdk), cli (@paidmark/cli)
apps/        api (Express relayer, Telegram webhook, static host), web (React 19, Vite, Tailwind 4, Vitest + jsdom tests)
examples/    create-invoice.mjs, webhook-receiver.mjs (run by the API tests)
scripts/     deploy-testnet, prove-usdc-invoice, prove-passkey-seller, prove-anchor-sep45, prove-eurc-invoice, prove-own-arbiter, prove-held-share, prove-bank-payment, prove-own-recovery, prove-terms, create-usdc-showcase, extend-ttl, smoke-test, run-live-heartbeat, check-hygiene, build-recovery
recovery/    paidmark-refund-exit.html (generated, committed, works offline)
tests/e2e/   paidmark.e2e.test.mjs (pnpm test:e2e)
deployments/ testnet.json, live-runs.json (heartbeat log)
```

See `ARCHITECTURE.md`, `SECURITY.md`, `AUDIT_REPORT.md` and `DIFFICULTIES.md` (engineering problems I hit on Testnet and how they were fixed) for details. License: MIT.

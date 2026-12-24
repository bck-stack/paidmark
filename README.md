# Paidmark

![Paidmark CI](https://github.com/bck-stack/paidmark/actions/workflows/ci.yml/badge.svg)

**Bill in euros. Get paid in digital euros.** One euro is one EURC, or choose USDC at a live rate. Send one link. Your client pays with Face ID, without a wallet and without fees. The money waits in escrow until the client has seen your work and approves it, then reaches you in seconds.

<p align="center">
  <a href="https://paidmark.onrender.com"><img src="docs/images/pay-with-face-id.gif" width="360" alt="A real run on a phone screen: a client opens a 2 EUR invoice, pays 2 EURC with Face ID as a first-time user, and approves the first milestone."></a>
</p>

<p align="center"><em>A real run on Stellar Testnet, waits shortened: a first-time client [pays](https://stellar.expert/explorer/testnet/tx/75beb90897a4e18ffefccdfc63409dede2d371302dbdff1ef113e8045a59d886) and [approves](https://stellar.expert/explorer/testnet/tx/f2e920f550a2cd79df97929920920b05ce02ab6927bca1235dfb4ab9685f4448).</em></p>

**[Open the live app](https://paidmark.onrender.com)** · [An invoice that is already paid](https://paidmark.onrender.com/?invoice=1011) · [Live stats](https://paidmark.onrender.com/?view=stats) · [Telegram bot](https://t.me/paidmark_bot) · [Technical reference](docs/TECHNICAL.md)

## Try it in one minute

No wallet, no sign-up, no install. Everything uses test money.

1. Open the [live app](https://paidmark.onrender.com) and press **Pay it as your client**. A 2 EUR invoice is written to Stellar and its checkout opens.
2. Press **Pay with Face ID or Fingerprint**. Your device asks twice: once to open the account, once to pay. No device check at hand? **Pay Gaslessly on Testnet (Demo Payer)** does the same with a demo key.
3. The studio hears about the payment and delivers: you see a watermarked preview, and the file's SHA-256 is on the ledger. Press **Approve & Release** and the first milestone goes to the contractor, the tax account and the studio in one transaction.
4. The next milestone arrives. This time press **Something is wrong**. The money stays locked, and when the arbiter agrees with you, everything that is left comes back in one transaction.
5. Pay it wrong on purpose. Open another invoice, choose **Any Stellar Wallet** and press **Let it pay 0.50 too much**. The transfer has no memo and the wrong amount. The invoice is paid anyway and the 0.50 comes back.
6. Now be the seller: **Bill a client of your own** makes an invoice, a QR code and a link. Name your website, and your client sees whether it vouches for the invoice. Under **Who decides a dispute** you can name an account that you and your client both trust; then nobody else can decide, this server included.
7. Only money in the bank? Open a USDC invoice, choose **Bank or Other Chain** and sign before you have the money. Fill in the Test Anchor's form, which plays the bank, and watch the invoice pay itself.
8. Take **the studio's server** offline and approve a milestone. The money still goes out, the server hears about it when it is back, and only then does it hand over the file.

## The problem

Freelancers, agencies and remote payroll teams want 5-second stablecoin settlement, but three things block adoption:

1. Payers will not install a wallet extension, guard a 24-word seed phrase, or buy XLM just to pay fees.
2. Pooled deposit addresses need memos. A missing or mistyped memo strands funds.
3. Invoices are priced in EUR or USD while payers hold USDC or XLM, which causes FX disputes and manual reconciliation.

## How Paidmark solves it

| Problem | Protocol 30 building block | Paidmark contract |
| --- | --- | --- |
| Seed phrases and gas | WebAuthn P-256 verified by `secp256r1_verify` (CAP-51) inside `CustomAccountInterface::__check_auth`, delegated recovery signers (CAP-71), `FeeBumpTransaction` sponsorship | `paidmark-passkey-account`, `paidmark-account-factory` |
| Memos | CAP-84 muxed contract addresses: `W... = (escrow contract, invoice id)`; for wallets that only send plain transfers, **a deposit address that belongs to one invoice and one payer**, computed by the browser itself | `paidmark-escrow`, `paidmark-deposit-box` |
| FX risk | Reflector fiat feed for the real EUR/USD rate, cross-checked against Chainlink (EUR) and RedStone (XLM, USDC) whenever their price is fresh, staleness, depeg and slippage guards | `paidmark-fx-guard` |

### How it compares

| | Paidmark | [Trustless Work](https://docs.trustlesswork.com/) (escrow API on Stellar) | [SEPA Instant](https://www.ecb.europa.eu/paym/integration/retail/instant_payments/html/index.en.html) | [Wise](https://wise.com/) |
| --- | --- | --- | --- | --- |
| The client needs | a phone with Face ID, or any wallet, or a bank account through an exchange | a Stellar wallet that signs the API's transaction | a euro bank account | a Wise or bank account |
| Money waits until the work is approved | yes, in a contract | yes, in a contract | no | no |
| The invoice is in | euros or dollars, paid in EURC one to one, or in USDC or XLM at a rate the contract checks | the escrow is set in a Stellar asset such as USDC | euros | many currencies |
| Work is not right | the client disputes within 7 days of delivery and gets everything back that is left, if the arbiter agrees. Both sides can name that arbiter | the dispute resolver role decides | outside the payment | outside the payment |
| Client goes silent | the contractor claims after 7 days | release signer and dispute resolver roles decide | nothing to claim | nothing to claim |
| A payment without a reference | finds its invoice, because each invoice and payer have an address of their own | goes to the escrow's address | matched by the reference text | matched by the reference text |
| Speed | about 5 seconds | about 5 seconds | about 10 seconds | seconds to 2 days |
| Fee | 0% on Testnet, network fee sponsored | see their pricing | often free | 0.57% for 2,500 USD to EUR (24 December 2026) |

The Trustless Work column follows its public docs as read on 23 December 2026. If you and your client both have euro accounts and trust each other, SEPA Instant is the better choice, and the calculator in tab 3 says so. Paidmark is for the case where you do not know each other yet.

**What is not new here.** Milestone escrow, passkey accounts and sponsored fees exist on Stellar already. **What I have not found elsewhere** is the combination that lets a client pay an invoice in the wrong way and still be right: an address per invoice and payer that takes a plain transfer, returns what is too much or too late without anybody's permission, and can be paid by a signature the client gives before the bank transfer has arrived.

## Where the money is protected

- **For the client.** Each milestone is paid out on the client's own signature. The studio has to put the SHA-256 of the file on the ledger before a review starts, one milestone at a time, so it cannot mark everything delivered at once. A dispute the client wins returns all money still held in the same transaction, and unreleased money also goes back after the invoice expires.
- **For the contractor.** A client who goes silent does not block the payout: after delivery and a 7-day review window the contractor can claim it.
- **For both.** The invoice says euros. What that costs in USDC or XLM is worked out at the moment of payment, from Reflector compared with Chainlink and RedStone, and a payment outside the agreed drift is refused. In EURC there is no exchange rate at all: a 2 euro invoice costs exactly 2 EURC.
- **Sent from any wallet.** A plain transfer without a memo still finds its invoice, because the address is derived from the invoice and the payer. Too much, and the rest goes back by itself. Too little, or too late, and it goes back in full.
- **Your own arbiter.** The invoice can name who decides a dispute. That account signs the decision with its own passkey, and Paidmark's server is refused.
- **Money in the bank?** For a USDC invoice the client signs the payment first and makes the bank transfer after that. The signature covers one amount to this invoice's address and nothing else. When the money arrives, the invoice is paid without the client coming back ([Proof 26](docs/TECHNICAL.md#proof-transactions), through the SDF Test Anchor).
- **One recipient who cannot be paid does not stop the others.** If a contractor has no USDC trustline when the client approves, the other shares still go out. The contract keeps the missing share, and only that recipient can receive it later ([Proof 25](docs/TECHNICAL.md#proof-transactions)).
- **Is this really the studio?** A seller can name its website. The checkout reads the accounts that site lists in its `stellar.toml` and says whether the invoice comes from one of them. If the site does not list it, the pay buttons stay closed. The page also remembers, on the client's own device, which accounts it has paid, and says so when an invoice that looks familiar asks for money at another one.
- **No second opinion, no large amount.** Without a fresh second price the contract refuses invoices above 1,000 USD, and the checkout says that only one source was available.
- **Your server can be down.** Give an invoice your `https` address and every step of it arrives there as a signed message. The queue is Stellar itself: after an outage on either side the missed events are read again from the contract and delivered in order.
- **What it costs.** The network charged 0.063 XLM, less than one US cent, for a whole invoice: created, paid, two milestones approved and split three ways. The sponsor pays it, not the client ([every step, measured](docs/TECHNICAL.md#what-each-step-costs)).
- **The books can be checked.** `pnpm paidmark audit` recomputes every invoice from its receipts and compares the sum with the money the contract holds. **Check the books** in tab 4 does the same.

### Connect your own server

```bash
node examples/create-invoice.mjs https://your-studio.example/webhooks   # prints the pay link and the signing secret
SIGNING_SECRET=whsec_... node examples/webhook-receiver.mjs              # hands over a file for each paid milestone
```

Both are short files without dependencies, and the test suite runs them against the API. Message format, retries and limits: [webhooks](docs/TECHNICAL.md#webhooks).

**What is live and what is a demo convenience.** Every contract call, FX quote, passkey check and settlement described here runs live on **Stellar Testnet (Protocol 30)** against the contracts in `deployments/testnet.json`; nothing is deployed on Mainnet. One part is a convenience for visitors: the one-click showcase demo payer signs with a server-held Testnet software P-256 key, so anyone without a biometric device can try gasless approval immediately. Tab 1 creates a real browser WebAuthn passkey (FaceID, TouchID, Windows Hello, or a non-extractable WebCrypto key) that you control.

Main contracts on Stellar Testnet: escrow [`CD2FGK...ZZHY`](https://stellar.expert/explorer/testnet/contract/CD2FGK2IVDOR677BXUFLMSQDHPIU6V67ZSUJNNUFAZ2RXV2LMNXOZZHY), passkey account factory [`CD4J27...MSJR`](https://stellar.expert/explorer/testnet/contract/CD4J27LH5TLAAFNQ6NMGTNU5QO6CZD44SLAQNHKNSONSUXZE4EKUMSJR), exchange-rate guard [`CAO5AI...HDEP`](https://stellar.expert/explorer/testnet/contract/CAO5AI3JKDW53KXDR775MRUMBZT77FZEYP3NMMOST6ITVVBNKCBSHDEP). Selected transactions: [USDC invoice paid with a passkey](https://stellar.expert/explorer/testnet/tx/5d184123f06a74f962afcdea5146c721a98c554381d9d64a62f2a752c7cb07a4), [milestone released and split](https://stellar.expert/explorer/testnet/tx/277049394097693e9c6bbb64206a891ad61c965980a8fe029ec18fb28e335ae8), [lost passkey replaced](https://stellar.expert/explorer/testnet/tx/63d2a5dd1e4e8bbcee0894ceea09fa9b85300f7790c471ab5f2a16caab6eb828), [plain transfer locked into its invoice](https://stellar.expert/explorer/testnet/tx/f86bfd1fabd111dd6f6416d3329c48fb9954f3ed5682dc4a2bbc6dde8c35c64c), [late transfer returned](https://stellar.expert/explorer/testnet/tx/6a32afc1dd25f28e0891f69271ff1b9325a9651e72ee325c76640f6b5c719cec), [dispute decided for the client, everything returned](https://stellar.expert/explorer/testnet/tx/e5e2269f65de9e027835733a1af284ad179083e60ca1162c2d9f700c5dc6003f). All contracts and the 26 proofs: [evidence](docs/TECHNICAL.md#live-testnet-deployment).

## How to run

Requirements: Node 22+, pnpm 10, and for contracts Rust with the `wasm32v1-none` target plus `stellar` CLI 30.

```bash
pnpm install
pnpm build          # SDK, CLI, API, web app and recovery/paidmark-refund-exit.html
pnpm start          # http://127.0.0.1:8788 (API + web app, live Testnet)
```

`pnpm start` reads `deployments/testnet.json` and works without any secrets: if `.env` is missing, the API generates an ephemeral sponsor and relayer, funds them with Friendbot, and logs only their public keys. Open the app and press **Run 5-Second Live Protocol 30 Check**.

**Check the claims yourself:** open [paidmark.onrender.com/?view=check](https://paidmark.onrender.com/?view=check). Your own browser asks Stellar's public servers about every recorded transaction and hashes the code of the five contracts; Paidmark's server supplies the list, not the answers. On the command line, `pnpm paidmark proofs` reads all 51 recorded transactions from the ledger and compares each with its description, `pnpm paidmark verify-deployment` hashes the code that runs there, and `pnpm paidmark audit` checks the books. No key needed; together they take seconds, and a [daily job](.github/workflows/ledger.yml) runs all three.

Tests: `pnpm test` (672 TypeScript), `cargo test --workspace` (166 Rust), `pnpm test:e2e` (27 checks against live Testnet). Docker and all other commands: [technical reference](docs/TECHNICAL.md#how-to-run).

## Scope and limits

| Area | Testnet today | Not done |
| --- | --- | --- |
| Contracts | Deployed and exercised on Testnet | No Mainnet deployment, no external audit |
| Settlement | Circle EURC at face value for EUR invoices, one to one (default), and USDC and XLM at the Reflector rate. All three end to end on Testnet (XLM in Proofs 5 to 7, USDC in 12, 13 and 16, EURC in 22 and 23). `fund-demo` buys Testnet USDC on the SDEX | At most 25 USDC per demo funding; thin SDEX liquidity answers with a readable 409 or 502. Testnet EURC cannot be bought on the SDEX, so the demo payer's EURC comes from a stock filled at Circle's faucet; when it is empty the first screen offers USDC only |
| Fees and FX | 0 XLM user fees (sponsor fee bumps) and 0% protocol FX markup at the Reflector mid-market rate | Third-party fiat on/off-ramp fees are outside Paidmark and not included in the savings calculator |
| Seller identity | Studios can issue and cancel from their own passkey account (Proof #15) | The relayer quick-demo path is kept for zero-setup testing; its cancel code lives in the creating browser |
| Passkey recovery | CAP-71 guardian rotation. The guardian is a key of the API with a per-account recovery code (default), or a key that only the owner holds in a [recovery file](https://paidmark.onrender.com/?view=recover). The file opens the account on a new device, or empties it with `pnpm paidmark rescue`, with Paidmark switched off (Proof #27) | The guardian can only invoke `rotate_passkey`, but rotation grants future signing power: with the default, the API operator could take that step. One recovery key, no multisig |
| Demo payer | Server-held Testnet software passkey so anyone can pay without a biometric device; its release button says **as Demo Client (Server Test Key)**. Sponsor-paid funding (`fund-demo`, the `demo-wallet` deposit, passkey top-ups) is capped at 50 EUR / 55 USD per invoice (400 `DemoAmountLimitExceeded`) | Would not exist in production; larger invoices need the payer's own Testnet funds |
| Slippage | `paidmark-escrow` quotes live FX at funding and rejects drift from the recorded quote beyond `max_slippage_bps` (default 150 bps, up to 1,000 bps at creation); the creator refreshes a drifted draft with `requote_invoice` | A requote needs the creator's signature, so a payer who meets a drifted draft waits for the studio |
| Plain transfers | A deposit address per invoice and payer, locked or returned by anyone, no trusted party (Proofs 19 and 20). Transfers to the shared `W...` address are reconciled or returned by the escrow arbiter after it verifies the transfer event | Only for `W...` transfers: the arbiter is trusted to verify, and RPC keeps events for about 7 days; see `SECURITY.md` |
| Disputes | 7-day review window with the file hash on the ledger; the arbiter decides within a 14-day on-chain timeout, and a decision for the client returns all unreleased money at once (Proof 21). An invoice can name its own arbiter, and then Paidmark's key cannot decide it (Proof 24) | No arbitration service comes with it: both sides pick a person or a firm, and on demo invoices the visitor presses the arbiter's two buttons. A silent arbiter means the payer side wins by default (refund after expiry) |
| Smoke test | `pnpm smoke` needs no secrets: 42 passed, 0 failed, 1 skipped | All 42 checks need the deployer's `.env`, which holds the deployed escrow arbiter key |
| External wallets | The deposit address is a `C...` contract address, paid with a plain token transfer; exercised with the `stellar` CLI, `@stellar/stellar-sdk` 17.5 and a server-held Testnet wallet (USDC and XLM, up to 50 EUR / 55 USD). Freighter (Varial) payers sign the deposit and each approval; exercised on Testnet with a classic account that answers over the extension's message protocol | Not tried from an exchange: a sender that only supports classic `G...` payments cannot pay a contract address. Refunds go to the account the payer named, not to the sending account |
| Webhooks | At least once, in order per invoice, retried for 72 hours, for `https` addresses on the public internet | If the API itself is down for more than the 7 days that Testnet RPC keeps, events of that time cannot be read again; the invoice itself always can |
| Biometric passkeys | Real WebAuthn; needs `localhost` or an https domain as relying party | IP-address origins (such as 127.0.0.1) cannot use platform passkeys, so the app offers the instant P-256 key there |

## Links and documentation

| What | Link |
| --- | --- |
| Live App | https://paidmark.onrender.com |
| Live Client Checkout, USDC showcase (#1011) | https://paidmark.onrender.com/?invoice=1011 |
| Live Client Checkout, XLM showcase (#1003) | https://paidmark.onrender.com/?invoice=1003 |
| Live Stats & SHA-256 Heartbeat | https://paidmark.onrender.com/?view=stats |
| Offline Recovery HTML | https://paidmark.onrender.com/recovery |

- [`docs/TECHNICAL.md`](docs/TECHNICAL.md): checkout, escrow, routing, API, CLI, contracts, proofs and integrations
- [`ARCHITECTURE.md`](ARCHITECTURE.md), [`SECURITY.md`](SECURITY.md), [`AUDIT_REPORT.md`](AUDIT_REPORT.md)
- [`DIFFICULTIES.md`](DIFFICULTIES.md): engineering problems I hit on Testnet and how they were fixed

License: MIT.

## Development timeline

All of Paidmark was built during the hackathon. The deployer account's [first Testnet transaction](https://stellar.expert/explorer/testnet/tx/7dd0fd63c153a886f5481ba3d6246b73e9a071c8b3be0f78081cb0654dab9460) is from 22 December 2026, 12:31 UTC. I worked locally that day and pushed the result as the first commit in the evening, which is why it is large; the commits after it show each later step.

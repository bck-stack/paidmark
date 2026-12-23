# Waybill

![Waybill CI](https://github.com/bck-stack/waybill/actions/workflows/ci.yml/badge.svg)

**Bill in euros. Get paid in USDC.** Send one link. Your client pays with Face ID, without a wallet and without fees. The money waits in escrow until the client approves your work, then reaches you in seconds.

<p align="center">
  <a href="https://waybill-pay.onrender.com"><img src="docs/images/pay-with-face-id.gif" width="360" alt="A real run on a phone screen: a client opens a 2 EUR invoice, pays 2.1358 USDC with Face ID as a first-time user, and approves the first milestone."></a>
</p>

<p align="center"><em>A real run on Stellar Testnet, waits shortened: a first-time client [pays](https://stellar.expert/explorer/testnet/tx/8129134e67a7b024c1b10b9d4982049a3e56464532b6581d5c3f5c8bf66dd9bd) and [approves](https://stellar.expert/explorer/testnet/tx/cdbad4471b0b8c2c99d3731bf28b25a5dc3c2053fdcd62f92bda317353712289).</em></p>

**[Open the live app](https://waybill-pay.onrender.com)** · [An invoice that is already paid](https://waybill-pay.onrender.com/?invoice=1010) · [Live stats](https://waybill-pay.onrender.com/?view=stats) · [Telegram bot](https://t.me/waybill_pay_bot) · [Technical reference](docs/TECHNICAL.md)

## Try it in one minute

No wallet, no sign-up, no install. Everything uses test money.

1. Open the [live app](https://waybill-pay.onrender.com) and press **Pay it as your client**. A 2 EUR invoice is written to Stellar and its checkout opens.
2. Press **Pay with Face ID or Fingerprint**. Your device asks twice: once to open the account, once to pay. No device check at hand? **Pay Gaslessly on Testnet (Demo Payer)** does the same with a demo key.
3. Press **Approve & Release**. The first milestone goes to the contractor, the tax account and the studio in one transaction, and you get a receipt anyone can verify.
4. Now be the seller: **Bill a client of your own** makes an invoice, a QR code and a link.

## The problem

Freelancers, agencies and remote payroll teams want 5-second stablecoin settlement, but three things block adoption:

1. Payers will not install a wallet extension, guard a 24-word seed phrase, or buy XLM just to pay fees.
2. Pooled deposit addresses need memos. A missing or mistyped memo strands funds.
3. Invoices are priced in EUR or USD while payers hold USDC or XLM, which causes FX disputes and manual reconciliation.

## How Waybill solves it

| Problem | Protocol 30 building block | Waybill contract |
| --- | --- | --- |
| Seed phrases and gas | WebAuthn P-256 verified by `secp256r1_verify` (CAP-51) inside `CustomAccountInterface::__check_auth`, delegated recovery signers (CAP-71), `FeeBumpTransaction` sponsorship | `waybill-passkey-account`, `waybill-account-factory` |
| Memos | CAP-84 muxed contract addresses: `W... = (escrow contract, invoice id)`; for wallets that only send plain transfers, a contract address derived per invoice and payer | `waybill-escrow`, `waybill-deposit-box` |
| FX risk | Reflector fiat feed for the real EUR/USD rate, cross-checked against Chainlink (EUR) and RedStone (XLM, USDC), staleness, depeg and slippage guards | `waybill-fx-guard` |

### How it compares

| | Waybill | [Trustless Work](https://docs.trustlesswork.com/) (Stellar escrow API) | Bank wire or card invoice |
| --- | --- | --- | --- |
| Price | billed in EUR or USD, settled in USDC or XLM at an on-chain oracle rate | escrow amount set in a Stellar asset such as USDC | billed in fiat, FX spread set by the bank or processor |
| Client signs with | a passkey (FaceID, TouchID, Windows Hello); the fee is sponsored | a Stellar wallet that signs the API's unsigned transaction | bank app or card |
| Deposit address | one address per invoice and payer that takes a plain transfer from any wallet, plus one `W...` address per invoice for passkey payments | the escrow contract's address | IBAN plus a reference text |
| Release | each milestone splits to up to 5 recipients in one call | single release or multi release, each payout to its own receiver | no escrow |
| Client goes silent | contractor claims after a 7-day review window; unreleased funds refund after expiry | release signer and dispute resolver roles decide | collections |

The Trustless Work column follows its public docs as read on 23 December 2026.

## Where the money is protected

- **For the client.** Each milestone is paid out on the client's own signature. Work that is not right can be disputed, and unreleased money can go back after the invoice expires.
- **For the contractor.** A client who goes silent does not block the payout: after delivery and a 7-day review window the contractor can claim it.
- **For both.** The euro amount is fixed, the exchange rate is read from Reflector and compared with Chainlink and RedStone, and a payment outside the agreed drift is refused.
- **Sent from any wallet.** A plain transfer without a memo still finds its invoice. Too little, or too late, and it goes back in full.

**What is live and what is a demo convenience.** Every contract call, FX quote, passkey check and settlement described here runs live on **Stellar Testnet (Protocol 30)** against the contracts in `deployments/testnet.json`; nothing is deployed on Mainnet. One part is a convenience for visitors: the one-click showcase demo payer signs with a server-held Testnet software P-256 key, so anyone without a biometric device can try gasless approval immediately. Tab 1 creates a real browser WebAuthn passkey (FaceID, TouchID, Windows Hello, or a non-extractable WebCrypto key) that you control.

Main contracts on Stellar Testnet: escrow [`CDZCCJ...MUPT`](https://stellar.expert/explorer/testnet/contract/CDZCCJSM3YD4TUAR3OH55CLHGLBSWLK4WYVFVNOLXC3QP33WMLDZMUPT), passkey account factory [`CBBPFR...FQWO`](https://stellar.expert/explorer/testnet/contract/CBBPFRH57AAUKZ6BR5BK6YIHCF25ND4NXT4BOMXF4YBW6H4K5MCUFQWO), exchange-rate guard [`CCEFZQ...HMSB`](https://stellar.expert/explorer/testnet/contract/CCEFZQZMA7TMU54VOIX2O6J2OZE3WWQXLREZPUBDE34YMIUIQNWSHMSB). Selected transactions: [USDC invoice paid with a passkey](https://stellar.expert/explorer/testnet/tx/c45f8f059bd91d72be0fa48a944394b30a09fb9ed6698ac28e061b4f618093d7), [milestone released and split](https://stellar.expert/explorer/testnet/tx/549fddfd968a5b24b9a130bb65464f65c15ec9e6b545d98d92e706d2ed028486), [lost passkey replaced](https://stellar.expert/explorer/testnet/tx/bce4b4acf56ab9d39e9ca0d546f99fa5fca087de01f42e94750aceecee39f98d), [plain transfer locked into its invoice](https://stellar.expert/explorer/testnet/tx/c0ae55c8ac6d498faf030482c679c9889d9f4dd87bb0ebdf7c63c1cfd97479d5), [late transfer returned](https://stellar.expert/explorer/testnet/tx/c8d64552a213131bfbd17c17011f06366ed7881eeaa5860358c4e7bde3009078). All contracts and the 20 proofs: [evidence](docs/TECHNICAL.md#live-testnet-deployment).

## How to run

Requirements: Node 22+, pnpm 10, and for contracts Rust with the `wasm32v1-none` target plus `stellar` CLI 30.

```bash
pnpm install
pnpm build          # SDK, CLI, API, web app and recovery/waybill-refund-exit.html
pnpm start          # http://127.0.0.1:8788 (API + web app, live Testnet)
```

`pnpm start` reads `deployments/testnet.json` and works without any secrets: if `.env` is missing, the API generates an ephemeral sponsor and relayer, funds them with Friendbot, and logs only their public keys. Open the app and press **Run 5-Second Live Protocol 30 Check**.

Tests: `pnpm test` (493 TypeScript), `cargo test --workspace` (158 Rust), `pnpm test:e2e` (27 checks against live Testnet). Docker and all other commands: [technical reference](docs/TECHNICAL.md#how-to-run).

## Scope and limits

| Area | Testnet today | Not done |
| --- | --- | --- |
| Contracts | Deployed and exercised on Testnet | No Mainnet deployment, no external audit |
| Settlement | USDC (default) and XLM end to end: Proofs 12, 13 and 16, and `fund-demo` buys Testnet USDC on the SDEX from the browser | EUR invoices settle in USDC or XLM priced at the Reflector fiat EUR/USD rate; native EURC settlement waits for a Testnet EURC SAC with usable liquidity. At most 25 USDC per demo funding; thin SDEX liquidity answers with a readable 409 or 502 |
| Fees and FX | 0 XLM user fees (sponsor fee bumps) and 0% protocol FX markup at the Reflector mid-market rate | Third-party fiat on/off-ramp fees are outside Waybill and not included in the savings calculator |
| Seller identity | Studios can issue and cancel from their own passkey account (Proof #15) | The relayer quick-demo path is kept for zero-setup testing; its cancel code lives in the creating browser |
| Passkey recovery | CAP-71 guardian rotation; the guardian can only invoke `rotate_passkey`, but rotation grants future signing power | On Testnet the guardian is an API key of its own, gated by a per-account recovery code; production should use an independent multisig or hardware guardian |
| Demo payer | Server-held Testnet software passkey so anyone can pay without a biometric device; its release button says **as Demo Client (Server Test Key)**. Sponsor-paid funding (`fund-demo`, the `demo-wallet` deposit, passkey top-ups) is capped at 50 EUR / 55 USD per invoice (400 `DemoAmountLimitExceeded`) | Would not exist in production; larger invoices need the payer's own Testnet funds |
| Slippage | `waybill-escrow` quotes live FX at funding and rejects drift from the recorded quote beyond `max_slippage_bps` (default 150 bps, up to 1,000 bps at creation); the creator refreshes a drifted draft with `requote_invoice` | A requote needs the creator's signature, so a payer who meets a drifted draft waits for the studio |
| Plain transfers | A deposit address per invoice and payer, locked or returned by anyone, no trusted party (Proofs 19 and 20). Transfers to the shared `W...` address are reconciled or returned by the escrow arbiter after it verifies the transfer event | Only for `W...` transfers: the arbiter is trusted to verify, and RPC keeps events for about 7 days; see `SECURITY.md` |
| Disputes | 7-day review window; arbiter decides within a 14-day on-chain timeout | No independent arbitration service; a silent arbiter means the payer side wins by default (refund after expiry) |
| Smoke test | `pnpm smoke` needs no secrets: 42 passed, 0 failed, 1 skipped | All 42 checks need the deployer's `.env`, which holds the deployed escrow arbiter key |
| External wallets | The deposit address is a `C...` contract address, paid with a plain token transfer; exercised with the `stellar` CLI, `@stellar/stellar-sdk` 17.5 and a server-held Testnet wallet (USDC and XLM, up to 50 EUR / 55 USD). Freighter (Varial) payers sign the deposit and each approval; exercised on Testnet with a classic account that answers over the extension's message protocol | Not tried from an exchange: a sender that only supports classic `G...` payments cannot pay a contract address. Refunds go to the account the payer named, not to the sending account |
| Biometric passkeys | Real WebAuthn; needs `localhost` or an https domain as relying party | IP-address origins (such as 127.0.0.1) cannot use platform passkeys, so the app offers the instant P-256 key there |

## Links and documentation

| What | Link |
| --- | --- |
| Live App | https://waybill-pay.onrender.com |
| Live Client Checkout, USDC showcase (#1010) | https://waybill-pay.onrender.com/?invoice=1010 |
| Live Client Checkout, XLM showcase (#1003) | https://waybill-pay.onrender.com/?invoice=1003 |
| Live Stats & SHA-256 Heartbeat | https://waybill-pay.onrender.com/?view=stats |
| Offline Recovery HTML | https://waybill-pay.onrender.com/recovery |

- [`docs/TECHNICAL.md`](docs/TECHNICAL.md): checkout, escrow, routing, API, CLI, contracts, proofs and integrations
- [`ARCHITECTURE.md`](ARCHITECTURE.md), [`SECURITY.md`](SECURITY.md), [`AUDIT_REPORT.md`](AUDIT_REPORT.md)
- [`DIFFICULTIES.md`](DIFFICULTIES.md): engineering problems I hit on Testnet and how they were fixed

License: MIT.

## Development timeline

Waybill was developed locally and tested against Stellar Testnet before the initial commit.
The repository history therefore starts with a working codebase; the later commits are the fixes described in `AUDIT_REPORT.md`.

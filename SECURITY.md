# Security

Paidmark is a Testnet project. The contracts have been self-reviewed (see `AUDIT_REPORT.md`) but not externally audited. Do not deploy to Mainnet without an audit.

## Threat model

| Actor | Can | Cannot |
| --- | --- | --- |
| Anyone | Create invoices for themselves, call permissionless `refund_expired` after expiry, call `claim_milestone_after_review` once a delivered milestone's review window passed without a dispute (pays the invoice's splits) | Release milestones early, redirect refunds, reconcile a direct transfer into any invoice, claim other invoices' funds, bind themselves as payer of an unbound invoice |
| Payer (passkey account) | Fund the invoice bound to it, approve milestone releases, dispute a delivered milestone inside its 7-day review window | Release more than funded, release a milestone twice, refund or cancel funds of a milestone that is delivered and in review, or disputed and inside the 14-day arbiter timeout |
| Lead contractor (first split recipient) | Mark an unreleased milestone delivered before expiry (`mark_milestone_delivered`), which starts the review window and blocks refunds of that milestone | Release funds itself before the window ends, mark delivery after expiry, override a dispute |
| Creator (studio passkey account, or the demo relayer for quick demos) | Refresh the quote of its own unpaid draft (`requote_invoice`). Cancel an unfinished invoice (refund goes to the payer) unless a delivered milestone is in review or disputed (a dispute blocks for at most 14 days). A passkey creator signs `cancel_invoice` itself (`prepare-cancel` / `submit-cancel`); the API cancels relayer-created invoices only with the invoice's `cancelCode` | Take escrowed funds, reconcile direct transfers, rebind an invoice that already has a payer |
| Escrow arbiter (Testnet: its own API key) | Return an unallocated deposit (`refund_unallocated_deposit`, at most `balance - tracked`, once per `tx_ref`). Reconcile a plain SAC transfer into an invoice with that transfer's `tx_ref` (once per tx), resolve a disputed milestone to the splits or back to the payer side (`resolve_dispute`) | Move funds that an invoice holds anywhere except the invoice's own split recipients or its bound payer, reuse a `tx_ref`, touch undisputed milestones, keep a dispute locked beyond 14 days by staying silent |
| Guardian (optional) | Invoke `rotate_passkey` on the account it guards (CAP-71 delegation); on the Testnet demo an API key of its own, and only for callers holding the account's recovery code | Sign payments, deposits or releases directly (they fail with `Error(Auth, InvalidAction)`), change the pinned RP ID hash or the guardian |
| Sponsor relayer (API) | Pay fees, submit transactions, act as creator of quick-demo invoices | Sign for a passkey account; it only relays assertions the user produced. A prepared passkey challenge only submits through its own action and invoice (`PrepareMismatch`) |
| Escrow admin | Register the token contract accepted for a settlement symbol, replace the arbiter (`set_arbiter`) | Touch invoice funds |
| fx-guard admin | Change oracle addresses, staleness windows, depeg tolerance and maximum deviation (bounded) | Touch funds |

## WebAuthn and secp256r1

- Signatures must be low-S. The host's `secp256r1_verify` rejects high-S signatures by trapping; clients normalize with `derToCompactLowS` / `normalizeLowS`. Tests cover high-S rejection in Rust (`#[should_panic]`, and failed `require_auth` in signed auth entries) and normalization in TypeScript.
- The challenge is the Soroban authorization payload, which commits to the network id, nonce, expiration ledger and the full invocation tree. A signature for one call cannot be replayed for another (tested: replaying a signed release entry for the next milestone fails), and the host consumes the nonce.
- The verifier requires the User Present flag and the `webauthn.get` type.
- **RP ID pinning.** `paidmark-passkey-account::__constructor` takes `rp_id_hash: Option<BytesN<32>>` and stores it in `PasskeySignerInfo`. When it is set, `__check_auth` and `verify_assertion_preview` require `authenticator_data[0..32]` to equal it byte for byte and otherwise fail with `RpIdMismatch` (#26), so an assertion that a phishing origin obtained from the user's authenticator cannot authorize anything, even with a valid signature. `None` keeps the account usable from several origins (the CLI and multi-origin demos). The factory passes the value through `deploy_passkey_account`, the web app pins every new account to its own host name, and the Testnet demo payer and contractor accounts are pinned to `paidmark.local` (live proof 11 in `deployments/testnet.json`). The origin string inside `clientDataJSON` is not parsed; the RP ID hash is the binding the authenticator itself enforces.
- `clientDataJSON` is limited to 1,024 bytes and searched with exact byte matching.
- `verify_assertion_preview` and `verify_assertion` are read-only and change no state.

## Muxed address storage rules

- `MuxedAddress` is never used as a storage key; the `u64` id is extracted first.
- `deposit_for_invoice` checks that the muxed address's base address is the escrow itself, so a payment cannot be pointed at another contract's `W...` address.
- Settlement tokens are allow-listed by symbol (`set_pay_token`), so an invoice can never price a fake token as XLM.

## Deposit boxes: plain transfers without a trusted party

A payer whose wallet can only send a plain transfer pays an address of its own. The escrow deploys `paidmark-deposit-box` with the salt `sha256(invoice id as 8 big-endian bytes || XDR(payer address))`, so the address commits to the escrow, the invoice and the payer, and `deposit_box(invoice_id, payer)` names it before the contract exists.

- The box has one owner, the escrow, and one function, `pay`, which only the owner can call. Nobody else can move what arrives there.
- `fund_from_box(invoice_id, payer)` is permissionless: it can only lock the balance into that invoice, with that payer bound to it. An invoice bound to another payer is refused, so nobody can use someone else's deposit, and nobody becomes a payer without owning the box.
- `refund_box(invoice_id, payer, token)` is permissionless once the invoice cannot take the money any more, and pays only that payer. While the invoice is still payable it needs the payer's signature, so a stranger cannot bounce a deposit that is about to be locked. Any token sent there by mistake can be returned the same way.
- The amount rule is the one of the funding path: at least the slippage floor of the live and of the recorded quote. What exceeds the target stays in the box for `refund_box`.
- The checkout derives the address in the browser and shows it only when the API names the same one, so a tampered API response cannot redirect a payment.
- Limits: refunds go to the payer the box was derived for, not to the account that sent the transfer, so a payer enters an account they control. The Wasm hash is a constructor argument of the escrow and has no setter.

## Transfers to the shared `W...` address: trust model

The deposit box above needs no arbiter. This section covers the other case, a plain transfer straight to the escrow's `W...` address.

A contract cannot read the sender or the muxed id of a past SAC transfer; it only sees the escrow's pooled balance. `reconcile_direct_muxed_deposit` works from the unallocated part of it (`balance - tracked`), and that is why it can no longer be permissionless:

- **Finding 18 (critical).** The previous version was permissionless whenever `invoice.payer.is_some()`. Mallory could create her own invoice bound to `payer = Mallory`, wait for an honest payer's plain transfer to *their* `W...` address, call `reconcile_direct_muxed_deposit(mallory_invoice, Mallory)` to lock the victim's money into her invoice, then `cancel_invoice` it and receive the "refund".
- **Fix.** The call is now `reconcile_direct_muxed_deposit(invoice_id, payer, tx_ref: BytesN<32>)` and requires `arbiter.require_auth()`. The arbiter is a role in `EscrowConfig` set at construction (a dedicated API key on the Testnet deployment, replaceable by the admin with `set_arbiter`). It is a trusted relayer and indexer: before signing it verifies off chain the CAP-67 SAC `transfer` event (`from == payer`, `to == escrow`, `to_muxed_id == invoice_id`, total `amount` against the live quote) and passes that transaction's 32-byte hash as `tx_ref`. The contract stores `ReconciledTx(tx_ref) -> invoice_id` (persistent, TTL bumped) and rejects any reuse with `TxAlreadyReconciled` (#28), so one transfer can fund at most one invoice. `get_reconciled_tx(tx_ref)` exposes the mapping.
- **API.** `POST /api/invoices/:id/reconcile` reads `get_config` and refuses with 409 `ArbiterNotManaged` when the arbiter is not its own arbiter key. It requires transfer events from the payer to this invoice's `to_muxed_id` covering the live quote for bound and unbound invoices alike (403 `PayerNotVerified` otherwise), skips tx hashes that are already reconciled (409 `TxAlreadyReconciled` when none is left) and signs as the arbiter.
- **Money no invoice holds.** `reconcile_direct_muxed_deposit` locks `unallocated.min(target)`, where `target` is the larger of the live and the recorded quote. The rest of an overpayment, and any repeated, late or too small transfer, stays unallocated (`balance - tracked`, reported per token as `unallocatedStroops` by `GET /api/stats`) until `refund_unallocated_deposit` returns it. The contract caps a refund at the unallocated balance (`InsufficientUnallocated` #34) and accepts each `tx_ref` once, in the same registry as reconcile. `POST /api/invoices/:id/refund-unallocated` pays only the account whose transfer events it found, subtracts what the invoice already holds and earlier refunds, and refuses while the deposit can still fund the invoice (409 `ReconcilableDeposit`). Proof #17 is a live refund and its rejected replay.
- **Limits.** The arbiter is trusted to verify events correctly; a dishonest arbiter could lock an unrelated pooled deposit into a Draft invoice (the victim's funds would then follow that invoice's payer). It cannot pay itself, and the payer and splits are fixed by the invoice. `refund_unallocated_deposit` takes the recipient from the arbiter, so a dishonest arbiter could send unallocated money to a wrong address; funds locked in invoices are out of its reach. Public Testnet RPC keeps events for about 7 days, so an older transfer must be verified from an archive and reconciled with the Stellar CLI by the arbiter. Payers who use `deposit_for_invoice` or their deposit box need no arbiter at all.

## Contractor protection: review window and disputes

In the first version only the payer could release milestones and `refund_expired` always refunded the payer, so a client could receive the work, ignore approval until expiry and take 100% back (finding 19). Now:

- `mark_milestone_delivered(invoice_id, milestone_index)`: the lead contractor (`splits[0].recipient`) authorizes; the invoice must be `Funded` or `PartiallyReleased`, the milestone unreleased and not yet delivered, and the invoice not expired (so a contractor cannot block a refund that is already due). It stores `MilestoneDeliveredAt(invoice, index) = now` and starts `REVIEW_WINDOW_SECS = 7 * 86_400`.
- `dispute_milestone`: payer only, inside the window (`ReviewWindowClosed` #32 after it, `MilestoneNotDelivered` #31 before delivery). Sets `MilestoneDisputed(invoice, index)` and records `MilestoneDisputedAt(invoice, index) = now`.
- `claim_milestone_after_review`: permissionless once `now >= delivered_at + REVIEW_WINDOW_SECS` and not disputed (`MilestonePendingReview` #29 before, `MilestoneDisputed` #30 while disputed, also after the arbiter timeout). It uses the same 0-dust split code as `release_milestone`.
- `resolve_dispute(invoice_id, milestone_index, release_to_contractor)`: arbiter only, only for a disputed milestone. `true` releases it to the splits; `false` clears the delivery and dispute keys so the payer can again cancel or wait for expiry.
- `refund_expired` and `cancel_invoice` fail with `MilestonePendingReview` (#29) while any unreleased milestone is delivered and in review, and with `MilestoneDisputed` (#30) while one is disputed and `now < disputed_at + DISPUTE_TIMEOUT_SECS` (`14 * 86_400`). Undelivered milestones still refund normally after expiry.
- Arbiter timeout (finding 21): if the arbiter has not called `resolve_dispute` 14 days after the dispute, the dispute stops blocking refunds. After `expiry_ts` anyone can then call `refund_expired` (also from the offline refund exit page) and the payer receives all unreleased funds. The automatic claim stays blocked, so an absent arbiter can neither trap the escrow forever nor turn a dispute into a contractor payout.
- The payer can still release a delivered or disputed milestone early with `release_milestone`. `get_milestone_review(invoice_id)` returns `{ milestone_index, released, delivered_at, review_ends_at, disputed, disputed_at, dispute_timeout_at }` per milestone (`disputed_at` and `dispute_timeout_at` are 0 unless disputed); the API includes it as `milestoneReview` in `GET /api/invoices/:id`.
- Trust limit: during the 14 days after a dispute the milestone waits for the arbiter. After that the payer side wins by default (refund after expiry), so a contractor with a valid claim depends on the arbiter acting within 14 days; production should use an arbiter with a service-level commitment or a multisig.

## Testnet demo roles vs production

On the Testnet deployment the roles are separate keys (`roleSeparation` in `deployments/testnet.json`): the fee sponsor fee-bumps every transaction so users pay 0 XLM, the escrow arbiter signs reconcile, unallocated refunds and `resolve_dispute`, and the optional guardian signs `rotate_passkey` only, gated by a per-account recovery code. One API process holds all of them. The relayer channel is the inner transaction source and the creator of quick-demo invoices, whose per-invoice HMAC `cancelCode` lives in the creating browser. The one-click demo payer is a server-held Testnet software P-256 passkey. Production should also separate the operators: a fee sponsor with budgets and abuse controls, a dedicated arbiter key or service with a service-level commitment, an independent multisig or hardware guardian chosen by the user, studios issuing from their own passkey accounts (so the relayer is never a creator), and no server-held payer keys.

## Scope: slippage and external wallets

- Slippage: `paidmark-escrow` re-quotes live FX at funding and rejects drift from the creation quote beyond `max_slippage_bps` (default 150 bps, configurable up to 1,000 bps at creation, `MAX_SLIPPAGE_BPS`). USDC-settled EUR invoices see little drift (only EUR/USD moves). When a volatile XLM invoice stays unfunded across a sharp move, funding fails with `SlippageExceeded` until the creator calls `requote_invoice` (creator auth, `Draft` only, never after expiry), which records the live quote as the new reference. A payer never pays a rate outside the guard.
- Wallet extensions: a `G...` payer signs the exact Soroban authorization of `deposit_for_invoice` or `release_milestone` with `signAuthEntry`; the API verifies the Ed25519 signature against the named account before it submits, and the contract verifies it again. The extension shows what is signed, and the web app refuses an account or network other than the expected one.
- External wallets: the checkout gives every payer a `C...` deposit address, which takes a plain token transfer (see "Deposit boxes"). The shared `W...` address (CAP-84) stays available: `stellar` CLI 30 and `@stellar/stellar-sdk` 17.5 send SAC transfers to `W...` addresses today, and the arbiter verifies the transfer event before it reconciles the deposit. Consumer browser wallets and exchanges still need CAP-84 muxed contract support to pay `W...` addresses directly.
- Signer labels: a release on an invoice paid by the server-held demo payer is labelled **Approve & Release as Demo Client (Server Test Key, 0 XLM Fee)** because the server signs it; only invoices whose payer is the passkey created in this browser show **Approve & Release Milestone with My Passkey (0 XLM Fee)**.

## Passkey seller identity

`create_invoice(creator, ...)` calls `creator.require_auth()` and `cancel_invoice` calls `invoice.creator.require_auth()`. `POST /api/invoices/prepare-create` accepts only a deployed `paidmark-passkey-account` as `creatorAccount` (400 `CreatorNotPasskey`), simulates the call, and returns the 32-byte authorization payload as the WebAuthn challenge (hex and base64url). The payload commits to the full invocation, including the reference, amounts, milestones and splits, so the relayer cannot change any of them after the seller signed. `submit-create` attaches the assertion and submits inside a `FeeBumpTransaction`; it never returns a `cancelCode`. `prepare-cancel` refuses invoices whose creator is not a passkey account (409 `CreatorNotPasskey`) or that are closed (409 `InvalidInvoiceState`). Prepare ids expire after 5 minutes, are single use, and only submit through their own action and invoice (409 `PrepareMismatch`); the generic fund / release / milestone submit refuses them. Live Proof #15 (invoice #1007) is a studio passkey account signing both calls.

## USDC recipients

A USDC SAC transfer to a classic `G...` account fails without a USDC trustline, and a release pays every split recipient in one atomic call, so one such recipient would block every milestone of a USDC invoice until refund. The API refuses USDC splits containing a `G...` account without a Circle Testnet USDC trustline (400 `RecipientNoUsdcTrustline`) and defaults USDC splits to `accounts.usdcTaxVault` and `accounts.usdcStudioOps`. `C...` contract accounts hold SAC balances without a trustline.

## Oracles

EUR is priced by the Reflector fiat feed with the Chainlink EURC/USD feed as the second source, XLM and USDC by the Reflector crypto feed with RedStone as the second source: two fresh prices more than 200 bps apart stop the quote with `OracleDivergence` (#33). Chainlink has no EUR/USD feed on Stellar, so the EUR comparison also stops quotes when the euro stablecoin itself leaves the euro by more than 200 bps; the price paid always comes from Reflector. A comparison is skipped while its second source is missing or older than 24 hours; during that time the guard relies on Reflector plus the depeg and slippage limits.

`paidmark-fx-guard` accepts a Reflector price only when its timestamp lies in `[now - max_staleness_secs, now + MAX_FUTURE_SKEW_SECS]`, with `max_staleness_secs = 900` for the crypto feed and 3,600 for the fiat feed on the Testnet deployment and `MAX_FUTURE_SKEW_SECS = 60` (`paidmark_types::fx`). Older prices fail with `StaleOraclePrice` (#16), prices dated more than 60 seconds ahead of the ledger clock fail with `FuturePriceTimestamp` (#27), and `health()` reports either case as `stale`.

## CAP-71 guardian recovery

- `__check_auth` accepts delegated signers only when there is exactly one, it is the registered guardian, and every auth context is this account's own `rotate_passkey`. The guardian can only invoke `rotate_passkey` (direct transfers from the guardian fail with `Error(Auth, InvalidAction)`; the deploy script checks this live in Proof #14). Because key rotation grants future signing power, on Testnet the guardian is an API key of its own that acts only for the per-account recovery code, while production deployments should use an independent multisig or hardware guardian.
- Rotation keeps the account address, the guardian and the pinned RP ID hash. The API rejects a replacement passkey whose RP ID does not match the pin.
- When the web app opts in (default), an API key separate from the sponsor and the arbiter is the guardian. To stop anyone from rotating any guarded account, `POST /api/passkey/rotate` requires the account's recovery code: `HMAC-SHA256(guardian seed, "paidmark-guardian-recovery-v1|" || account)`, 128 bits, compared in constant time. It is returned only by the deploy call that created the account, never for an existing account. Users should keep a copy outside the browser.
- This is a Testnet trust model: the API operator can rotate guarded accounts, and a rotated key can then sign anything for the account. Production should register an independent guardian (a multisig, a hardware key or a second device).

## Factory address binding

The account address is derived from a salt over all four parameters that decide who controls the account:

```text
sha256( u32_be(len(credential_id)) || credential_id || public_key
     || (0x00 | 0x01 || rp_id_hash)
     || (0x00 | 0x01 || u32_be(len(x)) || x) )      x = XDR(guardian)
```

The length prefixes and `None` / `Some` tags make the encoding injective. Previously the salt was `sha256(credential_id || public_key)`; since a public key is not secret, an attacker could front-run a deployment with the victim's `(credential_id, public_key)` and attach their own guardian (or a phishing RP ID), and the API would silently return that existing account (finding 20). Now `predict_address` and `get_account` take `(credential_id, public_key, guardian, rp_id_hash)`, a squatting deploy with another guardian or RP ID lands at a different address, and the victim's address stays free. As defense in depth the API also compares `get_signer().guardian` and `rp_id_hash` of an existing account with the request and refuses with 409 `AccountParamsMismatch` on any difference. Covered by `salt_binds_credential_id_and_public_key`, `same_credential_with_different_key_cannot_squat_victim_address`, `different_guardian_or_rp_id_derives_different_address` and the API `hardening.test.ts`.

## Anchor and CCTP routes

- The anchor token belongs to the visitor: the API returns it with `Cache-Control: no-store`, does not store or log it, and records only its SHA-256 in the proof file.
- `POST /api/cctp/receive` accepts only messages for domain 27 whose `mintRecipient` and `destinationCaller` are Circle's `CctpForwarder` and whose hook data names a valid recipient, and simulates `mint_and_forward` before relaying. The relayer pays the fee and cannot change the recipient, which Circle's attestation covers.
- The pay button script has no dependencies, makes no requests and accepts digits only as the invoice id.

## API

- Every input is validated with Zod (hex lengths, uncompressed key prefix, address strkeys, decimal amounts, bps ranges, UUID request ids); JSON bodies are limited to 32 KB.
- Write endpoints are rate-limited per IP (40 per minute) to protect sponsor funds.
- Security headers: CSP `default-src 'self'`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`; `x-powered-by` disabled.
- Framing: `/api/*` and `/recovery` send `X-Frame-Options: DENY` and `frame-ancestors 'none'` (the recovery page keeps its own `default-src 'none'` CSP). Only the SPA pages drop `X-Frame-Options` and send `frame-ancestors 'self' https://web.telegram.org https://*.telegram.org`, so the Telegram Mini App can open inside Telegram Web. `default-src 'self'` still applies and no external script origin is allowed; the Mini App bridge (`apps/web/src/telegramWebApp.ts`) is bundled code, not the telegram.org script, and only sends presentation events.
- Telegram bot: read-only (0 XLM). Commands and `callback_query` buttons map to fixed read-only handlers; unknown callback data runs nothing. Every on-chain string in a reply is HTML-escaped (`&`, `<`, `>`, `"`), proof links must be `https://` or fall back to the derived Stellar Expert URL, and the bot token is scrubbed from `sendMessage` and `answerCallbackQuery` errors. Payments, releases and passkey changes only happen in the Mini App through the normal passkey flow.
- Error reports (`SENTRY_DSN`, off when empty): crashes, warnings, API answers of 400 and above and browser errors go to Sentry. An event holds the message, the stack and the route without ids; request bodies, headers, IP addresses and query strings are left out, and secret values and `S...` seeds are masked before sending.
- Webhooks: an address must be `https` on the public internet. The check runs on the address the connection uses, inside its DNS lookup, so a name that resolves to a private, local or reserved address is refused at every try, and redirects are not followed. Each invoice and address has its own signing secret, derived from the server's key and returned once; the status route shows the host name only. Anyone who knows an invoice number can see its delivery status and trigger a new try, which sends nothing but the same signed messages to the address the studio gave.
- The demo studio can be switched off by any visitor, for at most 10 minutes and for one invoice.
- Pending passkey actions expire after 5 minutes and are single use.
- Secrets come only from environment variables or the gitignored `.env`. When they are missing, ephemeral Testnet keys are generated in memory and only public keys are logged.
- The demo payer passkey private key is a Testnet-only key held by the API so that visitors without a wallet can pay. Production would not have this.
- Live USDC funding is bounded: one `fund-demo` (or passkey `fund/prepare`) buys at most 25 Testnet USDC on the SDEX, with `sendMax` at the Horizon path quote plus 5% and never above 1,000 XLM, and sends the payer exactly its shortfall.
- Demo funding ceiling (`apps/api/src/demo-limits.ts`): `createInvoice` accepts amounts up to 1,000,000, so without a ceiling a visitor could bill a huge XLM invoice and have the sponsor pay it. Everything the sponsor pays for is capped at 50 EUR / 55 USD per invoice (`invoice_amount_e7 <= 500_000_000` for EUR, `<= 550_000_000` for USD): `fund-demo` and the demo wallet's deposit (`fund-from-box` with `demo-wallet`) answer 400 `DemoAmountLimitExceeded` ("Demo payer funding is capped at 50 EUR (55 USD); pay larger invoices with your own passkey or external wallet") before the demo payer or external wallet is set up, topped up or used, and `fund/prepare` only tops a visitor's passkey up within the ceiling (above it the passkey must already hold the funds, otherwise the same 400). Showcase invoices (#1003 at 25 EUR, #1009 at 5 EUR), fresh demo invoices (5 EUR USDC, 25 EUR XLM), "Be the Client" invoices (2 EUR) and the smoke and E2E runs stay well inside it. The per-IP write limit still bounds how many such invoices one visitor can fund.
- `POST /api/invoices/:id/cancel` cancels only invoices the API created (403 otherwise) and only while they are open (409 for `Completed` or `Refunded`); the contract additionally refuses while a delivered milestone is in review or disputed (422 `MilestonePendingReview` / `MilestoneDisputed`).
- Cancel codes (finding 22): the API's relayer channel is the on-chain creator of every invoice it makes, so the route needs a second factor. `POST /api/invoices/create` returns `cancelCode = HMAC-SHA256(channel seed, "paidmark-invoice-cancel-v1|" || invoice id)` (first 32 hex characters, 128 bits, stateless). `POST /api/invoices/:id/cancel` and `POST /api/invoices/:id/refund` with `execute: true` require `{ cancelCode }` and answer 403 `InvalidCancelCode` for a missing or wrong code, compared in constant time before any chain call. The code is never part of `GET /api/invoices` or `GET /api/invoices/:id`, and the web app keeps it only in the creating browser (`localStorage` key `paidmark.cancelCodes`), so it shows the cancel button only there (or after the code is pasted). Showcase invoices such as #1003 were created by the deployer, so no code exists for them and the API refuses them (403). The refund simulation (`execute: false`) needs no code.
- Milestone review routes: `POST /api/invoices/:id/milestones/:idx/deliver/prepare` (lead contractor passkey), `.../dispute/prepare` (payer passkey), `POST /api/invoices/:id/milestones/submit`, and the permissionless `POST /api/invoices/:id/milestones/:idx/claim`, which simulates first and maps contract errors to 422.

## Browser key storage

The instant P-256 passkey is generated with `extractable: false` and stored as a `CryptoKey` in IndexedDB. Page scripts can ask it to sign but cannot export the private key. Clearing site data deletes it, and with it the ability to sign for that account, unless a guardian is configured: then the guardian can rotate a fresh key onto the same account (with the saved recovery code on the Testnet demo).

## Reporting

Please report issues privately to the maintainers before opening a public issue.

# Security

Waybill is a Testnet project. The contracts have been self-reviewed (see `AUDIT_REPORT.md`) but not externally audited. Do not deploy to Mainnet without an audit.

## Threat model

| Actor | Can | Cannot |
| --- | --- | --- |
| Anyone | Create invoices for themselves, call permissionless `refund_expired` after expiry, call `reconcile_direct_muxed_deposit` on payer-bound invoices | Release milestones, redirect refunds, claim other invoices' funds, bind themselves as payer of an unbound invoice |
| Payer (passkey account) | Fund the invoice bound to it, approve milestone releases | Release more than funded, release a milestone twice |
| Creator | Cancel an unfinished invoice (refund goes to the payer); bind the true sender of a direct `W...` transfer as payer of an unbound invoice (`reconcile_direct_muxed_deposit`) | Take escrowed funds, rebind an invoice that already has a payer |
| Guardian (optional) | Rotate the passkey of the account it guards (CAP-71 delegation, `rotate_passkey` only); on the Testnet demo the API sponsor, and only for callers holding the account's recovery code | Authorize payments, deposits or releases, change the pinned RP ID hash or the guardian |
| Sponsor relayer (API) | Pay fees, submit transactions | Sign for a passkey account; it only relays assertions the user produced |
| Escrow admin | Register the token contract accepted for a settlement symbol | Touch invoice funds |
| fx-guard admin | Change oracle address, staleness window, depeg tolerance (bounded) | Touch funds |

## WebAuthn and secp256r1

- Signatures must be low-S. The host's `secp256r1_verify` rejects high-S signatures by trapping; clients normalize with `derToCompactLowS` / `normalizeLowS`. Tests cover high-S rejection in Rust (`#[should_panic]`, and failed `require_auth` in signed auth entries) and normalization in TypeScript.
- The challenge is the Soroban authorization payload, which commits to the network id, nonce, expiration ledger and the full invocation tree. A signature for one call cannot be replayed for another (tested: replaying a signed release entry for the next milestone fails), and the host consumes the nonce.
- The verifier requires the User Present flag and the `webauthn.get` type.
- **RP ID pinning.** `waybill-passkey-account::__constructor` takes `rp_id_hash: Option<BytesN<32>>` and stores it in `PasskeySignerInfo`. When it is set, `__check_auth` and `verify_assertion_preview` require `authenticator_data[0..32]` to equal it byte for byte and otherwise fail with `RpIdMismatch` (#26), so an assertion that a phishing origin obtained from the user's authenticator cannot authorize anything, even with a valid signature. `None` keeps the account usable from several origins (the CLI and multi-origin demos). The factory passes the value through `deploy_passkey_account`, the web app pins every new account to its own host name, and the Testnet demo payer and contractor accounts are pinned to `waybill.local` (live proof 11 in `deployments/testnet.json`). The origin string inside `clientDataJSON` is not parsed; the RP ID hash is the binding the authenticator itself enforces.
- `clientDataJSON` is limited to 1,024 bytes and searched with exact byte matching.
- `verify_assertion_preview` and `verify_assertion` are read-only and change no state.

## Muxed address storage rules

- `MuxedAddress` is never used as a storage key; the `u64` id is extracted first.
- `deposit_for_invoice` checks that the muxed address's base address is the escrow itself, so a payment cannot be pointed at another contract's `W...` address.
- Settlement tokens are allow-listed by symbol (`set_pay_token`), so an invoice can never price a fake token as XLM.

## Direct transfer reconciliation: honest limits

A contract cannot read the muxed id of a past SAC transfer. `reconcile_direct_muxed_deposit` therefore works from the escrow's unallocated balance (`balance - tracked`):

- For payer-bound invoices (`payer == Some(expected)`) it is permissionless: whoever triggers it, the funds and the refund can only ever belong to `expected`.
- For unbound invoices it requires `invoice.creator.require_auth()`. An earlier version required `payer.require_auth()` instead, which only proved that the caller controls `payer`, not that `payer` sent the transfer, so anyone could front-run the reconcile with their own address and take milestone control and the refund (`AUDIT_REPORT.md` finding 15). The creator is the party that can check who actually paid. The API signs as creator only for invoices it created, and in `already-sent` mode only after it finds SAC `transfer` events from the claimed payer to the escrow tagged with this invoice's `to_muxed_id` and adding up to at least the live quote; otherwise it answers 403 (`CreatorSignatureRequired`, `PayerNotVerified`).
- If two direct transfers for different bound invoices are pending at the same time, reconciliation order decides which invoice locks first. Each invoice can only lock up to its own quote and the other stays reconcilable while funds remain. Off-chain indexers should confirm the transfer event's `to_muxed_id` before reconciling.

## Oracle timestamps

`waybill-fx-guard` accepts a Reflector price only when its timestamp lies in `[now - max_staleness_secs, now + MAX_FUTURE_SKEW_SECS]`, with `max_staleness_secs = 900` on the Testnet deployment and `MAX_FUTURE_SKEW_SECS = 60` (`waybill_types::fx`). Older prices fail with `StaleOraclePrice` (#16), prices dated more than 60 seconds ahead of the ledger clock fail with `FuturePriceTimestamp` (#27), and `health()` reports either case as `stale`.

## CAP-71 guardian recovery

- `__check_auth` accepts delegated signers only when there is exactly one, it is the registered guardian, and every auth context is this account's own `rotate_passkey`. The guardian can never move funds; the deploy script also checks live that a guardian-authorized SAC transfer from the account is rejected (Proof #14).
- Rotation keeps the account address, the guardian and the pinned RP ID hash. The API rejects a replacement passkey whose RP ID does not match the pin.
- When the web app opts in (default), the API sponsor is the guardian. To stop anyone from rotating any sponsor-guarded account, `POST /api/passkey/rotate` requires the account's recovery code: `HMAC-SHA256(sponsor seed, "waybill-guardian-recovery-v1" || account)`, 128 bits, compared in constant time. It is returned only by the deploy call that created the account, never for an existing account. Users should keep a copy outside the browser.
- This is a Testnet trust model: the sponsor operator can rotate guarded accounts. Production should register an independent guardian (a second device, a custodian contract or a multisig).

## Factory address binding

The account address is derived from the salt `sha256(credential_id || public_key)`, and the factory stores deployments under `AccountBySalt(salt)`. `predict_address(credential_id, public_key)` and `get_account(credential_id, public_key)` take both values. An address is therefore a commitment to the key that controls it: someone who learns an unused credential id can only deploy `(credential_id, attacker_key)`, which lands at a different address, and the victim can still deploy at theirs. Covered by `salt_binds_credential_id_and_public_key` and `same_credential_with_different_key_cannot_squat_victim_address`.

## API

- Every input is validated with Zod (hex lengths, uncompressed key prefix, address strkeys, decimal amounts, bps ranges, UUID request ids); JSON bodies are limited to 32 KB.
- Write endpoints are rate-limited per IP (40 per minute) to protect sponsor funds.
- Security headers: CSP `default-src 'self'`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`; `x-powered-by` disabled.
- Framing: `/api/*` and `/recovery` send `X-Frame-Options: DENY` and `frame-ancestors 'none'` (the recovery page keeps its own `default-src 'none'` CSP). Only the SPA pages drop `X-Frame-Options` and send `frame-ancestors 'self' https://web.telegram.org https://*.telegram.org`, so the Telegram Mini App can open inside Telegram Web. `default-src 'self'` still applies and no external script origin is allowed; the Mini App bridge (`apps/web/src/telegramWebApp.ts`) is bundled code, not the telegram.org script, and only sends presentation events.
- Telegram bot: read-only (0 XLM). Commands and `callback_query` buttons map to fixed read-only handlers; unknown callback data runs nothing. Every on-chain string in a reply is HTML-escaped (`&`, `<`, `>`, `"`), proof links must be `https://` or fall back to the derived Stellar Expert URL, and the bot token is scrubbed from `sendMessage` and `answerCallbackQuery` errors. Payments, releases and passkey changes only happen in the Mini App through the normal passkey flow.
- Pending passkey actions expire after 5 minutes and are single use.
- Secrets come only from environment variables or the gitignored `.env`. When they are missing, ephemeral Testnet keys are generated in memory and only public keys are logged.
- The demo payer passkey private key is a Testnet-only key held by the API so that judges without a wallet can pay. Production would not have this.
- Live USDC funding is bounded: one `fund-demo` (or passkey `fund/prepare`) buys at most 25 Testnet USDC on the SDEX, with `sendMax` at the Horizon path quote plus 5% and never above 1,000 XLM, and sends the payer exactly its shortfall.
- `POST /api/invoices/:id/cancel` cancels only invoices the API created (403 otherwise) and only while they are open (409 for `Completed` or `Refunded`).

## Browser key storage

The instant P-256 passkey is generated with `extractable: false` and stored as a `CryptoKey` in IndexedDB. Page scripts can ask it to sign but cannot export the private key. Clearing site data deletes it, and with it the ability to sign for that account, unless a guardian is configured: then the guardian can rotate a fresh key onto the same account (with the saved recovery code on the Testnet demo).

## Reporting

Please report issues privately to the maintainers before opening a public issue.

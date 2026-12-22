# Security

Waybill is a Testnet project. The contracts have been self-reviewed (see `AUDIT_REPORT.md`) but not externally audited. Do not deploy to Mainnet without an audit.

## Threat model

| Actor | Can | Cannot |
| --- | --- | --- |
| Anyone | Create invoices for themselves, call permissionless `refund_expired` after expiry, call `reconcile_direct_muxed_deposit` on payer-bound invoices | Release milestones, redirect refunds, claim other invoices' funds |
| Payer (passkey account) | Fund the invoice bound to it, approve milestone releases | Release more than funded, release a milestone twice |
| Creator | Cancel an unfinished invoice (refund goes to the payer) | Take escrowed funds |
| Guardian (optional) | Rotate the passkey of the account it guards (CAP-71 delegation) | Authorize payments, deposits or releases |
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

- For payer-bound invoices it is permissionless: whoever triggers it, refunds can only reach the bound payer.
- For unbound invoices the claimed payer must authorize, so nobody can attach someone else's transfer to themselves.
- If two direct transfers for different bound invoices are pending at the same time, reconciliation order decides which invoice locks first. Each invoice can only lock up to its own quote and the other stays reconcilable while funds remain. Off-chain indexers should confirm the transfer event's `to_muxed_id` before reconciling.

## Factory address binding

The account address is derived from the salt `sha256(credential_id || public_key)`, and the factory stores deployments under `AccountBySalt(salt)`. `predict_address(credential_id, public_key)` and `get_account(credential_id, public_key)` take both values. An address is therefore a commitment to the key that controls it: someone who learns an unused credential id can only deploy `(credential_id, attacker_key)`, which lands at a different address, and the victim can still deploy at theirs. Covered by `salt_binds_credential_id_and_public_key` and `same_credential_with_different_key_cannot_squat_victim_address`.

## API

- Every input is validated with Zod (hex lengths, uncompressed key prefix, address strkeys, decimal amounts, bps ranges, UUID request ids); JSON bodies are limited to 32 KB.
- Write endpoints are rate-limited per IP (40 per minute) to protect sponsor funds.
- Security headers: CSP `default-src 'self'`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`; `x-powered-by` disabled.
- Pending passkey actions expire after 5 minutes and are single use.
- Secrets come only from environment variables or the gitignored `.env`. When they are missing, ephemeral Testnet keys are generated in memory and only public keys are logged.
- The demo payer passkey private key is a Testnet-only key held by the API so that judges without a wallet can pay. Production would not have this.

## Browser key storage

The instant P-256 passkey is generated with `extractable: false` and stored as a `CryptoKey` in IndexedDB. Page scripts can ask it to sign but cannot export the private key. Clearing site data deletes it, and with it the ability to sign for that account (unless a guardian is configured).

## Reporting

Please report issues privately to the maintainers before opening a public issue.

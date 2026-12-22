# Waybill architecture

## Components

```text
 Browser (React 19)                      apps/api (Express)                      Stellar Testnet (Protocol 30)
 ------------------                      ------------------                      -----------------------------
 WebAuthn ES256 passkey  --challenge-->  prepare: simulate (recording),          waybill-account-factory
 or WebCrypto P-256 key  <--payload---   capture auth payload                      deploys waybill-passkey-account
 signs payload           --assertion-->  submit: attach signature,               waybill-passkey-account
                                         simulate (enforcing), sign inner          __check_auth: WebAuthn + secp256r1_verify
                                         as relayer, wrap in FeeBumpTransaction  waybill-escrow
                                         paid by sponsor, send, poll               invoices, W... deposits, milestones, splits
 GET /api/state, /quote  ------------->  read-only simulations                   waybill-fx-guard
                                                                                   Reflector SEP-40 (EURC, USDC, XLM)
```

- `contracts/waybill-types`: shared `WaybillError` (codes 1 to 25), `WebAuthnSigData`, the WebAuthn verifier, the SEP-40 client, checked FX math, split and milestone validation, TTL helpers, and test support (software P-256 passkey, mock Reflector).
- `packages/sdk`: browser-safe WebAuthn helpers (DER to low-S, COSE and SPKI key extraction, software passkey), a dependency-free CAP-84 codec, FX helpers and receipt export, plus a Node Stellar client with the 2-pass custom-account flow and fee-bump sponsorship.
- `apps/api`: Zod-validated HTTP API, gasless sponsor relayer, prepare/submit store for externally signed passkey actions, 5-check self-test, static host for `apps/web/dist`.
- `apps/web`: the 4-tab app. It talks only to the API and bundles the browser entry of the SDK (no Stellar SDK in the browser).

## Telegram bot and Mini App

```text
 Telegram client                      apps/api (src/telegram.ts)               apps/web (Mini App)
 ---------------                      --------------------------               -------------------
 /quote, /invoice, ...  --update-->   parse, run read-only handler
 callback button        --update-->   answerCallbackQuery, same handler
                        <--card----   sendMessage: HTML + inline_keyboard
 web_app button  ---------------------- opens <origin>/?invoice=1003&tg=1 -->  telegramWebApp.ts: ready, expand,
                                                                               header/background colour, data-tg="1"
                                                                               passkey checkout as on the web
```

- The bot only reads (`quote`, `getInvoice`, `stats`, `state`). Callback data (`cb:quote:<amt>:<cur>:<pay>`, `cb:invoice:<id>`, `cb:stats`, `cb:proofs`, `cb:help`) is matched against fixed patterns and mapped to the same commands; nothing else runs.
- Cards are built from escaped strings (`escapeHtml`) and returned as `ButtonSpec` rows (Mini App path or callback). `inlineKeyboard` binds them to the public origin (`WAYBILL_PUBLIC_ORIGIN`, else the request origin) and drops `web_app` buttons when that origin is not `https://`, as Telegram requires.
- The Mini App bridge is local code: it posts `web_app_ready`, `web_app_expand`, `web_app_set_header_color` and `web_app_set_background_color` through `TelegramWebviewProxy.postEvent` (mobile and desktop) or `window.parent.postMessage` to `https://web.telegram.org`. `?tab=passkey|invoice|escrow|audit` selects the first tab.
- Framing: SPA responses send `frame-ancestors 'self' https://web.telegram.org https://*.telegram.org` without `X-Frame-Options`; `/api/*` and `/recovery` keep `X-Frame-Options: DENY` and `frame-ancestors 'none'`.

## CAP-51 and CAP-71: the passkey account

`__check_auth(signature_payload, signature: Option<WebAuthnSigData>, auth_contexts)`:

1. If the auth entry carries CAP-71 delegated signers (`env.custom_account().get_delegated_signers()` is non-empty), the only accepted delegate is the registered guardian, and only when every context is a call to this account's own `rotate_passkey`. The account then calls `delegate_auth(guardian)`. The guardian can never move funds. Off-chain, `WaybillStellar` builds such an entry with a `{ kind: "delegates", delegates }` signer (`buildWithDelegatesEntry`, void account signature, each delegate signing the shared payload); the API uses it for `POST /api/passkey/rotate` with the sponsor as guardian.
2. Otherwise the signature must be present and is verified by `verify_webauthn_assertion`:
   - public key starts with `0x04` (uncompressed SEC1, 65 bytes),
   - `authenticatorData` is at least 37 bytes and the User Present bit (`flags & 0x01`) is set,
   - if the account pins `rp_id_hash`, `authenticatorData[0..32]` equals it byte for byte (otherwise `RpIdMismatch`, #26),
   - `clientDataJSON` (at most 1,024 bytes) contains `"type":"webauthn.get"` and `"challenge":"<base64url(signature_payload)>"` (43 characters, no padding),
   - `digest = SHA-256(authenticatorData || SHA-256(clientDataJSON))`,
   - `env.crypto().secp256r1_verify(public_key, digest, signature)`, which traps on an invalid or high-S signature.
3. `auth_count` is incremented, which is why the enforcing simulation pass is required (it adds the instance entry to the read-write footprint).

Clients must normalize ECDSA signatures to low-S (`s <= n / 2`, `n = FFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551`). `derToCompactLowS` and `normalizeLowS` in `@waybill/sdk` do this for both browser DER signatures and WebCrypto raw signatures.

The factory derives `salt = sha256(credential_id || public_key)`, deploys with `deployer().with_current_contract(salt).deploy_contract(ContractExecutable::Wasm(hash), (credential_id, public_key, guardian, rp_id_hash))` (the SDK 30 replacement for the deprecated `deploy_v2`), stores `AccountBySalt(salt) -> address` and emits `PasskeyAccountDeployed`. Because the public key is part of the salt, an address commits to the key that controls it, and `predict_address` / `get_account` take `(credential_id, public_key)`. `verify_assertion` (with an optional `rp_id_hash`) lets a client prove a brand-new key verifies on-chain in a zero-fee simulation before any account exists.

## Fee-bump sponsorship

```text
FeeBumpTransaction (fee source: sponsor G...)
  inner Transaction (source: relayer channel G..., sequence from relayer)
    InvokeHostFunction escrow.release_milestone(1001, 0)
      auth: SorobanAuthorizationEntry for passkey account C...
            signature = WebAuthnSigData over the entry's payload
```

The passkey account is never a transaction source and never pays fees. The relayer holds a sequence number only; all fees are charged to the sponsor. The API serializes submissions through a mutex so the relayer sequence cannot race, and fetches a fresh sequence at submit time because auth signatures bind the nonce and expiration ledger, not the transaction sequence.

## CAP-84: invoice deposit addresses

`W...` strkeys encode `contract_id (32 bytes) || invoice_id (u64, big-endian)` with version byte `22 << 3`. `deriveInvoiceAddress(escrow, id)` uses `encodeMuxedContractAddress(escrow, String(id))`; `encodeMuxedContractLocal` is a dependency-free twin used in the browser and cross-checked in tests.

`deposit_for_invoice(payer, to_muxed, amount)`:

1. `payer.require_auth()` (covers the nested token transfer).
2. `to_muxed.address() == current_contract_address()` else `WrongContractAddress`.
3. `invoice_id = to_muxed.id()` else `MissingInvoiceId`.
4. Invoice must be `Draft` and unexpired; binds `payer` if unset, else must match.
5. Live quote within `max_slippage_bps` of the creation quote, `amount >= live quote`.
6. `token.transfer(payer, to_muxed, amount)`: the SAC credits the escrow and emits the muxed id in the transfer event.

Storage rule: the host rejects `MuxedAddress` inside storage keys, so every key uses the plain `u64` (`DataKey::Invoice(u64)`, `DataKey::Receipts(u64)`).

`reconcile_direct_muxed_deposit(invoice_id, payer)` handles wallets that only know how to send a plain SAC transfer. It locks `min(unallocated, max(live quote, creation quote))` where `unallocated = token.balance(escrow) - tracked[token]`. `tracked[token]` is the sum of all funded, unreleased escrow for that token, so funds already locked by other invoices can never be claimed twice. Authorization: none when the invoice already has a bound payer (funds and refund can only reach that payer); `invoice.creator.require_auth()` when it does not, because only the creator can check who really sent the transfer and `payer.require_auth()` would let anyone bind themselves.

## SEP-40 FX guard

Reflector returns `PriceData { price, timestamp }` with `decimals() = 14`. `normalize_price_e7` converts to 7-decimal USD with checked `i128` math. Guards:

- staleness: `now > ts && now - ts > max_staleness_secs` (900 s) gives `StaleOraclePrice`;
- future skew: `ts > now && ts - now > MAX_FUTURE_SKEW_SECS` (60 s) gives `FuturePriceTimestamp` (#27); `health()` reports either case as `stale`;
- depeg: for USDC and USDT, `|usd_e7 - 10_000_000| > 10_000_000 * tolerance_bps / 10_000` (200 bps) gives `StablecoinDepegged`;
- quote: `pay_amount = ceil(invoice_amount_e7 * invoice_price_e7 / pay_price_e7)`, a single rounding step, up, so the payee never receives less than the invoice value.

The escrow calls the guard with `try_quote_settlement` and propagates the guard's own error code.

## Milestones and splits

- `release_milestone(id, index)` requires `payer.require_auth()`.
- Payout is `funded * bps / 10_000` floored, except when this is the last unreleased milestone, which takes `funded - released` exactly (release order does not matter).
- Each split share is `payout * bps / 10_000` floored, except the last recipient, which takes `payout - distributed`.
- The result is stored as a `MilestoneReceipt` (payouts, USD value, locked rate, ledger, time).

## Invariants

1. `sum(milestone bps) == 10_000` and `sum(split bps) == 10_000`, 1 to 5 entries each, every entry `> 0`, no duplicate recipients.
2. For every invoice: `released_amount + refunded_amount <= funded_amount`, and after completion `released_amount == funded_amount`.
3. `tracked[token] == sum(funded - released - refunded)` over open invoices of that token.
4. A milestone is released at most once; a `Completed` or `Refunded` invoice never moves funds again.
5. Refunds only ever pay `invoice.payer`.
6. No arithmetic wraps: every operation is checked and returns `MathOverflow`; release builds also set `overflow-checks = true`.

## Storage and TTL

New persistent entries start at the network minimum TTL. Contracts extend an entry only when it has less than 1 day left, and only to 8 days, and use `extend_ttl_for_contract_instance` so the large Wasm code entry is never extended by user transactions. On Testnet today a long code extension costs thousands of XLM; operators extend code TTL off-chain with `stellar contract extend` when needed.

## Data flow of a passkey release

1. Browser `POST /release/prepare {milestoneIndex}`.
2. API builds the call with the relayer as source, simulates in recording mode, finds the auth entry for the passkey account, computes its payload with `authorizeEntry`, and returns `challengeHex32`.
3. Browser signs the challenge with `navigator.credentials.get` (or the WebCrypto key), converts DER to low-S `r || s`, and `POST /release/submit` with the assertion.
4. API re-runs `authorizeEntry` with a callback that checks the payload is unchanged and returns `{ signatureScVal }`, simulates again in enforcing mode (this runs `__check_auth`), assembles, signs as relayer, wraps in a `FeeBumpTransaction` signed by the sponsor, submits and polls.

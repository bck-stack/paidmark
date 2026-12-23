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
                                         paid by sponsor, send, poll               invoices, W... deposits, milestones, splits,
                                                                                   review window, arbiter reconcile
 GET /api/state, /quote  ------------->  read-only simulations                   waybill-fx-guard
                                                                                   Reflector SEP-40 (EURC, USDC, XLM)
```

- `contracts/waybill-types`: shared `WaybillError` (codes 1 to 32, mirrored in `packages/sdk/src/errors.ts`), `WebAuthnSigData`, the WebAuthn verifier, the SEP-40 client, checked FX math, split and milestone validation, TTL helpers, and test support (software P-256 passkey, mock Reflector).
- `packages/sdk`: browser-safe WebAuthn helpers (DER to low-S, COSE and SPKI key extraction, software passkey), a dependency-free CAP-84 codec, FX helpers and receipt export, plus a Node Stellar client with the 2-pass custom-account flow and fee-bump sponsorship.
- `apps/api`: Zod-validated HTTP API, gasless sponsor relayer, prepare/submit store for externally signed passkey actions, 5-check self-test, static host for `apps/web/dist`.
- `apps/web`: the 4-tab app. It talks only to the API and bundles the browser entry of the SDK (no Stellar SDK in the browser). Vitest component and logic tests run in jsdom with a stubbed `fetch` (`src/**/*.test.ts(x)`).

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

1. If the auth entry carries CAP-71 delegated signers (`env.custom_account().get_delegated_signers()` is non-empty), the only accepted delegate is the registered guardian, and only when every context is a call to this account's own `rotate_passkey`. The account then calls `delegate_auth(guardian)`. The guardian can only invoke `rotate_passkey` (direct transfers from the guardian fail with `Error(Auth, InvalidAction)`). Because key rotation grants future signing power, Testnet demo accounts use the API sponsor + per-account recovery code for convenience, while production deployments should use an independent multisig or hardware guardian. Off-chain, `WaybillStellar` builds such an entry with a `{ kind: "delegates", delegates }` signer (`buildWithDelegatesEntry`, void account signature, each delegate signing the shared payload); the API uses it for `POST /api/passkey/rotate` with the sponsor as guardian.
2. Otherwise the signature must be present and is verified by `verify_webauthn_assertion`:
   - public key starts with `0x04` (uncompressed SEC1, 65 bytes),
   - `authenticatorData` is at least 37 bytes and the User Present bit (`flags & 0x01`) is set,
   - if the account pins `rp_id_hash`, `authenticatorData[0..32]` equals it byte for byte (otherwise `RpIdMismatch`, #26),
   - `clientDataJSON` (at most 1,024 bytes) contains `"type":"webauthn.get"` and `"challenge":"<base64url(signature_payload)>"` (43 characters, no padding),
   - `digest = SHA-256(authenticatorData || SHA-256(clientDataJSON))`,
   - `env.crypto().secp256r1_verify(public_key, digest, signature)`, which traps on an invalid or high-S signature.
3. `auth_count` is incremented, which is why the enforcing simulation pass is required (it adds the instance entry to the read-write footprint).

Clients must normalize ECDSA signatures to low-S (`s <= n / 2`, `n = FFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551`). `derToCompactLowS` and `normalizeLowS` in `@waybill/sdk` do this for both browser DER signatures and WebCrypto raw signatures.

The factory derives `salt = sha256(u32_be(len(credential_id)) || credential_id || public_key || (0x00 | 0x01 || rp_id_hash) || (0x00 | 0x01 || u32_be(len) || XDR(guardian)))`, deploys with `deployer().with_current_contract(salt).deploy_contract(ContractExecutable::Wasm(hash), (credential_id, public_key, guardian, rp_id_hash))` (the SDK 30 replacement for the deprecated `deploy_v2`), stores `AccountBySalt(salt) -> address` and emits `PasskeyAccountDeployed`. Because the key, the RP ID pin and the guardian are all part of the salt, an address commits to everything that controls it, and `predict_address` / `get_account` take `(credential_id, public_key, guardian, rp_id_hash)`. Someone who deploys a victim's public key with another guardian or RP ID lands at a different address. `verify_assertion` (with an optional `rp_id_hash`) lets a client prove a brand-new key verifies on-chain in a zero-fee simulation before any account exists.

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

`reconcile_direct_muxed_deposit(invoice_id, payer, tx_ref)` handles wallets that only know how to send a plain SAC transfer. It locks `min(unallocated, max(live quote, creation quote))` where `unallocated = token.balance(escrow) - tracked[token]`. `tracked[token]` is the sum of all funded, unreleased escrow for that token, so funds already locked by other invoices can never be claimed twice. Authorization: `arbiter.require_auth()` for every invoice. The escrow is constructed as `__constructor(admin, fx_guard, arbiter)`; the arbiter (the API sponsor on Testnet, replaceable by the admin through `set_arbiter`) verifies the CAP-67 SAC `transfer` event off chain (`from == payer`, `to == escrow`, `to_muxed_id == invoice_id`, `amount >= live quote`) and passes that transaction's 32-byte hash as `tx_ref`. `ReconciledTx(tx_ref) -> invoice_id` is stored and a reused `tx_ref` fails with `TxAlreadyReconciled` (#28). A permissionless path, even for payer-bound invoices, would let anyone point an invoice bound to themselves at someone else's deposit and cancel it.

Overpayment: when the unallocated balance exceeds the target, only the target is locked and the excess stays unallocated in the contract (there is no sweep). The 0-stroops-stranded invariant (`funded = released + held + refunded` per invoice, `tracked = sum held` per token) covers locked escrow only; `GET /api/stats` reports the excess per token as `unallocatedStroops`.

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

## Contractor review window

```text
Funded --mark_milestone_delivered (splits[0], before expiry)--> Delivered (review until delivered_at + 7 days)
Delivered --dispute_milestone (payer, inside window)--> Disputed
Delivered --claim_milestone_after_review (anyone, after window)--> Released (0-dust split)
Disputed --resolve_dispute(true) (arbiter)--> Released
Disputed --resolve_dispute(false) (arbiter)--> Funded (flags cleared)
Disputed --14 days without resolve_dispute (DISPUTE_TIMEOUT_SECS)--> refund_expired unblocked after expiry (claim stays blocked)
any unreleased --release_milestone (payer)--> Released
```

- State lives in persistent keys `MilestoneDeliveredAt(invoice_id, index) -> u64`, `MilestoneDisputed(invoice_id, index) -> bool` and `MilestoneDisputedAt(invoice_id, index) -> u64`; the `Invoice` struct is unchanged. `get_milestone_review(invoice_id)` returns one `MilestoneReview { milestone_index, released, delivered_at, review_ends_at, disputed, disputed_at, dispute_timeout_at }` per milestone (`dispute_timeout_at = disputed_at + 14 days`, both 0 unless disputed).
- `refund_expired` and `cancel_invoice` fail with `MilestonePendingReview` (#29) while any unreleased milestone is delivered and in review, and with `MilestoneDisputed` (#30) while one is disputed and its 14-day arbiter timeout has not passed. After the timeout the dispute no longer blocks them, so an absent arbiter can never trap escrow. Other errors: `MilestoneNotDelivered` (#31), `ReviewWindowClosed` (#32).
- `claim_milestone_after_review` and `resolve_dispute(.., true)` share `release_inner` with `release_milestone`, so the 0-dust rules above hold for every release path. Any release clears the milestone's review keys.
- API: `GET /api/invoices/:id` includes `milestoneReview`; `POST /api/invoices/:id/milestones/:idx/deliver/prepare` and `.../dispute/prepare` return a passkey challenge for the lead contractor or the payer, `POST /api/invoices/:id/milestones/submit` submits it, and `POST /api/invoices/:id/milestones/:idx/claim` relays the permissionless claim.

## Invariants

1. `sum(milestone bps) == 10_000` and `sum(split bps) == 10_000`, 1 to 5 entries each, every entry `> 0`, no duplicate recipients.
2. For every invoice: `released_amount + refunded_amount <= funded_amount`, and after completion `released_amount == funded_amount`.
3. `tracked[token] == sum(funded - released - refunded)` over open invoices of that token.
4. A milestone is released at most once; a `Completed` or `Refunded` invoice never moves funds again.
5. Refunds only ever pay `invoice.payer`, and never take funds of an unreleased milestone that is delivered and in review, or disputed less than 14 days ago.
6. A direct-transfer `tx_ref` funds at most one invoice.
7. No arithmetic wraps: every operation is checked and returns `MathOverflow`; release builds also set `overflow-checks = true`.
8. No escrow is locked forever: without the API or the arbiter, every unreleased milestone can leave escrow through the permissionless `claim_milestone_after_review` (delivered, undisputed, after the 7-day window) or `refund_expired` (after expiry, and for a disputed milestone once its 14-day arbiter timeout has passed).

## Seller identity and cancel codes

`create_invoice` authenticates `creator` and `cancel_invoice` authenticates `invoice.creator`. A studio with a passkey account issues invoices as their creator: `POST /api/invoices/prepare-create` (`creatorAccount`) simulates the call and returns the auth payload, the browser signs it with WebAuthn, and `POST /api/invoices/submit-create` submits it fee-bumped; `prepare-cancel` / `submit-cancel` cancel the same way. Pending prepares are bound to their action and invoice.

For quick-demo invoices made through `POST /api/invoices/create` the creator is the API's relayer channel. `POST /api/invoices/create` therefore returns a per-invoice `cancelCode = HMAC-SHA256(channel seed, "waybill-invoice-cancel-v1|" || invoice id)` (32 hex characters, `apps/api/src/guardian.ts`), and `POST /api/invoices/:id/cancel` (and `/refund` with `execute: true`) relays `cancel_invoice` only with that code, otherwise 403 `InvalidCancelCode`. No state is stored server side; the web app keeps codes in `localStorage` under `waybill.cancelCodes` and shows the cancel button only for invoices it has a code for.

## Storage and TTL

New persistent entries start at the network minimum TTL. Contracts extend an entry only when it has less than 1 day left, and only to 8 days, and use `extend_ttl_for_contract_instance` so the large Wasm code entry is never extended by user transactions. On Testnet today a long code extension costs thousands of XLM; operators extend code TTL off-chain with `stellar contract extend` when needed.

## Data flow of a passkey release

1. Browser `POST /release/prepare {milestoneIndex}`.
2. API builds the call with the relayer as source, simulates in recording mode, finds the auth entry for the passkey account, computes its payload with `authorizeEntry`, and returns `challengeHex32`.
3. Browser signs the challenge with `navigator.credentials.get` (or the WebCrypto key), converts DER to low-S `r || s`, and `POST /release/submit` with the assertion.
4. API re-runs `authorizeEntry` with a callback that checks the payload is unchanged and returns `{ signatureScVal }`, simulates again in enforcing mode (this runs `__check_auth`), assembles, signs as relayer, wraps in a `FeeBumpTransaction` signed by the sponsor, submits and polls.

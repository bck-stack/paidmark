# Difficulties

Engineering problems we hit while building Waybill against live Stellar Testnet (Protocol 30, soroban-sdk 30.1.0, `@stellar/stellar-sdk` 17.5.0), and how each was resolved. Every number below comes from a real transaction or test in this repository; see `deployments/testnet.json`, `AUDIT_REPORT.md` and the tests named inline.

## 1. The Wasm TTL trap: a 12,569 XLM deploy fee

**What happened.** The first escrow deployment simulated a fee of 12,569 XLM and failed. Our TTL helper bumped the contract instance with an API that also extends the contract's Wasm code entry, and the escrow Wasm is about 28 KB. Testnet rent was very expensive at the time (code TTL extension cost roughly 1 XLM per byte for 700,000 ledgers, and uploads about 0.17 XLM per byte), so every user transaction that touched the instance would have tried to buy months of rent for the code.

**Fix in the contracts.** `waybill_types::ttl` extends only when an entry has less than 1 day left, only to 8 days, and uses `extend_ttl_for_contract_instance`, which leaves the code entry alone (`AUDIT_REPORT.md` finding 5). Normal use never pays for long extensions.

**Fix for the demo horizon.** Code TTL is extended off-chain by `scripts/extend-ttl.mjs` (`pnpm extend:ttl`). Getting it to run took three more fixes:

- A classic transaction fee is a `uint32` of stroops, so the most it can carry is 429.4967295 XLM. One code entry alone cost 9,266 to 26,521 XLM. Oversize groups are now halved, and each code entry goes through `stellar contract extend`, whose fee bump carries an `int64` fee.
- In stellar-sdk 17.5, `xdr.ContractDataDurability.persistent` is a property, not a function.
- `TransactionBuilder.build()` advances the in-memory account sequence, so building once for simulation and again for submission produced `tx_bad_seq`. The script reloads the account after simulating.

Result: code of all 4 contracts (fx-guard 12,226 XLM, passkey-account 12,163 XLM, factory 9,266 XLM, escrow 26,521 XLM), plus instances, factory salts, invoices #1001 to #1005 and the tracked balance (8 classic transactions, 2,028 XLM), all live until ledger 7,085,297 or later, about 1 February 2027. Total rent was 62,204 Testnet XLM, funded by merging 6 Friendbot accounts. Each entry's `liveUntilLedger` and tx hash is under `ttl` in `deployments/testnet.json`.

A related deploy failure: the escrow upload simulated 5,399 XLM and failed with `TxInsufficientBalance` because the deploy script topped up only once at start. `deploy-testnet.mjs` now tops up before every upload based on Wasm size.

## 2. WebAuthn signatures: DER, low-S, and RP ID pinning

**Low-S.** The Soroban host's `secp256r1_verify` accepts only a 64-byte `r || s` signature with `s <= n / 2`. Browser authenticators return ASN.1 DER, and WebCrypto returns raw `r || s` that is high-S about half the time. A high-S signature is mathematically valid but traps the host call, so it fails with an opaque error. Every signature goes through `derToCompactLowS` or `normalizeLowS` in `packages/sdk/src/webauthn.ts`, which replace `s` with `n - s` when needed (an equivalent ECDSA signature). The Rust verifier tests a high-S input (`should_panic`), and `precheck_webauthn_assertion` returns explicit error codes for every malformed case before the host call (finding 10).

**RP ID pinning.** The initial verifier did not check the RP ID hash, so an assertion a phishing origin obtained from the user's authenticator would have verified. We added `WaybillError::RpIdMismatch` (#26) and an optional `rp_id_hash` stored per passkey account and checked against `authenticator_data[0..32]` in `__check_auth` (finding 13). Live proof 11 (tx `73557639...`) shows the demo payer, pinned to `waybill.local`, verifying its own assertion and rejecting the same key signing for `waybill-login.evil`.

Tradeoffs we accepted:

- A pinned account works on exactly one RP ID. A passkey created on `localhost` cannot sign on `127.0.0.1` or a production domain, so pinning stays optional (`None`) for CLI and multi-origin demo use. Accounts created by the web app always pin `location.hostname`.
- We check the RP ID hash, not the `origin` field of `clientDataJSON`. The hash is what the authenticator binds, and parsing JSON on-chain costs CPU for no extra guarantee.
- Biometric passkeys need `localhost` or https, so the web app also offers an Instant Browser P-256 passkey: a non-extractable WebCrypto key kept in IndexedDB, producing the same WebAuthn-shaped assertions.

## 3. CAP-84 muxed addresses: the storage-key ban and the refund hijack

**Storage keys.** The host rejects a `MuxedAddress` inside a contract storage key. `deposit_for_invoice` therefore checks `to_muxed.address() == current_contract_address()` (else `WrongContractAddress`), extracts the `u64` with `to_muxed.id()` (else `MissingInvoiceId`), and every key is a plain id: `DataKey::Invoice(u64)`, `DataKey::Receipts(u64)`.

**Refund hijack.** Wallets that cannot call a contract send a plain SAC transfer to the `W...` address, which `reconcile_direct_muxed_deposit` later locks into the invoice. Our first version let any address reconcile an unbound invoice, and the reconciler became the payer, so a stranger could claim someone else's deposit and receive its refund (finding 1). Now an unbound invoice requires `payer.require_auth()`; a bound invoice stays permissionless because its refund can only reach the bound payer. A per-token `tracked` balance means only `balance - tracked` is claimable, so funds locked by one invoice cannot be counted again by another (finding 2).

The API keeps that property. `POST /api/invoices/:id/reconcile` never binds a payer it cannot sign for: the `simulate-external` mode binds only the server's own Testnet external wallet, and the checkout's **Reconcile Already-Sent Deposit** button is enabled only when a payer is already bound. Live smoke check: invoice #1014 was paid by a memo-less transfer (`5843036298...`), reconciled (`c189749ef2...`) and released with 0 stroops stranded.

Remaining limit (documented in `SECURITY.md`): the contract cannot see the muxed id of a past transfer, so ordering decides which bound invoice locks unallocated funds first, and a transfer that is never reconciled before expiry is not part of any invoice's refund.

## 4. Zero-dust milestone and split math

Each release splits a milestone across up to 5 recipients by basis points, and each invoice has up to 5 milestones. Flooring every share leaves stroops behind. The escrow gives the last recipient `payout - distributed` and the last unreleased milestone `funded - released`, whatever order milestones are released in (finding 7, tests `full_release_splits_exactly_with_zero_dust` and `out_of_order_release_still_has_zero_dust`). Live proof 7: #1001 funded 2,403,854,309 stroops and paid out exactly 2,403,854,309.

FX rounding had the same issue. Converting to USD and then to the pay asset rounded twice and could under-pay by a stroop, so the guard now uses a single `ceil(amount * invoice_price / pay_price)` (finding 6).

The Tax & Split Summary in tab 3 checks the result from on-chain receipts alone: per asset, `settled = routed + held + refunded`, and any difference is reported as stranded stroops. `packages/sdk/test/tax.test.ts` covers out-of-order releases and a tampered receipt.

## 5. stellar-sdk 17.5.0 auth and fee-bump sequencing

**Two-pass simulation.** A passkey smart account authorizes through `__check_auth`, which recording-mode simulation does not execute. Pass 1 (recording) discovers the footprint and the auth entries. Each entry is signed with `authorizeEntry`; for passkey entries the callback returns `{ signatureScVal }` built from a WebAuthn assertion whose challenge is the entry's 32-byte payload. Pass 2 re-simulates in enforcing mode with the signed entries attached, so `__check_auth` (about 3.25 million CPU instructions in proofs 5 to 7) is metered and the resource fee covers it. A pass 1 footprint alone would leave that verification cost out.

stellar-sdk 17.5.0 also moved to an immutable, property-based XDR API (`entry.credentials.type`, `sim.transactionData.build().toXdrObject()`, `toXdr("base64")`), which broke several call sites written against older examples.

**Sequence races.** Every write is a relayer-sourced transaction wrapped in a `FeeBumpTransaction` paid by the sponsor. Concurrent requests, and the gap between `fund/prepare` and `fund/submit` while a user taps their authenticator, raced the relayer's sequence number. The API serializes submissions with a mutex, and `completeInvoke` fetches a fresh sequence before building, which is safe because the signed auth entry binds a nonce and expiry ledger, not the transaction sequence (finding 8).

**Oracle ticks.** In the external wallet flow, Reflector can update between the plain transfer and the reconcile, which then fails with `AmountTooLow`. The API re-quotes and sends the difference once before reconciling.

# Paidmark architecture

## Components

```text
 Browser (React 19)                      apps/api (Express)                      Stellar Testnet (Protocol 30)
 ------------------                      ------------------                      -----------------------------
 WebAuthn ES256 passkey  --challenge-->  prepare: simulate (recording),          paidmark-account-factory
 or WebCrypto P-256 key  <--payload---   capture auth payload                      deploys paidmark-passkey-account
 signs payload           --assertion-->  submit: attach signature,               paidmark-passkey-account
                                         simulate (enforcing), sign inner          __check_auth: WebAuthn + secp256r1_verify
                                         as relayer, wrap in FeeBumpTransaction  paidmark-escrow
                                         paid by sponsor, send, poll               invoices, W... deposits, milestones, splits,
                                                                                   locked files, disputes, date terms, refund   
                                                                                 paidmark-deposit-box
                                                                                   one address per invoice and payer
 GET /api/state, /quote  ------------->  read-only simulations                   paidmark-fx-guard
                                                                                   Reflector SEP-40 (EUR/USD fiat feed; XLM, USDC)
                                                                                   Chainlink proxy (EUR cross-check)
                                                                                   RedStone adapter (XLM, USDC cross-check)
 snarkjs in a worker     --proof------>  relay prove, so the account is not      paidmark-income
 makes an income proof                   the sender                                reads the escrow, Poseidon tree, BN254 pairing
```

- `contracts/paidmark-types`: shared `PaidmarkError` (codes 1 to 48, `paidmark-income` uses 61 to 70; mirrored in `packages/sdk/src/errors.ts`), `WebAuthnSigData`, the WebAuthn verifier, the SEP-40 client, checked FX math, split and milestone validation, TTL helpers, and test support (software P-256 passkey, mock Reflector).
- `contracts/paidmark-batch`: written and tested for the next deployment, not on the ledger. One signature creates up to 25 invoices, all of them or none. Measured for 25 rows: 23.9M CPU instructions, 7.37 MB of memory, 27 write entries. Until then the page signs the rows one after another.
- `contracts/paidmark-pq-admin`: written and tested for the next deployment, not on the ledger. An admin account for escrow and FX guard that takes an ML-DSA-65 signature and makes every admin call and key change wait at least 48 hours (`propose`, `cancel`, `__check_auth`).
- `packages/sdk`: browser-safe WebAuthn helpers (DER to low-S, COSE and SPKI key extraction, software passkey), a dependency-free CAP-84 codec, FX helpers and receipt export, plus a Node Stellar client with the 2-pass custom-account flow and fee-bump sponsorship.
- `apps/api`: Zod-validated HTTP API, gasless sponsor relayer, prepare/submit store for externally signed passkey actions, 5-check self-test, static host for `apps/web/dist`.
- `apps/web`: the 4-tab app. It talks only to the API and bundles the browser entry of the SDK (no Stellar SDK in the browser). Vitest component and logic tests run in jsdom with a stubbed `fetch` (`src/**/*.test.ts(x)`).

## Telegram bot and Mini App

```text
 Telegram client                      apps/api (src/telegram.ts)               apps/web (Mini App)
 ---------------                      --------------------------               -------------------
 /quote, /invoice, ...  --update-->   parse, run fixed handler
 callback button        --update-->   answerCallbackQuery, same handler
                        <--card----   sendMessage: HTML + inline_keyboard
 web_app button  ---------------------- opens <origin>/?invoice=<id>&tg=1 -->  telegramWebApp.ts: ready, expand,
                                                                               header/background colour, data-tg="1"
                                                                               checkout; the key is kept in the app
```

- The bot reads (`quote`, `getInvoice`, `stats`, `state`) and signs nothing. `/watch <id>` and `/stop` keep the chats that follow an invoice, which hear about it from the same ledger events as the webhooks. Callback data (`cb:quote:<amt>:<cur>:<pay>`, `cb:invoice:<id>`, `cb:stats`, `cb:proofs`, `cb:help`) is matched against fixed patterns and mapped to the same commands; nothing else runs.
- Cards are built from escaped strings (`escapeHtml`) and returned as `ButtonSpec` rows (Mini App path or callback). `inlineKeyboard` binds them to the public origin (`PAIDMARK_PUBLIC_ORIGIN`, else the request origin) and drops `web_app` buttons when that origin is not `https://`, as Telegram requires.
- The Mini App bridge is local code: it posts `web_app_ready`, `web_app_expand`, `web_app_set_header_color` and `web_app_set_background_color` through `TelegramWebviewProxy.postEvent` (mobile and desktop) or `window.parent.postMessage` to `https://web.telegram.org`. `?tab=passkey|invoice|escrow|audit` selects the first tab.
- Framing: SPA responses send `frame-ancestors 'self' https://web.telegram.org https://*.telegram.org` without `X-Frame-Options`; `/api/*` and `/recovery` keep `X-Frame-Options: DENY` and `frame-ancestors 'none'`.

## CAP-51 and CAP-71: the passkey account

`__check_auth(signature_payload, signature: Option<WebAuthnSigData>, auth_contexts)`:

1. If the auth entry carries CAP-71 delegated signers (`env.custom_account().get_delegated_signers()` is non-empty), the only accepted delegate is the registered guardian, and only when every context is a call to this account's own `propose_recovery`. The account then calls `delegate_auth(guardian)`; every other call of the guardian fails with `Error(Auth, InvalidAction)`. The proposed key takes over with `finish_recovery` (anyone) after `recovery_delay_secs`; until then the key in use can call `cancel_recovery` or `set_guardian`. `rotate_passkey` changes the key at once and needs the key in use. Off-chain, `PaidmarkStellar` builds such an entry with a `{ kind: "delegates", delegates }` signer (`buildWithDelegatesEntry`, void account signature, each delegate signing the shared payload); the API uses it for `POST /api/passkey/recover` with its guardian key.
2. Otherwise the signature must be present and is verified by `verify_webauthn_assertion`:
   - public key starts with `0x04` (uncompressed SEC1, 65 bytes),
   - `authenticatorData` is at least 37 bytes and the User Present bit (`flags & 0x01`) is set, and the User Verified bit (`0x04`) too when the account asks for it,
   - if the account pins `rp_id_hash`, `authenticatorData[0..32]` equals it byte for byte (otherwise `RpIdMismatch`, #26),
   - `clientDataJSON` (at most 1,024 bytes) contains `"type":"webauthn.get"` and `"challenge":"<base64url(signature_payload)>"` (43 characters, no padding),
   - `digest = SHA-256(authenticatorData || SHA-256(clientDataJSON))`,
   - `env.crypto().secp256r1_verify(public_key, digest, signature)`, which traps on an invalid or high-S signature.
3. `auth_count` is incremented and the authenticator's signature counter compared with the last one (`SignCountWentBack` event), which is why the enforcing simulation pass is required (it adds the instance entry to the read-write footprint).

Clients must normalize ECDSA signatures to low-S (`s <= n / 2`, `n = FFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551`). `derToCompactLowS` and `normalizeLowS` in `@paidmark/sdk` do this for both browser DER signatures and WebCrypto raw signatures.

The factory derives `salt = sha256(u32_be(len(credential_id)) || credential_id || public_key || (0x00 | 0x01 || rp_id_hash) || (0x00 | 0x01 || u32_be(len) || XDR(guardian)) || u32_be(recovery_delay_secs) || (0x00 | 0x01))`, deploys with `deployer().with_current_contract(salt).deploy_contract(ContractExecutable::Wasm(hash), (credential_id, public_key, rules))` (the SDK 30 replacement for the deprecated `deploy_v2`), stores `AccountBySalt(salt) -> address` and emits `PasskeyAccountDeployed`. `AccountRules` holds the guardian, the recovery delay, the RP ID pin and whether user verification is required. Because the key and the rules are all part of the salt, an address commits to everything that controls it, and `predict_address` / `get_account` take the same arguments. Someone who deploys a victim's public key with other rules lands at a different address. `verify_assertion` (with an optional `rp_id_hash`) lets a client prove a brand-new key verifies on-chain in a zero-fee simulation before any account exists.

## Fee-bump sponsorship

```text
FeeBumpTransaction (fee source: sponsor G...)
  inner Transaction (source: a sending account G... or the relayer channel, only for the sequence number)
    InvokeHostFunction escrow.release_milestone(1001, 0)
      auth: SorobanAuthorizationEntry for passkey account C...
            signature = WebAuthnSigData over the entry's payload
```

The passkey account is never a transaction source and never pays fees. All fees are charged to the sponsor. The sequence number is fetched at submit time, because auth signatures bind the nonce and expiration ledger, not the transaction source.

One account can only send one transaction after the other, so two clients who pay at the same moment would wait for each other. `apps/api/src/lanes.ts` spreads payments over four sending accounts. They have no rights in any contract, they only lend their sequence numbers. Steps of the same invoice keep their order. The relayer channel still sends alone what it has to authorize as creator, and what takes the next number of a contract: new invoices and counted incomes.

A submitted transaction that no ledger has after ten seconds is sent again, byte for byte (`confirmSigned` in `packages/sdk/src/rpc-retry.ts`). It has one hash and one sequence number, so it can be applied once at most.

Questions to the network go to Stellar's own public node first. When it has not answered after 0.7 seconds, a second public node from [Stellar's list](https://developers.stellar.org/docs/data/apis/rpc/providers) gets the same question, and the first good answer counts (`packages/sdk/src/rpc-nodes.ts`). An answer from before the newest ledger already seen is not used. With an RPC address of your own, only that one is asked.

## CAP-84: invoice deposit addresses

`W...` strkeys encode `contract_id (32 bytes) || invoice_id (u64, big-endian)` with version byte `22 << 3`. `deriveInvoiceAddress(escrow, id)` uses `encodeMuxedContractAddress(escrow, String(id))`; `encodeMuxedContractLocal` is a dependency-free twin used in the browser and cross-checked in tests.

`deposit_for_invoice(payer, to_muxed, amount, pay_symbol)`:

1. `payer.require_auth()` (covers the nested token transfer).
2. `to_muxed.address() == current_contract_address()` else `WrongContractAddress`.
3. `invoice_id = to_muxed.id()` else `MissingInvoiceId`.
4. Invoice must be `Draft` and unexpired; binds `payer` if unset, else must match.
5. `pay_symbol` is the first token of the invoice or one of `also_accepts` (at most 3 more). Each has its own creation quote.
6. The date terms set what is due (see below). Live quote within `max_slippage_bps` of the creation quote, `amount >= live quote`.
7. `token.transfer(payer, to_muxed, amount)`: the SAC credits the escrow and emits the muxed id in the transfer event. What exceeds the amount due, and an early payment discount, goes back to the payer in the same call; if the payer cannot receive it, it is held for them alone.

Storage rule: the host rejects `MuxedAddress` inside storage keys, so every key uses the plain `u64` (`DataKey::Invoice(u64)`, `DataKey::Receipts(u64)`).

## Deposit boxes: paying with a plain transfer

```text
payer account --> deposit_box(invoice, payer) = C... address   (derived in the browser, contract not deployed yet)
any wallet    --> token.transfer(from, C..., amount)           (no memo, no signature on Paidmark)
anyone        --> escrow.fund_from_box(invoice, payer, symbol) deploys the box, owner-only pay() into the escrow, invoice Funded,
                                                               anything above the amount due back to the payer
anyone        --> escrow.refund_box(invoice, payer, token)     once the invoice cannot take the money: back to the payer
```

A token balance can sit on a contract address before the contract exists, so the address works as soon as it is computed; the first `fund_from_box` or `refund_box` deploys the 1.3 KB box. The address is `sha256(HashIdPreimage::ContractId(network, escrow, salt))` with `salt = sha256(invoice_id as 8 big-endian bytes || XDR(ScVal payer))`; `deriveDepositBoxAddress` in `@paidmark/sdk` computes it without the Stellar SDK and is checked against the SDK's XDR types and the deployed contract. Because the address names both the invoice and the payer, funding needs no signature and no arbiter. The same address takes every token the invoice accepts. An overpayment or an early payment discount goes back in the transaction that funds the invoice; if the payer cannot receive it at that moment, it stays in the box for `refund_box`. The API watches the addresses it showed in the last hour, so a payer can close the page after sending.

## Plain transfers to the shared `W...` address

`reconcile_direct_muxed_deposit(invoice_id, payer, pay_symbol, tx_ref)` handles a plain SAC transfer that went to the escrow's own `W...` address. It locks `min(unallocated, max(live quote, creation quote))`, and accepts a deposit that an FX tick left slightly short, down to `max_slippage_bps` below both quotes, where `unallocated = token.balance(escrow) - tracked[token]`. `tracked[token]` is the sum of all funded, unreleased escrow for that token, so funds already locked by other invoices can never be claimed twice. Authorization: `arbiter.require_auth()` for every invoice. The escrow is constructed as `__constructor(admin, fx_guard, arbiter, deposit_box_wasm)`; the arbiter (a dedicated API key on Testnet, replaceable by the admin through `set_arbiter`) verifies the CAP-67 SAC `transfer` event off chain (`from == payer`, `to == escrow`, `to_muxed_id == invoice_id`, `amount >= live quote`) and passes that transaction's 32-byte hash as `tx_ref`. `ReconciledTx(tx_ref) -> invoice_id` is stored and a reused `tx_ref` fails with `TxAlreadyReconciled` (#28). A permissionless path, even for payer-bound invoices, would let anyone point an invoice bound to themselves at someone else's deposit and cancel it.

Unallocated money: an overpayment, a repeated or late transfer, or a deposit too small to fund the invoice stays outside every invoice (`balance - tracked`, reported per token as `unallocatedStroops` by `GET /api/stats`). `refund_unallocated_deposit(token, recipient, amount, tx_ref)` returns it: arbiter-only, `amount <= balance - tracked` (else `InsufficientUnallocated` #34), and `tx_ref` shares the `ReconciledTx` registry, so one transfer either funds an invoice or is refunded, never both. The API sends it only to the account that made the transfer. The 0-stroops-stranded invariant (`funded = released + held + refunded` per invoice, `tracked = sum held` per token) covers locked escrow.

Requote: `requote_invoice(invoice_id)` needs the creator's auth and a `Draft` before expiry. It replaces the recorded quote with the live one, so the slippage guard is measured from the new rate; id, `W...` address, milestones and splits do not change.

## FX guard: Reflector, Chainlink and RedStone

Fiat symbols (`EUR`, `GBP`, ...) are priced by the Reflector fiat feed, so an EUR invoice follows the real EUR/USD rate and not the market price of a euro stablecoin. `XLM` and `USDC` come from the Reflector crypto feed. Each price has a second source: the Chainlink EURC/USD feed for `EUR`, RedStone for `XLM` and `USDC`. When both prices are fresh and more than `max_deviation_bps` (200) apart, the quote fails with `OracleDivergence` (#33). A missing or stale second price skips the comparison, so an outage of a second source does not stop small payments; without it the guard refuses invoices above 1,000 USD with `SecondPriceMissing` (#37).

`EURC` is accepted for EUR invoices only and has no price at all: the quote is the face value, one to one, and neither the slippage guard nor an oracle outage touches it. Only when two fresh prices both show that EURC has left the euro does the guard refuse it. This assumes that the client and the studio both take one EURC for one euro, which is what they agree to when the invoice names EURC.

Reflector returns `PriceData { price, timestamp }` with `decimals() = 14`. `normalize_price_e7` converts to 7-decimal USD with checked `i128` math. Guards:

- staleness: `now > ts && now - ts > max_staleness_secs` (900 s for the crypto feed, 3,600 s for the fiat feed, 43,200 s for RedStone, 90,000 s for Chainlink) gives `StaleOraclePrice`;
- future skew: `ts > now && ts - now > MAX_FUTURE_SKEW_SECS` (60 s) gives `FuturePriceTimestamp` (#27); `health()` reports either case as `stale`;
- depeg: for USDC and USDT, `|usd_e7 - 10_000_000| > 10_000_000 * tolerance_bps / 10_000` (200 bps) gives `StablecoinDepegged`;
- quote: `pay_amount = ceil(invoice_amount_e7 * invoice_price_e7 / pay_price_e7)`, a single rounding step, up, so the payee never receives less than the invoice value.

The escrow calls the guard with `try_quote_settlement` and propagates the guard's own error code.

## USDC rails outside the escrow

- **Anchor.** `apps/api/src/anchor.ts` reads the SDF Test Anchor's `stellar.toml`, requests a SEP-45 challenge for the `C...` account, returns its auth payload as a WebAuthn challenge and exchanges the signed entry for the anchor's token; the anchor verifies it by running the account's `__check_auth`. The token opens SEP-24 interactive deposit and withdrawal sessions.
- **Paying from a bank.** `apps/api/src/autopay.ts` keeps an authorization that the client signed before the money was there: one SAC transfer of the amount due from the passkey account to the deposit box of this invoice and payer, valid for about a day. While the order is open, the API reads the account's balance. When it covers the amount, the API submits the transfer and calls `fund_from_box`. An order that is already in the box, paid another way, too old or refused by a contract is closed with its reason. The API could at worst not send it; it cannot change amount, target or invoice, because the box can pay nothing but that invoice or that payer.
- **CCTP V2.** `packages/sdk/src/cctp.ts` builds the burn parameters for domain 27: `mintRecipient` and `destinationCaller` are the `CctpForwarder`, and the hook data names the buyer's `C...` account. `POST /api/cctp/receive` decodes the message, refuses any other route, simulates `mint_and_forward` and relays it fee-bumped. The forwarder does not take `W...` addresses, so the USDC lands in the passkey account and `deposit_for_invoice` pays the invoice. Change, a discount or a refund returns to that same account, so there is a way back: `POST /api/cctp/return/prepare` and `/submit` take two passkey signatures (`approve` for Circle's `TokenMessengerMinter`, then `deposit_for_burn`), and once Circle has attested the burn, the buyer's own wallet calls `receiveMessage` on the other chain.

## Milestones and splits

- `release_milestone(id, index, confirm)` requires the payer's signature. Without a locked file it pays at once. With one it writes an `Award` and pays after the file is open and checked (see "Sealed deliveries").
- Payout is `funded * bps / 10_000` floored, except when this is the last unreleased milestone, which takes `funded - released` exactly (release order does not matter).
- Each split share is `payout * bps / 10_000` floored, except the last recipient, which takes `payout - distributed`.
- Recipients are paid one by one with `try_transfer`. A share that cannot be delivered (no USDC trustline, or frozen by the issuer) is recorded under `HeldShare(recipient, token)`, stays part of `tracked` and is announced by a `ShareHeld` event. `claim_held_share(recipient, token)` pays it later. Anyone may call it, and it can pay nobody else. An XLM share never waits for a closed account, because the transfer opens it again (CAP-73).
- The result is stored as a `MilestoneReceipt` (payouts, USD value, locked rate, ledger, time). When no price is to be had at that moment, the payout goes ahead with the value open, and `value_receipts` (anyone) or the next payout fills it in.
- Everything that belongs to an invoice is kept on the ledger until 60 days after its expiry, as far as the network's limit allows. An entry that was archived anyway is reported as archived by the audit, not left out.

## Date terms

`DateTerms { early_until, early_bps, due_ts, late_bps }` is fixed at creation and visible before the payment. A payment until `early_until` sends `early_bps` of the amount back to the payer in the same transaction. A payment after `due_ts` costs `late_bps` more, once. Both rates are capped at 25% (`MAX_DATE_BPS`), and a due date is not the expiry: an unpaid invoice stays payable until `expiry_ts`. `Invoice.discount_amount` and `late_fee_e7` record what happened.

`Invoice.document` holds the SHA-256 of an invoice the seller already issued. The file is read in the seller's browser and never uploaded.

## Sealed deliveries

```text
studio's browser                        ledger                                   client's browser
----------------                        ------                                   ----------------
parts to try + file, cut into           mark_milestone_delivered(
pieces of 4 KB, each sealed with          file_hash = SHA-256(slip),             takes the sealed file,
SHA-256(key || n)                         lock = { SHA-256(key),                 opens 5 parts of its choice,
slip, Merkle root of the pieces                    root of the pieces })         compares them with the root
upload to the API (checked)
                                        release_milestone(.., confirm)   <--     approves with a passkey;
                                          Award: the money is set aside            confirm = SHA-256(secret)
key (API, or the studio's browser) -->  open_delivery(.., file_key)      -->     opens and compares every piece
                                        settle_delivery(.., secret)      <--     all right: gives the secret
                                          pays the splits
                                        prove_bad_piece(.., piece, path) <--     one is wrong: shows it,
                                          opens it itself, returns the money       the money comes back
```

- The slip (`packages/sdk/src/parcel.ts`) is a JSON object in one fixed order. It names escrow, invoice, milestone, file name, type and size, who keeps the key, the labels and sizes of the parts to try, and the SHA-256 of the finished file, the key, the preview and the secret of the client's link. Its hash goes on the ledger together with the key hash and the root of the pieces, so the studio is bound to one file, one key and one set of parts before the client looks.
- A leaf is `SHA-256(0x00 || n || SHA-256(sealed piece) || SHA-256(open piece))`, a node `SHA-256(0x01 || left || right)`, `n` as u32 big endian. At most 14 levels. Block `m` of a piece is hidden with `SHA-256(piece key || m)`: only the host's SHA-256, so the contract opens a piece at the price of 129 hashes.
- `release_milestone`, `offer_split`, `open_offers`, `settle_lapsed_dispute` and `resolve_dispute` all go through one function, `decide`. If the contractor gets anything and the file is locked, it writes an `Award` (share, time, `confirm`) instead of paying. An award cannot be undone by a refund, a dispute or an offer.
- `open_delivery` accepts only the key with the recorded hash. It also ends a review window that passed without a dispute. `settle_delivery` pays with the secret, with the payer's signature, or for anyone after `CHECK_WINDOW_SECS` (1 hour). `reclaim_unopened` returns the milestone after `KEY_WINDOW_SECS` (3 days) without a key.
- The upload comes after the ledger entry. The API compares the slip, the key and the list of pieces with the ledger. The sealed file is under a second lock whose key only the client's link has, so its pieces are checked on the client's device; a photo, a large archive or an Office document comes without it, and the API opens every piece once and compares the samples. It keeps the sealed file and the key, and sends `open_delivery` as soon as the contract holds an award. With `keyAt: "studio"` it never sees the key; the studio's page answers for the parts the client picks and hands the key over after the approval.
- `packages/sdk/src/samples.ts` and `apps/web/src/mediaSamples.ts` cut the parts to try. The client may open 5 before paying; the keys of their pieces are derived one by one and say nothing about the rest. A piece that differs shows before any money moves.
- `apps/api/src/settlement.ts` follows every award until it ends, also after a restart. Each step is a call that anyone may send, so the server is only the first to send it.
- Every delivery has a key of its own, because the key is public once it was used.

## Income proofs

```text
head(0) = 0          head(n) = Poseidon(head(n-1), usd, paid_at + payer * 2^34)   one chain per earner, written by the contract
leaf   = Poseidon(owner, head)                                        owner = Poseidon(secret)
root   = Merkle root over 2^16 leaves                                 in contract storage, old roots stay valid for about a day

public:   root, min_usd, since, min_payers, SHA-256(purpose) mod r, nullifier
private:  secret, the path in the tree, the start of the chain and its last 32 payments
shown:    the leaf is in the tree, the payments end in its head, those since `since` add up to min_usd or more
          and come from min_payers different payers or more; nullifier = hash of the secret and the statement
```

- **One chain per earner instead of one leaf per invoice.** The contract appends every receipt once (`Counted(invoice, account)`), so the circuit needs no check for doubles, and 32 payments fit into 16,384 constraints. The contract gives every payer of an earner a number and hashes it into the chain, so the circuit can count different payers without showing them. Older payments stay behind the start of the chain.
- **The contract reads the amounts itself.** `add` calls `get_invoice` and `get_receipts` of the escrow that was fixed at deployment. It takes no amount from the caller. It needs the signature of the account and refuses an invoice that this account paid.
- **An account has one owner for good, and an owner one account.** Otherwise the same payments could be shown under two secrets, or a stranger could add payments to somebody else's chain.
- **The same statement is kept once.** `prove` returns the old number when it knows the nullifier.
- **The purpose is part of the proof.** `prove` takes the SHA-256 of the words, and the circuit binds it. The words themselves travel behind the `#` of the link.
- **No admin and no money.** The contract cannot be changed, and nothing is paid into it. A new circuit needs a new contract.
- **Byte order.** snarkjs writes the real part of a G2 coordinate first, the ledger reads the imaginary part first; `encodeProof` in `packages/sdk/src/income.ts` swaps them.

## Contractor review window and disputes

```text
Funded --mark_milestone_delivered (splits[0], before expiry, one milestone at a time)--> Delivered (review until delivered_at + 7 days)
Delivered --dispute_milestone (payer, inside window)--> Disputed
Delivered --claim_milestone_after_review (anyone, after window, not for a locked file)--> Released
Delivered --open_delivery (whoever has the key, after window)--> Opened
Awarded   --open_delivery (whoever has the key)--> Opened     --reclaim_unopened (anyone, after 3 days)--> Refunded milestone
Opened    --settle_delivery (secret, payer, or anyone after 1 hour)--> Released     --prove_bad_piece (anyone)--> Refunded
any open  --release_milestone (payer)--> Released
any open  --offer_split (payer and splits[0] name the same number)--> Split
any open  --seal_offer by both, open_offers, the two overlap--> Split halfway
Disputed  --resolve_dispute(true) (the arbiter the invoice names)--> Released
Disputed  --resolve_dispute(false) (the arbiter the invoice names)--> Refunded, all money still held returns in the same transaction
Disputed  --settle_lapsed_dispute (anyone, after decision_secs)--> Split by undecided_bps
```

- A delivery names the SHA-256 of its slip (`MissingDeliveryHash` #35 for an empty one). The hash stays readable after the payout.
- While one milestone is under review, the next cannot be delivered. The client therefore never faces several review windows at once.
- `DisputeTerms { arbiter, decision_secs, undecided_bps }` is fixed at creation. The arbiter is optional and is never this service unless the invoice names it. `decision_secs` lies between 1 hour and 30 days. When nobody settled the dispute by then, `undecided_bps` of the milestone goes to the contractor and the rest to the payer; anyone may send that transaction. The web app starts with no arbiter, 14 days and 50%.
- `offer_split(id, index, from, bps)`: each side names the contractor's part. The second signature under the same number pays both sides in one transaction. `None` takes an offer back.
- `seal_offer(id, index, from, hash)` fixes a number without showing it: `hash = SHA-256(id as u64 | index as u32 | 1 for the payer, 0 for the contractor | bps as u32 | 32-byte salt)`, big endian. `open_offers(id, index, payer_bps, payer_salt, contractor_bps, contractor_salt)` needs no signature and opens both in one transaction. If the payer gives at least what the contractor takes, the middle is decided at once. If not, both numbers become ordinary offers. A wrong number or salt fails with `SealedOfferMismatch` (#42).
- `get_milestone_review(invoice_id)` returns one `MilestoneReview` per milestone: delivery and review times, dispute times, `file_hash`, `key_hash`, `pieces_root`, `file_key`, the award with its deadlines, both offers and both seals.
- `refund_expired` and `cancel_invoice` fail with `MilestonePendingReview` (#29) while a delivered milestone is unreleased and with `MilestoneDisputed` (#30) while a dispute is open. After the deadline of the dispute they settle it by the invoice's split first and return the rest. Other errors: `MilestoneNotDelivered` (#31), `ReviewWindowClosed` (#32), `NoArbiter` (#39).
- Every way out of a milestone uses the same payout code, so the 0-dust rules above hold for all of them, and any of them clears the review keys except the hashes and the file key.
- API: `GET /api/invoices/:id` includes `milestoneReview`; `POST /api/invoices/:id/milestones/:idx/deliver/prepare` and `.../dispute/prepare` return a passkey challenge for the lead contractor or the payer, `POST /api/invoices/:id/milestones/submit` submits it, and `POST /api/invoices/:id/milestones/:idx/claim` relays the permissionless claim.

## Invariants

1. `sum(milestone bps) == 10_000` and `sum(split bps) == 10_000`, 1 to 5 entries each, every entry `> 0`, no duplicate recipients.
2. For every invoice: `released_amount + refunded_amount <= funded_amount`, and after completion the two are equal to it. A returned discount is not part of `funded_amount`.
3. `tracked[token] == sum(funded - released - refunded)` over open invoices of that token, plus the shares that wait for a recipient (`HeldTotal(token)`).
4. A milestone is released at most once; a `Completed` or `Refunded` invoice never moves funds again.
5. Refunds only ever pay `invoice.payer`, and never take funds of an unreleased milestone that is delivered and in review, or in a dispute whose deadline has not passed.
6. A deposit box pays only its own invoice or its own payer. A direct-transfer `tx_ref` funds at most one invoice or is refunded once, never both; a refund never exceeds `balance - tracked`.
7. No arithmetic wraps: every operation is checked and returns `MathOverflow`; release builds also set `overflow-checks = true`.
8. No escrow is locked forever: without the API or an arbiter, every unreleased milestone can leave escrow through a call anyone may send: `claim_milestone_after_review` (delivered, undisputed, after 7 days), `settle_lapsed_dispute` (disputed, after the invoice's own deadline), `reclaim_unopened` (awarded, no key for 3 days), `settle_delivery` (opened, after an hour) or `refund_expired` (after expiry).
9. The contractor of a locked file is paid only after a key with the recorded hash is on the ledger, and never after a piece was proven wrong. A payer gets back an awarded milestone only through `reclaim_unopened` or `prove_bad_piece`.

## Seller identity and cancel codes

`create_invoice` authenticates `creator` and `cancel_invoice` authenticates `invoice.creator`. A studio with a passkey account issues invoices as their creator: `POST /api/invoices/prepare-create` (`creatorAccount`) simulates the call and returns the auth payload, the browser signs it with WebAuthn, and `POST /api/invoices/submit-create` submits it fee-bumped; `prepare-cancel` / `submit-cancel` cancel and `prepare-requote` / `submit-requote` refresh the quote the same way. Pending prepares are bound to their action and invoice.

For quick-demo invoices made through `POST /api/invoices/create` the creator is the API's relayer channel. `POST /api/invoices/create` therefore returns a per-invoice `cancelCode = HMAC-SHA256(channel seed, "paidmark-invoice-cancel-v1|" || invoice id)` (32 hex characters, `apps/api/src/guardian.ts`), and `POST /api/invoices/:id/cancel` (and `/refund` with `execute: true`) (like `/requote`) relays the creator call only with that code, otherwise 403 `InvalidCancelCode`. No state is stored server side; the web app keeps codes in `localStorage` under `paidmark.cancelCodes` and shows the cancel button only for invoices it has a code for.

**Whose invoice is it?** An account number says little to a client. A seller can name a website, and its payment links then carry `&from=studio.example`. `apps/api/src/seller.ts` reads `https://studio.example/.well-known/stellar.toml` and looks for the invoice's `creator` in `ACCOUNTS` (SEP-1). For a classic account without a named site the `home_domain` on the ledger counts. A site that answers and does not list the account gives `mismatch`, and the checkout then shows a warning in place of the ways to pay. A site that is down gives `unreachable`, which is said but does not block.

## Storage and TTL

New persistent entries start at the network minimum TTL. Contracts extend an entry only when it has less than 1 day left, and only to 8 days, and use `extend_ttl_for_contract_instance` so the large Wasm code entry is never extended by user transactions. On Testnet today a long code extension costs thousands of XLM; operators extend code TTL off-chain with `stellar contract extend` when needed.

## Data flow of a passkey release

A classic `G...` payer takes the same path. `prepare` also returns the `HashIdPreimage` (`authPreimageXdr`), the Varial (Freighter) extension signs its hash through `signAuthEntry`, and `submit` takes that signature as `walletSignatureBase64`. The payer never builds or pays for a transaction.

1. Browser `POST /release/prepare {milestoneIndex}`.
2. API builds the call with the relayer as source, simulates in recording mode, finds the auth entry for the passkey account, computes its payload with `authorizeEntry`, and returns `challengeHex32`.
3. Browser signs the challenge with `navigator.credentials.get` (or the WebCrypto key), converts DER to low-S `r || s`, and `POST /release/submit` with the assertion.
4. API re-runs `authorizeEntry` with a callback that checks the payload is unchanged and returns `{ signatureScVal }`, simulates again in enforcing mode (this runs `__check_auth`), assembles, signs as relayer, wraps in a `FeeBumpTransaction` signed by the sponsor, submits and polls.

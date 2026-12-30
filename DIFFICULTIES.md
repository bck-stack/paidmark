# Difficulties

Engineering problems I hit while building Paidmark against live Stellar Testnet (Protocol 30, soroban-sdk 30.1.0, `@stellar/stellar-sdk` 17.5.0), and how each was resolved. Every number below comes from a real transaction or test in this repository; see `deployments/testnet.json`, `AUDIT_REPORT.md` and the tests named inline.

## 1. The Wasm TTL trap: a 12,569 XLM deploy fee

**What happened.** The first escrow deployment simulated a fee of 12,569 XLM and failed. My TTL helper bumped the contract instance with an API that also extends the contract's Wasm code entry, and the escrow Wasm is about 28 KB. Testnet rent was very expensive at the time (code TTL extension cost roughly 1 XLM per byte for 700,000 ledgers, and uploads about 0.17 XLM per byte), so every user transaction that touched the instance would have tried to buy months of rent for the code.

**Fix in the contracts.** `paidmark_types::ttl` extends only when an entry has less than 1 day left, only to 8 days, and uses `extend_ttl_for_contract_instance`, which leaves the code entry alone (`AUDIT_REPORT.md` finding 5). Normal use never pays for long extensions.

**Fix for the demo horizon.** Code TTL is extended off-chain by `scripts/extend-ttl.mjs` (`pnpm extend:ttl`). Getting it to run took three more fixes:

- A classic transaction fee is a `uint32` of stroops, so the most it can carry is 429.4967295 XLM. One code entry alone cost 9,266 to 26,521 XLM. Oversize groups are now halved, and each code entry goes through `stellar contract extend`, whose fee bump carries an `int64` fee.
- In stellar-sdk 17.5, `xdr.ContractDataDurability.persistent` is a property, not a function.
- `TransactionBuilder.build()` advances the in-memory account sequence, so building once for simulation and again for submission produced `tx_bad_seq`. The script reloads the account after simulating.

Result: code of all 4 contracts (fx-guard 12,226 XLM, passkey-account 12,163 XLM, factory 9,266 XLM, escrow 26,521 XLM), plus instances, factory salts, invoices #1001 to #1005 and the tracked balance (8 classic transactions, 2,028 XLM), all live until ledger 7,085,297 or later, about 1 February 2027. Total rent was 62,204 Testnet XLM, funded by merging 6 Friendbot accounts. That was the first deployment. On 24 December the price had come down again, and the same step for the current contracts cost 44 XLM; their lifetimes and transactions are under `ttl` in `deployments/testnet.json`.

A related deploy failure: the escrow upload simulated 5,399 XLM and failed with `TxInsufficientBalance` because the deploy script topped up only once at start. `deploy-testnet.mjs` now tops up before every upload based on Wasm size.

## 2. WebAuthn signatures: DER, low-S, and RP ID pinning

**Low-S.** The Soroban host's `secp256r1_verify` accepts only a 64-byte `r || s` signature with `s <= n / 2`. Browser authenticators return ASN.1 DER, and WebCrypto returns raw `r || s` that is high-S about half the time. A high-S signature is mathematically valid but traps the host call, so it fails with an opaque error. Every signature goes through `derToCompactLowS` or `normalizeLowS` in `packages/sdk/src/webauthn.ts`, which replace `s` with `n - s` when needed (an equivalent ECDSA signature). The Rust verifier tests a high-S input (`should_panic`), and `precheck_webauthn_assertion` returns explicit error codes for every malformed case before the host call (finding 10).

**RP ID pinning.** The initial verifier did not check the RP ID hash, so an assertion a phishing origin obtained from the user's authenticator would have verified. I added `PaidmarkError::RpIdMismatch` (#26) and an optional `rp_id_hash` stored per passkey account and checked against `authenticator_data[0..32]` in `__check_auth` (finding 13). Live proof 11 (tx `135b6772b0...`) shows the demo payer, pinned to `paidmark.local`, verifying its own assertion and rejecting the same key signing for `paidmark-login.evil`.

Tradeoffs I accepted:

- A pinned account works on exactly one RP ID. A passkey created on `localhost` cannot sign on `127.0.0.1` or a production domain, so pinning stays optional (`None`) for CLI and multi-origin demo use. Accounts created by the web app always pin `location.hostname`.
- I check the RP ID hash, not the `origin` field of `clientDataJSON`. The hash is what the authenticator binds, and parsing JSON on-chain costs CPU for no extra guarantee.
- Biometric passkeys need `localhost` or https, so the web app also offers an Instant Browser P-256 passkey: a non-extractable WebCrypto key kept in IndexedDB, producing the same WebAuthn-shaped assertions.

## 3. CAP-84 muxed addresses: the storage-key ban and the refund hijack

**Storage keys.** The host rejects a `MuxedAddress` inside a contract storage key. `deposit_for_invoice` therefore checks `to_muxed.address() == current_contract_address()` (else `WrongContractAddress`), extracts the `u64` with `to_muxed.id()` (else `MissingInvoiceId`), and every key is a plain id: `DataKey::Invoice(u64)`, `DataKey::Receipts(u64)`.

**Refund hijack.** Wallets that cannot call a contract send a plain SAC transfer to the `W...` address, which `reconcile_direct_muxed_deposit` later locks into the invoice. My first version let any address reconcile an unbound invoice, and the reconciler became the payer, so a stranger could claim someone else's deposit and receive its refund (finding 1). The first fix required `payer.require_auth()` on unbound invoices, and that was not enough: it proves the caller controls `payer`, not that `payer` sent the transfer, because a plain SAC transfer leaves no sender record on the escrow side. Mallory could still front-run the reconcile with her own address and signature (finding 15). An unbound invoice now requires `invoice.creator.require_auth()`: the creator is the party that can look at the incoming transfer and bind its true sender. A bound invoice (`payer == Some(expected)`) stays permissionless because its funds and refund can only ever reach `expected`. A per-token `tracked` balance means only `balance - tracked` is claimable, so funds locked by one invoice cannot be counted again by another (finding 2). That rule was still not enough (finding 18): a bound invoice stayed permissionless, and because the escrow only sees its pooled balance, Mallory could create an invoice bound to herself, reconcile a victim's direct transfer into it and then cancel it to receive the 'refund'. Reconcile is now arbiter-only for every invoice and takes a `tx_ref`: the arbiter (an API key on Testnet) verifies the CAP-67 `transfer` event (`from`, `to`, `to_muxed_id`, `amount`) and passes its 32-byte tx hash, which the contract records under `ReconciledTx(tx_ref)` and refuses to reuse (`TxAlreadyReconciled` #28). Trusting an off-chain verifier is the price of supporting wallets that cannot call a contract; `deposit_for_invoice` needs no trust.

The API is the arbiter. It reads RPC `getEvents` for SAC `transfer` events from the claimed payer to the escrow whose data map carries this invoice's `to_muxed_id` (CAP-67), for bound and unbound invoices alike, requires them to add up to the live quote (otherwise 403 `PayerNotVerified`), picks a tx hash that `get_reconciled_tx` has not seen (otherwise 409 `TxAlreadyReconciled`) and signs `reconcile_direct_muxed_deposit(id, payer, tx_ref)` with the arbiter key. If the escrow's arbiter is some other key it answers 409 `ArbiterNotManaged`. Live smoke check (earlier deployment): invoice #1014 was paid by a memo-less transfer (`5843036298...`), reconciled (`c189749ef2...`) and released with 0 stroops stranded.

The arbiter is still trusted to check events correctly, and a transfer that is never reconciled before expiry is not part of any invoice's refund.

**Removing the trusted party.** The root of the problem is the pooled address: once two payers' transfers sit in one balance, only someone who reads events can tell them apart. So a payer now gets an address of their own. The escrow derives a `paidmark-deposit-box` address from the invoice id and the payer; a token transfer can reach it before the contract exists, and the first `fund_from_box` deploys it and moves the money. The address itself proves whose money it is, so no signature and no arbiter are needed (finding 33). The arbiter path remains only for transfers to the shared `W...` address.

Two details took longer than the idea. A refund that anyone may trigger would let a stranger bounce a deposit seconds before it is locked, so `refund_box` asks for the payer's signature while the invoice is still payable. And the address had to be computed in the browser without the Stellar SDK, which meant writing the `HashIdPreimage` bytes by hand; the tests compare it with the SDK's XDR types, and `deploy-testnet.mjs` compares it with the deployed contract before it sends money.

## 4. Zero-dust milestone and split math

Each release splits a milestone across up to 5 recipients by basis points, and each invoice has up to 5 milestones. Flooring every share leaves stroops behind. The escrow gives the last recipient `payout - distributed` and the last unreleased milestone `funded - released`, whatever order milestones are released in (finding 7, tests `full_release_splits_exactly_with_zero_dust` and `out_of_order_release_still_has_zero_dust`). Live proof 7: #1001 funded 2,264,261,561 stroops and paid out exactly 2,264,261,561.

FX rounding had the same issue. Converting to USD and then to the pay asset rounded twice and could under-pay by a stroop, so the guard now uses a single `ceil(amount * invoice_price / pay_price)` (finding 6).

The Tax & Split Summary in tab 3 checks the result from on-chain receipts alone: per asset, `settled = routed + held + refunded`, and any difference is reported as stranded stroops. `packages/sdk/test/tax.test.ts` covers out-of-order releases and a tampered receipt.

## 5. stellar-sdk 17.5.0 auth and fee-bump sequencing

**Two-pass simulation.** A passkey smart account authorizes through `__check_auth`, which recording-mode simulation does not execute. Pass 1 (recording) discovers the footprint and the auth entries. Each entry is signed with `authorizeEntry`; for passkey entries the callback returns `{ signatureScVal }` built from a WebAuthn assertion whose challenge is the entry's 32-byte payload. Pass 2 re-simulates in enforcing mode with the signed entries attached, so `__check_auth` (about 3.25 million CPU instructions in proofs 5 to 7) is metered and the resource fee covers it. A pass 1 footprint alone would leave that verification cost out.

stellar-sdk 17.5.0 also moved to an immutable, property-based XDR API (`entry.credentials.type`, `sim.transactionData.build().toXdrObject()`, `toXdr("base64")`), which broke several call sites written against older examples.

**Sequence races.** Every write is a relayer-sourced transaction wrapped in a `FeeBumpTransaction` paid by the sponsor. Concurrent requests, and the gap between `fund/prepare` and `fund/submit` while a user taps their authenticator, raced the relayer's sequence number. The API serializes submissions with a mutex, and `completeInvoke` fetches a fresh sequence before building, which is safe because the signed auth entry binds a nonce and expiry ledger, not the transaction sequence (finding 8).

**Oracle ticks.** The feeds publish every 5 minutes. When a new price lands between the quote and the payment, the quoted amount can be a few stroops short and the escrow answers `AmountTooLow`. It showed up while I recorded the USDC showcase: 5.3406140 USDC quoted, 5.3409081 USDC due seconds later. The demo payer now pays the new amount in the same request, the checkout asks the passkey for one more signature, and a deposit address accepts a shortfall inside the invoice's slippage guard (finding 35).

**Future-dated oracle prices.** `is_stale` only looks backwards, so a Reflector timestamp ahead of the ledger clock always counted as fresh. Some drift is normal (oracle and validators keep their own clocks), so I allow `MAX_FUTURE_SKEW_SECS = 60` and reject anything further ahead with `FuturePriceTimestamp` (#27) (finding 16, tests `future_skew_guard_rejects_plus_61s_and_accepts_plus_30s` and `future_dated_price_beyond_skew_is_rejected`).

## 6. CAP-71 guardian recovery from the API

The passkey account accepted delegated guardian signers from the start, but the API always deployed accounts with `guardian = None`, so recovery existed only in Rust tests. Making it work end to end needed three pieces:

- **Delegated credentials.** Simulation never emits `SOROBAN_CREDENTIALS_ADDRESS_WITH_DELEGATES` entries, because which delegates sign is account policy. `PaidmarkStellar` gained a `{ kind: "delegates", delegates }` signer: the recorded entry for the passkey account is wrapped with `buildWithDelegatesEntry`, the account's own signature stays `scvVoid`, and each delegate (the guardian, a `G...` key) signs the shared address-bound payload with `authorizeEntry(..., forAddress)`. Pass 2 then meters the account's `__check_auth`, which calls `delegate_auth(guardian)` only for `rotate_passkey` (`packages/sdk/test/stellar.test.ts` checks the entry shape and the guardian's signature).
- **Who may ask the guardian.** With an API key as the default guardian, an open `POST /api/passkey/recover` would let anyone take over any guarded account. The deploy response therefore returns a per-account recovery code (`HMAC-SHA256` of the account under the guardian seed), which rotation requires and which is never returned for an account that already existed (finding 17).
- **Same relying party.** Rotation keeps the pinned RP ID hash, so the API refuses a replacement passkey made for another RP ID before submitting anything.

`scripts/deploy-testnet.mjs` records the live result as Proof #14: a guardian-backed account rotated through `delegate_auth` in a `FeeBumpTransaction`, the replacement key verifying on the same `C...` address, and a guardian-authorized payment from that account rejected.

## 7. Live USDC funding from the browser

Passkey accounts are contracts, so they hold Circle Testnet USDC through the USDC SAC without a trustline, but the sponsor is a classic account and does need one. When `fund-demo` meets a USDC invoice the payer cannot cover, the API opens the sponsor's USDC trustline if missing, asks Horizon `/paths/strict-receive` for the cheapest XLM path, buys the shortfall plus 0.5 USDC with `pathPaymentStrictReceive` (`sendMax` at the quote plus 5%, never above 1,000 XLM, at most 25 USDC per funding) and sends exactly the shortfall to the payer by SAC transfer. Sponsor-sourced classic transactions go through the same mutex as relayed ones, because they share the sponsor's sequence number with XLM top-ups.

## 8. Contractor protection and factory salt

**Clients could rug contractors.** Only the payer could release milestones while `refund_expired` always refunded the payer, so a client could take delivered work, stay silent until expiry and reclaim everything (finding 19). I kept the `Invoice` struct unchanged, so SDK types and stored invoices did not move, and added per-milestone keys `MilestoneDeliveredAt(u64, u32)` and `MilestoneDisputed(u64, u32)` plus `REVIEW_WINDOW_SECS = 7 days`. The lead contractor (`splits[0]`) marks a milestone delivered; the payer has 7 days to dispute; after that anyone can call `claim_milestone_after_review`, which reuses the exact 0-dust split code of `release_milestone` (I moved it into `release_inner`). Refund and cancel refuse while a delivered milestone is in review (`MilestonePendingReview` #29) or disputed (`MilestoneDisputed` #30), and the arbiter settles disputes with `resolve_dispute`. Two edge cases needed explicit rules: a contractor may not mark delivery after expiry (otherwise it could block a refund already due), and a dispute after the window is `ReviewWindowClosed` (#32), so a silent client cannot reopen it at the last moment.

**Squatting with a guardian.** Binding the public key into the factory salt (finding 14) stopped key squatting, but public keys are public: an attacker could deploy the victim's own `(credential_id, public_key)` with the attacker's guardian first, and the API's "already exists" path would hand that account back (finding 20). The salt now covers `credential_id`, `public_key`, `rp_id_hash` and `guardian`, framed with a length prefix and `None` / `Some` tags so different parameter sets can never produce the same preimage. The API also compares the existing account's `get_signer()` guardian and RP ID hash with the request and answers 409 `AccountParamsMismatch` on any difference.

**Line endings.** `recovery.test.ts` compares the committed `recovery/paidmark-refund-exit.html` byte for byte with a fresh build. On a Windows clone with `core.autocrlf=true` the checkout had CRLF and the test failed, so `.gitattributes` now forces `eol=lf` for all text files and for `recovery/*.html` explicitly.

## 9. An absent arbiter, open cancels and zero-secret smoke runs

**A silent arbiter could lock escrow forever.** The contractor protection above made a dispute block `refund_expired` until the arbiter called `resolve_dispute`. This broke my own promise of an API-free refund exit: if the arbiter disappeared, no one could ever move the disputed funds (finding 21). The fix is a deadline, not a new role. `dispute_milestone` now records `MilestoneDisputedAt(u64, u32)`, and the dispute blocks refunds only until `disputed_at + DISPUTE_TIMEOUT_SECS` (14 days). After that the permissionless `refund_expired` works again, also from the offline page. I deliberately left `claim_milestone_after_review` blocked on a disputed milestone: a timeout should return the money to where it came from, not decide the dispute for the contractor. (That was still unfair to one side; chapter 16 replaces it.)

**The cancel route trusted everyone.** The API's relayer channel is the on-chain creator of every invoice it creates, so `cancel_invoice` always passed creator auth and `POST /api/invoices/:id/cancel` had no other check (finding 22). I did not want a database for one secret per invoice, so the code is stateless: `HMAC-SHA256(channel seed, "paidmark-invoice-cancel-v1|" || invoice id)`, the same pattern as the guardian recovery codes. Only the create response carries it; the browser keeps it in `localStorage`, and the cancel button appears only where the code is known.

**Smoke tests in a fresh clone.** Without `.env` the API generates an ephemeral sponsor that is not the deployed escrow arbiter, so the 3 arbiter-signed reconcile checks failed with 409 `ArbiterNotManaged` and `pnpm smoke` reported 31/34. The smoke test now compares the sponsor with `deployments/testnet.json` `accounts.escrowArbiter` once. When they differ it checks the 409 `ArbiterNotManaged` guard live and reports the 3 checks as SKIP; with the deployer's `.env` all 34 ran. Payments through a deposit address need no arbiter, so today 1 of the 42 checks is skipped without `.env`.

## 10. USDC by default, a seller with its own key, and tests for the UI

**"Get paid in euros" did not match what settled.** The headline promised euros while invoices settled in XLM or USDC. I changed the promise to what the chain does ("Bill in euros. Get paid in USDC.") and made USDC the default rail, keeping XLM selectable. (Later, with EURC at face value, the promise of euros became true: see chapter 14.) That exposed a real bug (finding 23): the default tax vault and studio ops accounts are classic `G...` accounts without a USDC trustline, and a USDC SAC transfer to them fails. Because a release pays every split recipient in one call, one such recipient would have blocked every milestone. I could not add trustlines to the original vaults (their keys were never kept), so I created two receive-only vaults with a USDC trustline, made them the USDC default, and made the API refuse USDC splits to any `G...` account without a trustline before anything is signed.

**The relayer was every studio's identity.** Invoices made through the API all had the relayer channel as `creator`. The deployed escrow already authenticates `creator` with `require_auth()`, so no contract change was needed: the existing prepare / submit pattern for passkey deposits also works for `create_invoice` and `cancel_invoice` with the studio's `C...` account as creator. The one subtle point was the generic submit route, which would have submitted any prepared payload; prepare ids are now bound to their action and invoice. Proof #15 records a studio passkey creating, then cancelling, a funded invoice on the deployed escrow.

**Testing React without a browser.** The web app had no tests. Mocking the `api` module did not work for helpers that call it internally (`openFreshDemoInvoice` keeps its own binding), so the tests stub global `fetch` with a small route table instead, which also checks the exact request bodies. jsdom cannot navigate, so the fresh-demo test asserts the attempted navigation instead of following it.

**Being exact about "0 stroops stranded".** The badge describes the locked-escrow invariant. A direct transfer that overpays is locked only up to the invoice's target and the rest stays unallocated in the contract. Saying so was not enough: the sender had no way to get it back, which section 11 fixes.

## 11. Rates, stray deposits and keys that did too much

**A euro stablecoin is not the euro.** The first guard priced EUR invoices with `EURC/USD`, because that pair sat in the same Reflector feed as XLM and USDC. It follows the token's market, so a discount on EURC would have changed what a client owes for a euro invoice. The fiat feed is a separate Reflector contract, so the guard now holds one address per feed, picks the feed from the currency symbol, and gives the fiat feed a staleness window of its own (3,600 s next to 900 s for crypto) (finding 28).

**Two oracles with different formats.** RedStone returns 8-decimal `U256` prices with millisecond timestamps, Reflector 14-decimal `i128` prices with seconds. Both are normalized to 7 decimals before the 200 bps comparison (finding 29). I let a missing second price pass: a payment should not stop because the backup source is down, only when the two disagree.

**A deposit with no way back.** A client who paid the exact quote by direct transfer could end a few stroops short after an oracle tick, and one who paid twice had money in the contract that belonged to no invoice. Reconcile now accepts a shortfall inside the invoice's slippage guard, and `refund_unallocated_deposit` returns the rest to its sender (finding 30). The hard part was an overpayment, where one transfer hash has already funded the invoice and the excess still needs a refund: the API derives a second single-use reference from that hash for the excess.

**Three jobs, one key.** The sponsor key paid fees, ruled on disputes and guarded recovery (finding 32). Splitting it changed the escrow constructor argument, the recovery code seed and the smoke test, which now refuses a deployment where two of the three addresses are equal.

**A smart account signing in to an anchor.** SEP-45 hands the client a Soroban authorization entry to sign. The anchor then runs `web_auth_verify`, and with it the account's `__check_auth`, so the passkey's WebAuthn assertion has to sit inside that entry exactly as the contract expects it. Before the visitor signs anything, the API checks the entry's contract, function, account, home domain and the anchor's own signature. The SDF Test Anchor accepted the passkey account and returned a token (`anchor` in `deployments/testnet.json`).

## 12. Fast enough to wait for

**A payment that felt slow.** One passkey payment took 14.3 seconds from click to `Funded`, on a network that closes a ledger every 5 seconds. Nothing was broken: the payer's test funds were bought after the click, contract reads waited for each other, and the fee was read from Horizon after the RPC already had the answer. Test funds now arrive while the checkout is open, reads run in parallel and the fee comes from the RPC result. The same payment takes about 5 seconds in a script and 6.6 seconds in a phone-sized browser on the hosted app.

**A wallet that cannot type a `W...` address.** Most wallets accept `G...` and `C...` destinations only, and a plain transfer to the shared escrow needs an arbiter to say who paid (finding 33). The escrow now derives a `C...` address from the invoice and the payer. The address exists before its contract does, so the client can pay it like any other account, and whoever calls `fund_from_box` can only move the money into that invoice or back to that payer.

**One signature step for two kinds of keys.** A passkey answers a WebAuthn challenge, a wallet extension signs a `HashIdPreimage`. Both turn out to cover the same 32 bytes, so the API prepares one authorization entry and accepts either answer. A client with the Varial (Freighter) extension pays and approves with a signature and no network fee, and nothing in the contract had to change.

## 13. Telling the studio's server

**A signature without a sender.** The API signed webhooks for a while but sent them nowhere. Sending after each API call would have been the easy way, and it loses the message when either side is down and misses everything that another client does with the contract. The escrow already emits an event for each step, so the ledger is the queue: the API reads the contract's events, keeps per invoice what was acknowledged, and repeats the rest in order.

**An empty page is not the end.** `getEvents` looks at 10,000 ledgers per request, about 14 hours, and answers with an empty page when nothing matched there. The search for plain transfers stopped at the first short page, so a transfer that arrived a day after the invoice was made was never found. The reader now follows the cursor until it reaches the newest ledger; the whole 7-day window takes about 2 seconds.

**The same source, two hashes.** Built on Windows, two of the then five contracts differ from the Linux build of the same commit with the same compiler. A hash that only one computer can reproduce proves little, so the deployed files come from the CI build and the compiler version is pinned. `scripts/build-contracts.mjs` now builds the recorded source in the official Stellar CLI image, pinned by its digest, and gets the deployed bytes on any computer with Docker.

## 14. Protecting the client from the protection

**A window that opens too often.** The 7-day review protects a contractor from a client who never answers. Read from the other side, it was a way to get paid without working: mark every milestone delivered, wait a week, claim them all. Two small rules close it. A delivery has to name the file by its SHA-256, and only one milestone can be under review at a time (finding 40).

**Winning and getting nothing.** A dispute decided for the client only cleared a flag, so the money stayed where it was until the invoice expired. The arbiter's decision now moves it: everything the invoice still holds goes back in the same transaction (finding 41).

**Who watches the arbiter?** After those two rules one party could still decide everything: the arbiter key on my server. Now an invoice can name an account that both sides trust, and the contract asks that account and nobody else (finding 46). The unit tests were green, but the first real run was not: the server prepared the arbiter's decision and then refused the signed answer, because the submit route did not know the new action (finding 47).

**A euro token without a price.** For EURC I first looked for a rate, found no usable market on Testnet, and wrote that EURC had to wait. The question was wrong. A euro invoice paid in a euro token needs no rate, so the guard returns the face value and reads no oracle for it (finding 43). It also makes the difference visible: in USDC the invoice is exposed to EUR/USD until it is paid, in EURC it is not.

## 15. Money that arrives later, and money that cannot arrive

**Paying before you have it.** A client with euros in a bank first needs USDC, and that took two visits: buy it, come back, pay. The passkey signature does not care about the balance, so the client now signs first. The authorization names one amount and the invoice's own deposit address, and waits on the server until the exchange has sent the money. The first complete run also showed what the anchor keeps for itself: 2.42 paid in, 2.18 arrived. The checkout therefore asks for enough to cover the fee before the client sends anything.

**The recipient who could not be paid.** The contract paid all recipients in one step, and a unit test with one blocked recipient turned red as it should: nobody got anything. Now each share stands alone and an undeliverable one waits. For the proof on Testnet I closed the contractor's account, expected a held share, and found none. Since CAP-73 a transfer of XLM to an account that does not exist creates it, so the money had arrived. The case is real only for tokens with a trustline, and Proof #25 shows it with USDC.

**One failed request at the start.** While recording these proofs the network dropped for a moment and the API did not come up at all: the very first account lookup had no second try, unlike every call to the RPC node. The same lookup also read a 503 as "no such account" (finding 53).

**A payment that hung for a minute.** Trying the hosted site once more, I saw a visitor's payment hang while the account was being opened. My first guess was a fee that was too low for a busy network. The RPC node's fee figures said otherwise, and the same kind of transaction later went through at the minimum fee. The server log had the reason: Horizon had kept the request for 30 seconds and answered 504, the transaction was never on the ledger, and this one path had no second try. It uses the RPC node now, with the same envelope sent again. While checking the fix I found the next one of its kind: a node that accepts a connection and says nothing was waited for without end. Every call has a limit of 10 seconds per try now (finding 54).

## 16. Making the file and the money change hands together

**Two steps are one too many.** Until then the studio's server handed out the file after it saw the payment. Between the two steps the client had to trust a server. The obvious fix, publishing the key when the client approves, has a hole: who checks that it is the right key? Now the studio fixes the hash of the key at delivery, and the contract refuses to pay without a key that fits (`FileKeyNeeded`).

**What does the client sign?** If the signature covered the key, the client would have to know the key before paying, and could simply use it. So `release_milestone` asks for a signature over the invoice and the milestone only (`require_auth_for_args`), and the key stands beside it. A wrong key cannot cost the client anything, because the call fails as a whole.

**The error text knew too much.** When a simulated call fails, the network's answer repeats its arguments. One of them was the key of a file nobody had paid for, and my API passed error texts on. Such texts now end at the server (finding 57).

**A locked file can be rubbish.** A hash proves that a file did not change, not that it is a logo. For pictures the client may open five squares of its own choice, and all squares are fixed on the ledger before that choice. It is a sample and not a proof, and [`SECURITY.md`](SECURITY.md#locked-files) gives the odds.

**The arbiter by default was me.** An invoice that named no arbiter was decided by my server's key, and after 14 days without a decision the client won. Neither is something two strangers would agree to. Now nobody decides unless the invoice names somebody. The two sides can agree on any split, and when they do not, a deadline ends it with a split that was on the invoice before the payment (finding 58).

## 17. Two numbers nobody can see

**Who says a number first loses ground.** Open offers worked and nobody wants to start. With sealed offers both sides fix a hash, then both open. If they overlap, the contract pays the middle.

**The first version had two gaps.** After both had sealed, one side could wait for the other to open, then replace its own seal and open a better number. And an opened number is public, so anyone could open the same seal again after it was withdrawn and put back. Now any new or withdrawn seal voids every number opened before it, and an opened seal is used up. Both cases are contract tests.

**The same bytes in three languages.** The seal is computed in the browser, in the scripts and in the contract. Fixed vectors for one invoice are checked in the TypeScript and the Rust tests, so a change on one side turns a test red.

## 18. Starting with finished work

A visitor should see the locked file at once, and a new invoice needs three transactions before there is one. So a few invoices are paid and delivered in advance. But then the server would hold the key that approves, and the button on the page would prove nothing. The way out was already in the account contract: the visitor's first touch replaces the server's key with their own through `rotate_passkey`, and the second touch approves with it. Both transactions are linked on the page.

## 19. An income without the clients behind it

**One leaf per invoice is the wrong tree.** The obvious design puts every paid invoice into a Merkle tree and lets the proof add some of them up. The circuit then has to show that no invoice was used twice, and every payment costs a full path through the tree. Now each earner has one hash chain, the contract appends every payment once, and only the head of the chain is a leaf. One path and 32 payments fit into 15,006 constraints, and the proof takes about a second in a browser.

**Two byte orders.** A point of the second BN254 group has coordinates with two parts. snarkjs writes the real part first, the ledger expects the imaginary part first. Bytes in the wrong order only fail, and no error says why. `encodeProof` swaps them, and the contract tests use a proof made by snarkjs, so that the order cannot drift apart.

**The same proof for somebody else.** Without a purpose, whoever receives a proof could show it as their own. The hash of the words "who this is for" is a public input of the circuit now. The words travel behind the `#` of the link, which browsers do not send to the server.

**A page that must not compile code.** The security policy of the app forbids WebAssembly, and the prover is WebAssembly. Allowing it everywhere would have weakened every page for one button. The prover runs in a worker whose file has a policy of its own; the pages keep theirs.

## 20. Two clients at the same moment

**One queue for everybody.** Every transaction left from one account, because its sequence number has to go up one by one. Alone, a client had the open file after 13 seconds. With a second client on the page it took 25. Payments of different invoices now leave from four sending accounts, and three clients at once each have their file after 8 to 12 seconds.

**The transaction that never arrived.** With several payments on their way, some transactions of the fee account were accepted by the RPC server and then appeared in no ledger. The ledgers were nearly empty, so it was not a matter of price. I repeated it with fresh accounts: while an account pays the fee of a contract call that is still waiting, its own classic transaction gets lost. 8 of 60 were missing after 15 seconds, and 0 of 60 from an account that paid no fees for others. The fee account now sends nothing itself. It signs its operations and a sending account carries them.

**Sending again without paying twice.** Whatever is still missing after ten seconds is sent again as the same signed envelope. The ledger accepts a sequence number once, so the second copy cannot pay a second time.

**The third visitor had nothing to pay with.** Testnet EURC cannot be bought, so the demo lends what it has and collects it again from the demo studio. Since the fee account sends nothing itself, it only receives in that collection, but it still signed it, and the network refuses a transaction with a signature that no operation asks for. Now only the accounts that act sign. Then I sent three clients in at once: the stock was enough for two, and the third one saw an error. The invoice accepts USDC as well, so the page now goes on in USDC by itself and says so.

## 21. Paying for the right file, not only for the right key

**A right key that opens rubbish.** Chapter 16 ended with a contract that pays for a key with the promised hash. What the key opens was checked by my server and by nobody else. A studio with its own tools could lock noise, name the hash of its key, and be paid. The client would hold a file that does not open and a transaction that says everything was in order.

**The contract can open the file itself, a little of it.** AES is not available to a contract, SHA-256 is. So the file is no longer sealed with AES-GCM but in pieces of 4 KB with SHA-256 in counter mode, each with a key derived from the file key. The Merkle tree of the delivery names every piece twice: as it travels and as it opens. After the key is public, one wrong piece is a proof: the contract takes the sealed bytes, opens them, sees another hash than promised and sends the money back. Nobody has to judge anything.

**Then the payment has to wait for the check.** If the money left with the approval, there would be nothing to return. If everybody waited an hour, the best part of the app would be gone. The approval now carries the hash of a secret that only the client's device knows. The device opens all pieces, and if they are right it gives the secret away, which is what lets the contract pay at once. One press is still enough. Whoever goes away without a word delays the studio by an hour, not more.

**The key was one step too early.** It used to travel in the approval. A transaction that fails on the ledger still shows its arguments to everybody, so a failed approval could have given the file away. The key comes after the money is set aside now, in a call of its own.

**The parts to try are parts of the delivery.** Before, the squares of a picture were separate images next to the locked file. Now they are its first pieces, sealed like the others, and a client who opens five of them has seen real bytes of what is being sold. It also made other files possible: pages, clips, slides, lines of code.

## 22. A recovery that cannot be a theft

The recovery file of chapter 6 could put a new key on the account in one transaction. That is what it is for, and also what a thief would do with it. Every shorter list of rights for the guardian left it with this one. The way out was time: the file can only propose a key, the key in use can stop it for 2 days, and after that anyone may finish it. Somebody who lost the phone waits 2 days; somebody whose file was copied has 2 days to notice, and sees it on the wallet page.

## 23. Measure the clock before trusting it

I had given both second price sources the same window of 24 hours. The euro price on Testnet comes from Chainlink, and its last updates were 24.0 hours apart, so for some minutes a day the guard thought it had only one source and refused invoices above 1,000 USD. RedStone writes when a price moves; in the sample its longest gap was 6 hours for a dollar coin and 4 hours for XLM. The windows are 25 and 12 hours now, and the stats page shows the age of every price, so that a wrong guess of this kind is visible.

## 24. The error came from another contract

Three people pressing "pay" in the same second is a normal moment for a public demo, so I tried it. One payment went through and two failed with `InvalidMilestoneBps`, on an invoice whose milestones were fine. The number was #10, and #10 means that in my escrow. In the contract of the coin it means "balance is not sufficient". A failed call only says `Error(Contract, #10)`; which contract said it stands in the diagnostic events, and I had not looked there.

With the right name the cause was plain: all three payments read the balance of the account that lends the test money before any of them had spent it. Payments from that account now queue, and each one counts what is already promised. The SDK reports the contract next to the number, because every contract that calls a token will meet the same confusion.

## 25. Fifteen seconds for a list that takes one

Eight visitors at once were no problem for the hosted app, but the first one waited 14 seconds for the list of invoices. My guess was the small server. The measurement said otherwise: the processor was idle. The public RPC node of Testnet needed 4 to 9 seconds for every question that day, a health check included. Only simulations came back in 0.2 seconds, and an hour later everything was fast again.

I had also made it worse. `getLatestLedger` now returns the whole ledger, up to 776 KB, and I used it for one number. `getHealth` has the same number in 205 bytes.

Reads now go to a second public node too when the first one has not answered after 0.7 seconds, and the first good answer counts. An answer from before the newest ledger already seen is not good. The delicate part is a transaction that went to both nodes: when one refuses it and the other says nothing, it may still reach the ledger, so it counts as sent and the ledger decides. Building a new one at that point could pay twice.

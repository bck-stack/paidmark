# Contributing

How to build, run and test Paidmark, where each part lives, and which rules a change must keep.

## Setup

```bash
pnpm install                         # Node 22+, pnpm 10
rustup target add wasm32v1-none      # Rust version from rust-toolchain.toml
cargo install --locked stellar-cli   # stellar 30.x, only for contract builds and deploys
```

## Commands

| Goal | Command | Expected result |
| --- | --- | --- |
| Rust format and lint | `cargo fmt --all -- --check`, `cargo clippy --workspace --all-targets -- -D warnings` | no diff, 0 warnings |
| Rust tests | `cargo test --workspace` | 231 passed |
| Wasm | `node scripts/build-contracts.mjs` (Docker) | 6 files whose hashes match `deployments/testnet.json` |
| Types | `pnpm typecheck` | 0 errors |
| TypeScript tests | `pnpm test` | 890 passed (sdk 272, cli 18, api 388, web 201, income circuit 11) |
| Build | `pnpm build` | SDK, CLI, API, web app, then the offline refund page |
| End to end | `pnpm test:e2e` | 28 passed; built API against live Testnet, read-only |
| Run | `pnpm start` | `http://127.0.0.1:8788` |
| Live smoke test | `pnpm smoke` | 42 checks; one is skipped without the deployer's `.env` |
| Hygiene | `pnpm hygiene` | `hygiene: OK` |
| Redeploy | `pnpm deploy:testnet` | new contracts and proofs 1 to 11, 14, 17 to 21 |
| Other proofs | `node scripts/prove-*.mjs`, `node scripts/create-usdc-showcase.mjs` | the header of each script names its proof numbers |
| Extend TTL | `pnpm extend:ttl` | code, instances and recorded invoices kept alive |

The API and the scripts send from the same accounts. Do not run a proof script while a local API with the same `.env` is sending transactions; both would use the same sequence numbers.

## Where things live

| Path | What |
| --- | --- |
| `contracts/paidmark-types` | errors, WebAuthn verifier, price client, FX math, TTL helpers |
| `contracts/paidmark-escrow` | invoices, payments, locked files, disputes, refunds |
| `contracts/paidmark-deposit-box` | one address per invoice and payer |
| `contracts/paidmark-passkey-account`, `paidmark-account-factory` | the client's and the studio's account |
| `contracts/paidmark-fx-guard` | quotes and price checks |
| `contracts/paidmark-income`, `circuits` | income proofs: the contract, and the circuit with its keys |
| `packages/sdk` | shared by API, CLI and browser; `./browser` works without the Stellar SDK. `parcel.ts` is the format of a locked file, `sealed-offer.ts` the seal of an offer, `dates.ts` the discount and late fee, `income.ts` the numbers of an income proof |
| `packages/cli` | `paidmark status, quote, address, invoice, audit, proofs, verify-deployment, rescue` |
| `apps/api/src` | `app.ts` routes, `service/` chain logic by subject (`service.ts` lists the parts), `parcels.ts` locked files, `delivery.ts` webhooks, `demo-studio.ts` and `ready-desk.ts` the demo |
| `apps/web/src` | `App.tsx` first page and tabs, `WorkView.tsx` the locked work, `ClientCheckout.tsx` the payment page, `einvoice.ts` reads e-invoices, `IncomeView.tsx` and `ProofView.tsx` the two sides of an income proof |
| `scripts` | deployment, proofs, smoke test, heartbeat, hygiene |
| `deployments/testnet.json` | contract ids and proofs; read by the API, the CLI and the tests |

## Rules for a change

**Contracts**

- After a contract change: build with `node scripts/build-contracts.mjs HEAD` (CI does it), redeploy, record the source, run the proofs, then `pnpm extend:ttl`. The hashes on the ledger must match the build.
- A change of `circuits/income.circom` needs `node circuits/build.mjs --setup`, `node circuits/fixture.mjs` and a new `paidmark-income` (`node scripts/deploy-income.mjs`). Keys and contract belong together.
- Arithmetic stays checked (`paidmark_types::fx`), and a `MuxedAddress` is never a storage key.
- Every way out of a milestone goes through `settle_milestone`, so the split leaves 0 dust everywhere.
- A milestone with a key hash is never paid by an approval or a claim that does not bring the key.
- No state may exist in which money waits for one party for ever. Each unreleased milestone needs a way out that anyone can call after a time.
- `fund_from_box` and `refund_box` stay callable by anyone and move the balance only into that invoice or to that payer.
- `reconcile_direct_muxed_deposit` and `refund_unallocated_deposit` stay with the escrow arbiter, and each `tx_ref` works once. `SECURITY.md` explains what a permissionless version would allow.
- EURC settles euro invoices at face value and never reads a price. `EURC/USD` is a cross-check, not the price of a euro.
- New error codes go at the end and into `packages/sdk/src/errors.ts` (1 to 42).

**API and web app**

- The key of a locked file leaves the server only after the ledger shows the milestone as paid, and never appears in a log or an error text.
- `cancelCode`, recovery codes and signing secrets are returned once and never by a read route.
- A prepared request submits only through its own action and invoice.
- Buttons say who signs: the visitor's passkey, their wallet, or the server's demo key.
- The checkout derives deposit addresses itself and refuses one the API disagrees with.
- Sponsor-paid demo funding stays at 50 EUR (55 USD) per invoice.
- Fee sponsor, arbiter and guardian are three different keys.

**Repository**

- No `.env`, no `S...` secret. `pnpm hygiene` fails on both.
- Rebuild `recovery/paidmark-refund-exit.html` after changing `packages/sdk/src/recovery.ts` or the deployment file. It stays free of external resources.

## Licence

The code of this repository is MIT. The zero-knowledge part uses `snarkjs` and `circomlib`, which are GPL-3.0. They are dependencies that `pnpm install` fetches; no file of theirs is in this repository. Whoever ships a build that contains the prover has to follow the GPL for that build.

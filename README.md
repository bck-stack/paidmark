# Paidmark

![Paidmark CI](https://github.com/bck-stack/paidmark/actions/workflows/ci.yml/badge.svg)

**Your client pays. The file opens.** Send the finished work before you are paid. Your client can look at it, but it stays locked. One press, confirmed with Face ID or a fingerprint, opens the file, and the contract pays you once the file has turned out to be the one you promised. If it has not, the money goes back.

<p align="center">
  <a href="https://paidmark.onrender.com/?view=work"><img src="docs/images/pay-and-open.gif" width="360" alt="A real run on a phone screen: a client looks at a blurred logo, opens a few squares of it, approves with a passkey, and the finished file opens as the studio is paid."></a>
</p>

<p align="center"><em>A real run on Stellar Testnet, waits shortened: <a href="https://stellar.expert/explorer/testnet/tx/6d6f91fac0ced83307bf335e1e700b9535b6610de1ea7a3bc9f22ae396ff20d7">approval</a>.</em></p>

**[See the locked work](https://paidmark.onrender.com/?view=work)** · [Live app](https://paidmark.onrender.com) · [Check every claim in your own browser](https://paidmark.onrender.com/?view=check) · [Telegram bot](https://t.me/paidmark_bot) · [Technical reference](docs/TECHNICAL.md)

## Try it in one minute

No wallet, no sign-up, no install. Everything uses test money.

1. **Open the [locked work](https://paidmark.onrender.com/?view=work).** You are the client. The logo is finished and your payment already waits in the contract. Open up to five squares of the picture for free: these are the real pixels, and the rest stays shut.
2. **Press once.** Your phone asks for your face or your finger. The money is set aside for the studio, the key is published, your device opens the picture, compares every piece with the ledger, and only then the studio is paid. That is one press; the page shows how many seconds it took and links the transactions.
3. **Approve a broken file.** Below the picture, **Be the client of a dishonest studio** opens an invoice whose file has one bad piece. Your device finds it and sends it to the contract. The contract opens the piece itself and returns the money; no arbiter is asked.
4. **Pay one wrong on purpose.** Further down on the same page, **Send 0.50 too much** pays an invoice from an ordinary wallet, without a memo and with the wrong amount. Two transactions: your transfer, then the one that pays the invoice and sends the 0.50 back.
5. **Say no.** On the [first page](https://paidmark.onrender.com), start with a new invoice, pay it, and press **Something is wrong** when the work arrives. Seal the split you would accept. The demo studio seals 50%; nobody sees a number until both are fixed. If the two overlap, the contract pays the middle.
6. **Be the seller.** **Bill a client of your own** makes an invoice, a QR code and a link. Drop an e-invoice you already have and the form fills itself; the file stays on your device.
7. **Only money in the bank?** Open a USDC invoice, choose **Bank or Other Chain** and sign before you have the money. The SDF Test Anchor plays the bank, and the invoice pays itself when the money arrives.
8. **Rather see it in a terminal?** One command, no account and no key: `npx -y https://paidmark.onrender.com/paidmark.tgz try`. In about a minute it sells a file on Testnet and then cheats from both sides. The client calls a good file broken: [the contract refuses](https://stellar.expert/explorer/testnet/tx/30dc80bb068cef9e500efe7949b0fe19f3d9070959c55b0e1539670420c2207a). A seller hides one broken piece: [the money comes back](https://stellar.expert/explorer/testnet/tx/2b4d3fa08e3f85f95a40bfca58904947d8ba3a160f0da2e8480b0f52a619a680). Put a file of your own after `try` to sell that one.
9. **Show what you earned, not who paid you.** [Prove an income](https://paidmark.onrender.com/?view=income): your browser makes a zero-knowledge proof, a contract checks it, and a landlord or a bank gets one sentence behind a link: at least this much, from at least this many different accounts. Then try to claim one dollar more with the same proof.

## The problem

You finish the work. Then somebody has to go first. Send the file, and the client can stop answering. Ask for the money first, and the client has to trust you. In a 2025 survey, [48% of Dutch freelancers had clients who paid late](https://nltimes.nl/2025/10/26/nearly-fifth-freelancers-face-financial-problems-due-late-payments) (Knab, 600 answers).

An escrow answers half of it: the money is there. But the file and the money still change hands in two steps, and three things keep clients away from stablecoins at all: a wallet with a seed phrase, a memo that must not be forgotten, and an invoice in euros that is paid in something else.

## Why Stellar

- **One contract, an address for every invoice.** `W...` addresses came with Protocol 30 (CAP-84). The invoice number is in the address, so there is no memo to forget.
- **A face can sign for an account.** The network checks passkey signatures inside the account's contract (CAP-51), and a sponsor pays the fee. The client needs neither a seed phrase nor XLM.
- **A contract can check the file and the income itself.** SHA-256, BN254 and Poseidon are functions of the network. So the ledger opens a broken piece or checks a zero-knowledge proof, not my server.
- **Euros and dollars are there.** Circle issues EURC and USDC on Stellar, and a payment settles in about five seconds.

## How it compares

Milestone escrow, passkey accounts and sponsored fees exist on Stellar already. Paidmark joins them with a locked delivery for any kind of file, whose samples are pieces of the delivery itself, with sealed offers, and with an address that sorts out wrong payments by itself.

| | Paidmark | [Trustless Work](https://docs.trustlesswork.com/) (escrow API on Stellar) | [SEPA Instant](https://www.ecb.europa.eu/paym/integration/retail/instant_payments/html/index.en.html) | [Wise](https://wise.com/) |
| --- | --- | --- | --- | --- |
| The client needs | a phone with Face ID, any wallet, or a bank account through an exchange | a Stellar wallet that signs the API's transaction | a euro bank account | a Wise or bank account |
| Money waits until the work is approved | yes, in a contract | yes, in a contract | no | no |
| The file opens with the payment | yes, and the money returns if it opens to something else | not part of it | outside the payment | outside the payment |
| Work is not right | the two agree on a split, the arbiter they named decides, or the deadline does | the dispute resolver role decides | outside the payment | outside the payment |
| Client goes silent | the contractor claims after 7 days | release signer and dispute resolver roles decide | nothing to claim | nothing to claim |
| A payment without a reference | finds its invoice by its address | goes to the escrow's address | matched by the reference text | matched by the reference text |
| Speed | about 5 seconds | about 5 seconds | about 10 seconds | seconds to 2 days |
| Fee | 0% on Testnet, network fee sponsored | see their pricing | often free | 0.57% for 2,500 USD to EUR (24 December 2026) |

The Trustless Work column follows its public docs as read on 23 December 2026. If you and your client both have euro accounts and trust each other, SEPA Instant is the better choice, and the calculator in the app says so. Paidmark is for the case where you do not know each other yet.

## What is different here

**Your client needs no wallet.** Face ID or a fingerprint on their own phone approves the work, and the network fee is sponsored: [one such approval](https://stellar.expert/explorer/testnet/tx/6d6f91fac0ced83307bf335e1e700b9535b6610de1ea7a3bc9f22ae396ff20d7). There is no window to wait for. The device checks every piece, and the studio is paid in the same press: [one such payment](https://stellar.expert/explorer/testnet/tx/dd816f3c34903053438f1043580af658e6f403bf6250e555e07067d0902c06c8).

**The file is checked to the byte, and not only a picture.** WAV recordings, code and archives are cut into the very parts a client tries before paying, so good samples cannot hide an empty file. PDFs, slides and films can be locked too, with sample pages or clips beside them. The client picks the parts, and each one is compared with the ledger. After the payment, one wrong byte is enough: the contract opens that piece of 4 KB itself and returns what the invoice still holds. Nobody has to be asked: [one broken piece of 42](https://stellar.expert/explorer/testnet/tx/a5bb357f5e4dd9c67330d62dfb2ec9c9571f95e4fba64f37e36f1c25c1b51bba).

[![The client's device opens 42 pieces and finds that piece 18 is not what was promised. The contract opens that piece too, and 17.8010198 XLM go back to the client.](docs/images/broken-piece.webp)](https://paidmark.onrender.com/?view=work)

**You can show what you earned without showing who paid you.** Whoever rents a flat is asked for bank statements, and those list every client. Here the landlord gets one sentence, and a contract has checked it: [at least $5,600 from at least 22 accounts](https://stellar.expert/explorer/testnet/tx/d0326c0502fa86cc204db9272dd031cefccf998b6e835945e4a249e66918e57a), in test money.

[![A bank statement shows every client. The landlord sees one sentence instead: paid at least $5,600 by at least 22 accounts, checked by a contract.](docs/images/income-proof.webp)](https://paidmark.onrender.com/?view=income)

## How it works

[![The client's transfer over 2.6396329 USDC is 0.50 too much. In one transaction 2.1396329 USDC are locked for the invoice and 0.50 USDC go back.](docs/images/too-much.webp)](https://paidmark.onrender.com/?view=work)

*[The transaction in the picture](https://stellar.expert/explorer/testnet/tx/92c502b9fdd648704dbe87c3baa6946d595c89256639bbc4b2a753c9f9813132): locked, and the rest returned.*

1. **The client pays into a contract** with a passkey (Face ID, a fingerprint, Windows Hello), a wallet, or a bank transfer through an anchor. No fee and no seed phrase.
2. **The studio's browser locks the file** in pieces of 4 KB and puts three hashes on the ledger. They fix the finished file, the key, and every single piece, both locked and open.
3. **The client looks.** The locked file is already on their device. They open five parts of their choice: squares of a picture, pages of a PDF, clips of a recording, slides, lines of code. Each part is a real piece of the delivery, and it is compared with the ledger. A PNG, a text, an archive or a WAV recording is later put together from those very parts, so what they looked at is what they get.
4. **The approval sets the money aside.** From here on no refund and no dispute can take it from the studio. Only now is the key published, so a payment that fails gives nothing away.
5. **The client's device checks, then the contract pays.** If every piece opens as promised, the device hands over a secret and the contract splits the money between contractor, tax account and studio. If one piece does not, that piece is the proof: `prove_bad_piece` opens it inside the contract and returns the money. Nobody decides, the ledger computes it.

### If something else happens

| | What the contract does | On Testnet |
| --- | --- | --- |
| The client goes silent | Before the approval: the contractor claims after 7 days. After it: the file has been open for an hour, and anyone may trigger the payment. | [contract tests](contracts/paidmark-escrow/src/test.rs) |
| The key opens something else | One wrong piece of 4 KB is enough. The contract opens it itself and returns everything the invoice still holds. | [one broken piece of 42](https://stellar.expert/explorer/testnet/tx/a5bb357f5e4dd9c67330d62dfb2ec9c9571f95e4fba64f37e36f1c25c1b51bba) |
| The key never comes | After 3 days anyone may send the money back to the client. | [transaction](https://stellar.expert/explorer/testnet/tx/8e4fafe76ea1a5442053ed49c0b0e4902fcb99fa6cba881cc2bd5afd2aa052a9) |
| The client is not satisfied | Both sides offer a split, openly or sealed. When they agree, it is paid at once. | [sealed offers, paid in the middle](https://stellar.expert/explorer/testnet/tx/1fb706e18a3e71bbf54b82e63a6ea3921595ee4cfe30ccf3ee428b05b71cfc68), [both signed the same split](https://stellar.expert/explorer/testnet/tx/9a2c9a3d010d42742d61420d89f357ca0df038ae9fb00c9ff6ce2ee1f10a3fe4) |
| They do not agree | The arbiter the invoice names decides. Without one, a deadline ends it with the split written on the invoice, so the money is never stuck. | [decided by the named arbiter](https://stellar.expert/explorer/testnet/tx/dd64c14f989c38213fed601811034e0d0505a1823533b0f1a7f2185877c23571), [ended by the deadline](https://stellar.expert/explorer/testnet/tx/b0b59c239fe12adaa4a6f90aae6b4c8096d6bc0795fd764ac64b17effc779c6c) |
| Too much, too little or too late was sent | Too much returns in the paying transaction. The rest goes back in full, without anybody's permission. USDC that came from another chain can return there with two taps. | [0.50 too much, returned](https://stellar.expert/explorer/testnet/tx/92c502b9fdd648704dbe87c3baa6946d595c89256639bbc4b2a753c9f9813132), [too late, returned](https://stellar.expert/explorer/testnet/tx/a125b966f01b30f88c128752de3a59f39761b60c6b54cd7848f0c643e167c275) |
| The client pays early or late | A discount returns in the paying transaction, a late fee is added once. Both are on the invoice before the payment. | [early payment discount](https://stellar.expert/explorer/testnet/tx/02107899a1789cb0cc1947b28bd1c2859d1d86a93e4df7bb5805534bc20963af) |
| A recipient cannot receive USDC | The others are paid. The contract keeps that share for that recipient alone. | [the kept share, claimed later](https://stellar.expert/explorer/testnet/tx/2e5d4b3b3136711f86583352c97de675dec581dd28b722c41e1825926d1a81c4) |
| The phone is lost | A recovery file proposes a new key, with Paidmark switched off. It takes over after 2 days, and until then the old key can stop it, so a stolen recovery file does not take the account. | [recovered with the owner's own key](https://stellar.expert/explorer/testnet/tx/e9edf4c2a1a45a9bfd1fdaaf5d567c1ecc1905b565e37c6dbb330ef37a051592) |
| You need to show an income | A proof says "paid at least this much since that day, by at least this many accounts". The contract has added up the paid invoices itself; the clients, the invoices and the exact sum stay out of it. | [income proof](https://stellar.expert/explorer/testnet/tx/d0326c0502fa86cc204db9272dd031cefccf998b6e835945e4a249e66918e57a) |
| The studio's server is down | The approval still opens the file and pays. The server hears about it when it is back. | the switch for the demo studio's server, next to a paid invoice in the app |
| Paidmark disappears | Every refund and claim is a contract call anyone may send. [One offline page](https://paidmark.onrender.com/recovery) prints the refund commands. | [contract tests](contracts/paidmark-escrow/src/test.rs) |

### Stellar parts it needs

| Need | Building block | Contract |
| --- | --- | --- |
| No seed phrase, no fees | WebAuthn P-256 verified by `secp256r1_verify` (CAP-51) in `__check_auth`, recovery signers (CAP-71), sponsored fee bumps | `paidmark-passkey-account`, `paidmark-account-factory` |
| No memo | One contract, an address per invoice: CAP-84 `W... = (escrow, invoice id)`. For wallets that only send plain transfers, an address per invoice and payer | `paidmark-escrow`, `paidmark-deposit-box` |
| Euros on the invoice | EURC one to one, or USDC and XLM at the Reflector rate, compared with Chainlink and RedStone | `paidmark-fx-guard` |
| An income without the clients behind it | Groth16 proof checked with the BN254 pairing functions, Poseidon hash tree kept by the contract | `paidmark-income` |

## What is live and what is a demo convenience

Every contract call, quote, passkey check and payment runs on **Stellar Testnet (Protocol 30)** against the contracts in `deployments/testnet.json`. Nothing is on Mainnet, and there was no external audit.

- **The invoice on the locked-work page was paid in advance** with test money, so you can start at the approval. The account that paid it becomes yours with your first touch; after that only your key can approve.
- **The studio in the demo is a program.** It delivers a few seconds after a payment, always seals 50%, and lets you play its arbiter.
- **A demo client** with a key on the server pays for visitors who have no biometric device. Its buttons say so.
- **The server keeps the locked file and its key** until the approval, so whoever runs it could read a file. It cannot exchange one, because the hashes on the ledger would not fit. A studio can also keep the key in its own browser; then it has to come back to hand it over.
- **The sample income** belongs to the demo studio, and its secret is public, so every visitor can try the proof. With your own paid invoices the secret is made in your browser and stays there.
- **The keys of the proof system** come from a public ceremony and two contributions on top of it, one on my computer and one on a fresh GitHub Actions machine. I started both, so that is enough for test money and would not be for real money: whoever kept the secrets of all contributions could make false proofs.
- **A file that opens as promised but is poor work** needs a dispute before the approval. The contract can compare bytes, it cannot judge a design.

| Contract on Testnet | Address |
| --- | --- |
| Escrow | [`CDOQYXNUV674DHCFI4KEMK7EGG34Q2XNCBEPJNIFOQOSINLPJKUGC5HN`](https://stellar.expert/explorer/testnet/contract/CDOQYXNUV674DHCFI4KEMK7EGG34Q2XNCBEPJNIFOQOSINLPJKUGC5HN) |
| Passkey account factory | [`CAWD3MWNUD5ZRJHCLFCUKNDZUT7J27SK6D7HOGBNEH7SMPE76PZ3WFQ5`](https://stellar.expert/explorer/testnet/contract/CAWD3MWNUD5ZRJHCLFCUKNDZUT7J27SK6D7HOGBNEH7SMPE76PZ3WFQ5) |
| Exchange-rate guard | [`CBL772732XCM6H7CMCLSEIYKJUKYCQROPOJWQU4KIAWC3WRHQDTTRHHW`](https://stellar.expert/explorer/testnet/contract/CBL772732XCM6H7CMCLSEIYKJUKYCQROPOJWQU4KIAWC3WRHQDTTRHHW) |
| Income proofs | [`CD32KXPPLNP5EVUYWN5N556JER76UGIHNKBGLD2VLQTNI26IO5PG5DT2`](https://stellar.expert/explorer/testnet/contract/CD32KXPPLNP5EVUYWN5N556JER76UGIHNKBGLD2VLQTNI26IO5PG5DT2) |

More transactions: [invoice in euros paid in USDC at one address](https://stellar.expert/explorer/testnet/tx/add46e892b868ae3bca26e9e7c4b48cab8dade11ac5ed88086da8e491bca63d9), [the same kind paid with exactly 2 EURC](https://stellar.expert/explorer/testnet/tx/7b7b96359b1ff074df32fea49d68d7b6b2ad4f8aac9fbc365f80933e463cabb7), [paid from a bank](https://stellar.expert/explorer/testnet/tx/0e264670c3507b1f2d2243bc7f7d67908a1e15c970bc5ff52274fc883d1a31af), [a plain wallet transfer, matched to its invoice by its address](https://stellar.expert/explorer/testnet/tx/fe2ff8e7ea03c813666a489ee65b8a2bb5d60bf358a1f79b449e78ece06b26c8). All 36 proofs: [evidence](docs/TECHNICAL.md#proof-transactions).

## How to run

**Without a copy of the code**, with Node 22 or newer:

```bash
npx -y https://paidmark.onrender.com/paidmark.tgz try
```

![A terminal: a file is sold for 19.53 XLM, a false claim is refused by the contract, and a second seller who hides a broken piece loses the sale, with all money back to the client.](docs/images/paidmark-try.webp)

*A real run on Stellar Testnet. It took 51 seconds and is shown faster.*

**The whole app.** Requirements: Node 22+, pnpm 10, and for contracts Rust with the `wasm32v1-none` target plus `stellar` CLI 30.

```bash
pnpm install
pnpm build          # SDK, CLI, API, web app and recovery/paidmark-refund-exit.html
pnpm start          # http://localhost:8788 (API + web app, live Testnet)
```

`pnpm start` reads `deployments/testnet.json` and works without any secrets. Every environment variable is optional; [`.env.example`](.env.example) lists them all with their meaning. If `.env` is missing, the API generates an ephemeral sponsor and relayer, funds them with Friendbot, and logs only their public keys. It then locks a first piece of work on Testnet for the front page, which takes about a minute; the terminal says when it is there.

**Check the claims yourself.** [paidmark.onrender.com/?view=check](https://paidmark.onrender.com/?view=check) asks public Stellar servers about every recorded transaction and hashes the code of the six contracts; Paidmark's server supplies the list, not the answers. On the command line:

```bash
pnpm paidmark proofs              # 100 recorded transactions, each compared with its description
pnpm paidmark verify-deployment   # hashes the code that runs on the ledger
pnpm paidmark audit               # recomputes every invoice and compares the sum with the money held
```

`node scripts/build-contracts.mjs` builds the six contracts from the recorded source in the official Stellar CLI image and gets the bytes that run on the ledger ([SEP-58](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0058.md)). CI does that on every push, and a [daily job](.github/workflows/ledger.yml) runs all three commands.

Tests: `pnpm test` (949 TypeScript), `cargo test --workspace` (244 Rust), `pnpm test:e2e` (30 checks against live Testnet). I also broke the escrow on purpose, in 284 ways that could matter, and the tests caught 279; the five others change nothing that can be reached. Six rules, among them that a rate outside the agreed band is refused, whatever two 64-bit prices come in, are proven with Kani ([both in the audit report](AUDIT_REPORT.md)). Docker and all other commands: [technical reference](docs/TECHNICAL.md#how-to-run).

### Sell a file on your own website

```html
<script src="https://paidmark.onrender.com/embed/paidmark-button.js" data-invoice="1040" data-locked="secret-from-the-pay-link" async></script>
```

One tag shows the blurred file and its price on any page. In React it is one file to copy, [`PaidmarkCheckout.tsx`](apps/web/src/components/PaidmarkCheckout.tsx); the studio page writes either of them for your invoice and shows it at work. Paying and opening happen on Paidmark's page, so the shop never handles money or keys. [Try the example shop](https://paidmark.onrender.com/example/shop); its source is the single file [`examples/locked-sale.html`](examples/locked-sale.html). To sell the same file many times, [`examples/sell-file.mjs`](examples/sell-file.mjs) makes one invoice per buyer and locks the file with a new key each time, so a key that is public after one sale opens nobody else's copy.

### Connect your own server

```bash
node examples/create-invoice.mjs https://your-studio.example/webhooks   # prints the pay link and the signing secret
SIGNING_SECRET=whsec_... node examples/webhook-receiver.mjs              # hands over a file for each paid milestone
```

Both are short files without dependencies, and the test suite runs them against the API. The events are read from the contract, so an outage on either side loses nothing: [webhooks](docs/TECHNICAL.md#webhooks).

## Limits

| Area | Limit |
| --- | --- |
| Contracts | Testnet only, no external audit. Admin and arbiter keys are single keys. |
| Files | 8 MB each. Parts to open before paying: PNG, JPEG and WebP pictures, PDF, sound, film, text and code, Word, PowerPoint, Excel and ZIP. The server cuts them again and compares; it cannot do that for PDF, sound and film, and the page says so. Other files get a preview that the studio adds. |
| E-invoices | Read from UBL and CII, also inside a PDF. Paidmark does not check whether a document meets the tax rules of any country. |
| EURC | Testnet EURC has no market, so the demo pays from a stock filled at Circle's faucet. When it is empty, the payment goes on in USDC, which the same invoice accepts. |
| Demo money | At most 50 EUR (55 USD) per invoice; larger ones need your own Testnet funds. |
| Exchange rate | A payment more than 1.5% away from the recorded quote is refused until the seller refreshes it. With only one price source, invoices above 1,000 USD are refused. The age of every price is on the [stats page](https://paidmark.onrender.com/?view=stats). |
| Income proofs | The last 32 payments of one account. The number of payers is a number of accounts, not of people: it makes paying yourself in circles harder, not impossible. The crowd you hide in is as large as the number of accounts that have counted an income here. |
| Recovery | The way back into an account is a file that only its owner has, and it takes 2 days. Whoever loses both the device and the file loses the account. Choosing the server's helper instead means trusting its operator. |
| Transfers to `W...` | A plain transfer to the shared address needs the escrow arbiter to match it, within 7 days. The checkout therefore shows the payer's own address, which needs nobody. |
| Exchanges | Not tried. A sender that only supports `G...` addresses cannot pay a contract address. |
| Arbitration | No service comes with it. The two sides name a person, or rely on the split and the deadline. |
| Passkeys | Need `localhost` or an https domain. Elsewhere the app offers a key kept in the browser. |

More detail and the threat model: [`SECURITY.md`](SECURITY.md).

## What comes next

1. **A standard for locked files.** The seal, the pieces and the proof of a bad piece need nothing from Paidmark. I want to write them down as a proposal for a Stellar standard, so that a file locked in one shop opens in any wallet.
2. **"Send locked" where the work already is.** I want a button in design tools and file storage, so that a studio delivers without leaving the tool it works in.
3. **Payers with a name.** An income proof counts accounts, and one person can have two. Companies can already show on Stellar that a domain is theirs ([SEP-1](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0001.md)). I want the proof to count those payers separately, still without naming them.

## Documentation

- [`docs/TECHNICAL.md`](docs/TECHNICAL.md): checkout, escrow, API, CLI, contracts, proofs, cost of every step
- [`ARCHITECTURE.md`](ARCHITECTURE.md), [`SECURITY.md`](SECURITY.md), [`AUDIT_REPORT.md`](AUDIT_REPORT.md)
- [`DIFFICULTIES.md`](DIFFICULTIES.md): engineering problems I hit on Testnet and how they were fixed
- [Live stats](https://paidmark.onrender.com/?view=stats), [showcase invoice](https://paidmark.onrender.com/?invoice=1084), [offline refund page](https://paidmark.onrender.com/recovery)

License: MIT.

## Development timeline

All of Paidmark was built during the hackathon. The deployer account's [first Testnet transaction](https://stellar.expert/explorer/testnet/tx/7dd0fd63c153a886f5481ba3d6246b73e9a071c8b3be0f78081cb0654dab9460) is from 22 December 2026, 12:31 UTC. I worked locally that day and pushed the result as the first commit in the evening, which is why it is large; the commits after it show each later step.

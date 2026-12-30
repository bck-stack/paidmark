import { TESTNET } from "@paidmark/sdk";
import type { Request } from "express";
import type { HealthInfo } from "./types.js";
import type { WebhookHub } from "./webhooks.js";

/**
 * Agent and integrator discovery: `GET /llms.txt` (plain text) and
 * `GET /.well-known/paidmark.json` (JSON). Both are built per request from the
 * live origin, the deployed contracts and the recorded proof transactions.
 */
export const TELEGRAM_BOT_HANDLE = "@paidmark_bot";
export const TELEGRAM_BOT_URL = "https://t.me/paidmark_bot";
export const REPOSITORY_URL = "https://github.com/bck-stack/paidmark";

export interface DiscoveryProof {
  step: number;
  title: string;
  txHash: string;
}

/** A recorded showcase invoice (deployments/testnet.json `invoices`). */
export interface DiscoveryInvoice {
  invoiceId: number;
  reference: string;
  expectedStatus: string;
  payAsset?: string;
}

const HOST_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?(?::\d{1,5})?$/;

/**
 * Public origin of the request. `req.protocol` already honours
 * `X-Forwarded-Proto` through `trust proxy`; Render hosts (`*.onrender.com`)
 * are always https. Host names that are not plain `host[:port]` fall back to
 * the local default so a forged Host header cannot inject text.
 */
export function requestOrigin(req: Request): string {
  const rawHost = req.get("x-forwarded-host")?.split(",")[0]?.trim() || req.get("host") || "";
  const host = HOST_RE.test(rawHost) ? rawHost.toLowerCase() : "127.0.0.1:8788";
  const forwarded = req.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  const hostname = host.replace(/:\d+$/, "");
  const https = forwarded === "https" || req.protocol === "https" || hostname.endsWith(".onrender.com");
  return `${https ? "https" : "http"}://${host}`;
}

export const API_ROUTES: { method: "GET" | "POST"; path: string; description: string }[] = [
  { method: "GET", path: "/api/health", description: "Network, sponsor and contract ids" },
  { method: "GET", path: "/api/state", description: "Live ledger, Reflector FX health, escrow stats and invoices (15 s stale-while-revalidate cache, X-Paidmark-Cache header, ?fresh=1 bypasses)" },
  { method: "GET", path: "/api/invoices", description: "Invoice list from the same cached snapshot" },
  { method: "GET", path: "/api/invoices/:id", description: "One invoice with milestone receipts and a live quote" },
  { method: "GET", path: "/api/books", description: "Paid invoices with their milestone receipts and transactions, 100 invoice numbers at a time (`limit` up to 200); pass `next` back as `after` for more" },
  { method: "GET", path: "/api/invoices/:id/receipt", description: "Canonical receipt JSON and its SHA-256 fingerprint" },
  { method: "GET", path: "/api/quote?currency=EUR&amount=250&pay=XLM", description: "Live paidmark-fx-guard quote" },
  { method: "GET", path: "/api/stats", description: "Cumulative on-chain totals, SHA-256 snapshot and heartbeat log" },
  { method: "POST", path: "/api/stats/check", description: "One read-only live heartbeat run (0 XLM)" },
  { method: "POST", path: "/api/self-test", description: "5 read-only contract simulations (0 XLM)" },
  { method: "POST", path: "/api/passkey/deploy", description: "Deploy a passkey smart account through the factory (fee-bumped)" },
  { method: "POST", path: "/api/passkey/verify", description: "Verify a WebAuthn assertion on-chain (simulation)" },
  { method: "GET", path: "/api/passkey/:accountId", description: "Active credential id, pinned RP ID hash, CAP-71 recovery guardian and a new key that waits to take over" },
  { method: "POST", path: "/api/passkey/recover", description: "CAP-71 guardian recovery: propose_recovery via delegate_auth. The new key waits for the time the account was opened with" },
  { method: "POST", path: "/api/passkey/recover/finish", description: "Body { accountId }: permissionless finish_recovery once that time is over; same C... address" },
  { method: "POST", path: "/api/passkey/recover/cancel/prepare", description: "Body { accountId }: challenge for cancel_recovery, with which the current passkey stops a proposed key" },
  { method: "POST", path: "/api/passkey/recover/cancel/submit", description: "Submit the signed cancel_recovery" },
  { method: "POST", path: "/api/invoices/create", description: "Create an FX-locked milestone invoice with the demo relayer as creator (returns a one-time cancelCode). alsoAccept lets the client choose between tokens (a euro invoice takes EURC and USDC); arbiter, decisionHours and undecidedBps say how a dispute ends; webhookUrl sends every step of the invoice to your server and returns its signing secret" },
  { method: "POST", path: "/api/price-tags/buy", description: "Create an invoice from a price tag the seller signed (SEP-53). The price, the payee and the webhook come from the tag, whose hash becomes the invoice's document hash on the ledger; the answer holds no code or secret of the seller. For a shop page in the buyer's browser" },
  { method: "GET", path: "/api/demo/price-tag", description: "The signed price tag of the example shop" },
  { method: "POST", path: "/api/invoices/prepare-create", description: "Passkey seller identity: create_invoice challenge with creatorAccount (the studio's C... passkey account) as on-chain creator" },
  { method: "POST", path: "/api/invoices/submit-create", description: "Submit the creator-signed create_invoice ({ prepareId, ...assertion }), fee-bumped, 0 XLM for the seller" },
  { method: "POST", path: "/api/invoices/:id/prepare-cancel", description: "cancel_invoice challenge for an open invoice whose creator is a passkey account" },
  { method: "POST", path: "/api/invoices/:id/submit-cancel", description: "Submit the creator-signed cancel_invoice, fee-bumped: refunds unreleased escrow to the payer" },
  { method: "POST", path: "/api/invoices/:id/prepare-requote", description: "requote_invoice challenge for an unpaid invoice whose creator is a passkey account" },
  { method: "POST", path: "/api/invoices/:id/submit-requote", description: "Submit the creator-signed requote_invoice, fee-bumped: the live quote replaces the creation quote" },
  { method: "POST", path: "/api/invoices/:id/requote", description: "requote_invoice for an unpaid relayer-created invoice; needs its cancelCode (403 InvalidCancelCode otherwise)" },
  { method: "POST", path: "/api/invoices/:id/fund-demo", description: "Fund an invoice from the server-held demo passkey; capped at 50 EUR (55 USD), above it 400 DemoAmountLimitExceeded" },
  { method: "POST", path: "/api/invoices/:id/fund/prepare", description: "Challenge for a payer passkey to sign; the sponsor only tops the passkey up for invoices up to 50 EUR (55 USD)" },
  { method: "POST", path: "/api/invoices/:id/fund/warm", description: "Moves the demo payer's test funds before the payment is pressed" },
  { method: "POST", path: "/api/invoices/:id/fund/submit", description: "Submit the signed funding" },
  { method: "POST", path: "/api/invoices/:id/release/prepare", description: "Challenge for the client who paid (passkey or classic wallet) to sign. Body { milestoneIndex, confirmHash? }: for a locked file the approval sets the money aside, and confirmHash is the SHA-256 of a secret that lets the client's device end the check" },
  { method: "POST", path: "/api/invoices/:id/release/submit", description: "Submit the signed milestone release" },
  { method: "POST", path: "/api/invoices/:id/release", description: "Demo milestone release" },
  { method: "POST", path: "/api/invoices/:id/refund", description: "Simulate or execute refund_expired" },
  { method: "POST", path: "/api/invoices/:id/cancel", description: "Creator-authorized cancel_invoice: refunds unreleased escrow to the payer; needs the invoice's cancelCode from /api/invoices/create (403 InvalidCancelCode otherwise)" },
  { method: "GET", path: "/api/invoices/:id/deposit-box?payer=G...", description: "Deposit address of this invoice for one payer (deposit_box): any wallet can pay it with a plain transfer, no memo; returns the balance, the live amount due and whether it can fund the invoice, for every token the invoice accepts; the checkout page watches this address and locks the payment by itself" },
  { method: "POST", path: "/api/invoices/:id/fund-from-box", description: "Locks a deposit box into its invoice (fund_from_box, no signature needed); { mode: already-sent, payer } or { mode: demo-wallet }, which first sends the live quote from the Testnet demo wallet (up to 50 EUR / 55 USD). Anything above the amount due goes back to the payer right away and is reported as returned" },
  { method: "POST", path: "/api/invoices/:id/refund-box", description: "Returns a deposit box to its payer once the invoice cannot be paid any more (refund_box, no signature needed)" },
  { method: "POST", path: "/api/invoices/:id/reconcile", description: "Arbiter-signed reconcile of a plain SAC transfer to the shared W... address, after its transfer event is verified (tx hash passed as tx_ref, usable once)" },
  { method: "POST", path: "/api/invoices/:id/milestones/:idx/deliver/prepare", description: "Body { fileHash, keyHash?, piecesRoot? }: challenge for the lead contractor passkey. mark_milestone_delivered puts the hash of the delivery slip, the hash of the key and the root of the file's pieces on the ledger and starts a 7-day review window; one milestone is under review at a time" },
  { method: "POST", path: "/api/invoices/:id/milestones/:idx/dispute/prepare", description: "Challenge for the payer (passkey or classic wallet): dispute_milestone inside the review window" },
  { method: "POST", path: "/api/invoices/:id/milestones/:idx/resolve/prepare", description: "Body { payStudio }: challenge for the arbiter that the invoice names. resolve_dispute pays the milestone out or returns everything still held to the client. Submit to /milestones/submit" },
  { method: "POST", path: "/api/invoices/:id/milestones/:idx/seal/prepare", description: "Body { side: client | studio, seal }: challenge for seal_offer, the hash of a split nobody can read yet. null withdraws it." },
  { method: "POST", path: "/api/invoices/:id/milestones/:idx/open-offers", description: "Body { side, studioBps, salt }: hands over the number behind a sealed offer. With both numbers here one transaction (open_offers) opens them together; when the client gives at least what the studio takes, the milestone is settled halfway" },
  { method: "POST", path: "/api/invoices/:id/milestones/:idx/offer/prepare", description: "Body { side: client | studio, studioBps }: challenge for offer_split. When both sides name the same part the contract splits the milestone at once; studioBps null takes the offer back. Submit to /milestones/submit" },
  { method: "POST", path: "/api/invoices/:id/settle-dispute", description: "Permissionless settle_lapsed_dispute once a dispute is past the deadline of its invoice: the disputed milestone is split the way the invoice says" },
  { method: "POST", path: "/api/invoices/:id/milestones/submit", description: "Submit a signed deliver, dispute, resolve or offer" },
  { method: "POST", path: "/api/invoices/:id/milestones/:idx/claim", description: "Permissionless once the review window passed without a dispute: pays an unlocked delivery (claim_milestone_after_review), or puts the key of a locked file on the ledger (open_delivery), after which the payout follows in an hour" },
  { method: "POST", path: "/api/invoices/:id/refund-unallocated", description: "Arbiter-signed refund_unallocated_deposit of a verified W... transfer that no invoice holds (unreconcilable or overpaid), back to its sender; single-use tx_ref, never touches a funded invoice" },
  { method: "GET", path: "/api/seller-check?account=G...|C...&domain=studio.example", description: "Whether the website lists the account in its stellar.toml (SEP-1 ACCOUNTS): verified, mismatch, unreachable or none. Without a domain, the account's own home_domain is used" },
  { method: "POST", path: "/api/invoices/:id/autopay/prepare", description: "One transfer of a fixed amount from a C... passkey account to this invoice's deposit address, to be signed before the money is there" },
  { method: "POST", path: "/api/invoices/:id/autopay/submit", description: "Store the signed transfer; it is sent and the invoice is funded when the account holds the amount (valid for one day)" },
  { method: "GET", path: "/api/invoices/:id/autopay?payer=C...", description: "State of that order: waiting, paid, failed, expired or closed" },
  { method: "POST", path: "/api/invoices/:id/claim-held-share", description: "Permissionless claim_held_share: pays a split recipient the share it could not receive at release (for example a missing trustline)" },
  { method: "GET", path: "/api/anchor/info", description: "SDF Test Anchor (testanchor.stellar.org): live stellar.toml SEP-45 endpoint and SEP-24 USDC limits" },
  { method: "POST", path: "/api/anchor/sep45/challenge", description: "SEP-45 challenge for a C... passkey account: validated entries and the 32-byte payload its passkey signs" },
  { method: "POST", path: "/api/anchor/sep45/token", description: "Attach the passkey assertion and exchange the SEP-45 entries for the anchor's JWT (returned to the caller only)" },
  { method: "POST", path: "/api/anchor/sep24/interactive", description: "Start a SEP-24 interactive USDC deposit or withdrawal with a SEP-45 JWT" },
  { method: "POST", path: "/api/anchor/sep24/transaction", description: "State of one SEP-24 transfer at the anchor" },
  { method: "POST", path: "/api/anchor/cashout/prepare", description: "Challenge for the USDC transfer that a withdrawal waits for" },
  { method: "POST", path: "/api/anchor/cashout/submit", description: "Submit that signed transfer, fee-bumped" },
  { method: "GET", path: "/api/cctp/config", description: "Circle CCTP V2 on Stellar Testnet (domain 27): contracts, live reachability, forwarder bytes32" },
  { method: "GET", path: "/api/cctp/attestation/:domain/:txHash", description: "Circle sandbox attestation for a source-chain burn, with the raw message decoded (forwardRecipient from hook data)" },
  { method: "POST", path: "/api/cctp/receive", description: "Relay CctpForwarder.mint_and_forward(message, attestation), fee-bumped: USDC lands in the buyer's C... passkey account" },
  { method: "POST", path: "/api/cctp/return/prepare", description: "Challenge for returning USDC from the buyer's C... passkey account back to a Base or Ethereum address via Circle CCTP V2 deposit_for_burn" },
  { method: "POST", path: "/api/cctp/return/submit", description: "Submit that buyer-signed CCTP V2 deposit_for_burn return transfer, fee-bumped" },
  { method: "GET", path: "/embed/paidmark-button.js", description: "0-dependency Pay with Paidmark button: <script src=.../embed/paidmark-button.js data-invoice=ID></script>. With data-locked it becomes a card that shows the locked file and follows the sale" },
  { method: "GET", path: "/embed/locked/:id", description: "State of one sale for that card on any website: unpaid, working, locked, open or ended, the amount, and with the pass of the client's link in x-paidmark-link the blurred preview" },
  { method: "GET", path: "/example/shop", description: "A one-page shop that sells a locked file with that card (examples/locked-sale.html)" },
  { method: "GET", path: "/api/invoices/:id/notifications", description: "What the studio's server has been told about the invoice: events, tries, last answer, next try" },
  { method: "POST", path: "/api/invoices/:id/notifications/retry", description: "Send the waiting events again now" },
  { method: "POST", path: "/api/invoices/:id/milestones/:idx/parcel", description: "The sealed file of a delivered milestone (application/octet-stream, packParcel in @paidmark/sdk). Accepted only when the hash of its slip is on the ledger. With its key here, every piece and the samples are checked too" },
  { method: "GET", path: "/api/invoices/:id/parcels", description: "What was delivered. With the pass of the client's link in x-paidmark-link (linkPass in the SDK): the slip, the preview and the samples opened so far" },
  { method: "POST", path: "/api/invoices/:id/milestones/:idx/parcel/samples", description: "Body { sample }: opens one sample of a locked file before paying: a square of a picture, a page, a stretch of text, sound or film. At most five per delivery and never more than half of its pages, clips or files; the choice is permanent. The answer carries the keys of its pieces, and the client's browser checks them against the root on the ledger" },
  { method: "POST", path: "/api/invoices/:id/milestones/:idx/parcel/sample-keys", description: "Body { sample, keys }: the answer of a studio that keeps the key on its own device" },
  { method: "GET", path: "/api/invoices/:id/milestones/:idx/parcel/sealed", description: "The sealed file, also before the payment. The key that opens it goes on the ledger after the approval (get_milestone_review, file_key)" },
  { method: "GET", path: "/api/invoices/:id/milestones/:idx/parcel/leaves", description: "The hashes of all its pieces, sealed and plain. Their root is on the ledger" },
  { method: "GET", path: "/api/invoices/:id/milestones/:idx/parcel/key", description: "The key, as soon as the contract has set money aside for the studio. Only with the client's link" },
  { method: "POST", path: "/api/invoices/:id/milestones/:idx/parcel/key", description: "Body { keyHex }: a studio that kept the key hands it over after the approval" },
  { method: "POST", path: "/api/invoices/:id/milestones/:idx/settle", description: "Body { secret? }: settle_delivery pays for an opened file. The client's device sends its secret after it checked every piece; without it the payout waits an hour" },
  { method: "POST", path: "/api/invoices/:id/milestones/:idx/bad-piece", description: "Body { piece, sealed, plainHash, path }: prove_bad_piece. One piece that does not hold what its hash promised sends the money of the milestone back to the client" },
  { method: "POST", path: "/api/ready", description: "Body { rpId, kind? }: lends a visitor an invoice that is already paid and delivered, for 15 minutes; null while every one is taken" },
  { method: "POST", path: "/api/ready/:id/take", description: "Body { ticket, credentialIdHex, publicKeyHex65 }: puts the visitor's passkey on the account that paid that invoice (rotate_passkey)" },
  { method: "GET", path: "/api/income", description: "The income contract and how many earners share its tree" },
  { method: "GET", path: "/api/income/accounts/:account", description: "Paid invoices of this account that are not counted yet, and the owner it counts for" },
  { method: "POST", path: "/api/income/accounts/:account/prepare", description: "Body { owner, invoices }: challenge for paidmark-income.add, signed by the account that was paid" },
  { method: "POST", path: "/api/income/submit", description: "Submit the signed add, fee-bumped" },
  { method: "GET", path: "/api/income/openings/:owner", description: "What a browser needs to make a proof: the root, the path in the tree and the last 32 payments" },
  { method: "POST", path: "/api/income/statements", description: "Body { minUsdE7, since, minPayers, purposeHex, nullifier, root, proof }: prove. The contract checks the zero-knowledge proof and keeps the statement; 422 with its reason when it refuses" },
  { method: "POST", path: "/api/income/check", description: "The same check without writing anything" },
  { method: "GET", path: "/api/income/statements/:id", description: "One statement: at least this much since that day from at least so many accounts, and the hash of the words that say who it is for" },
  { method: "POST", path: "/api/invoices/:id/studio", description: "Body { online }: switch the demo studio's server of a demo invoice off or on" },
  { method: "POST", path: "/api/invoices/:id/studio/deliver", description: "Demo studio only: deliver the next milestone now, signed by the demo contractor's passkey" },
  { method: "POST", path: "/api/invoices/:id/studio/arbitrate", description: "Demo studio only: body { milestoneIndex, payStudio }, the demo arbiter decides a dispute. payStudio false returns everything still held to the client" },
  { method: "GET", path: "/api/audit", description: "Every invoice recomputed from its receipts, and their sum compared with the escrow's balance" },
  { method: "GET", path: "/api/webhooks/events", description: "Latest 50 signed webhook events, key fingerprint and header name" },
  { method: "POST", path: "/api/webhooks/verify", description: "Body { payloadJson, signatureHeader } returns { valid }" },
  { method: "POST", path: "/api/webhooks/test", description: "Emit a synthetic signed invoice.funded event (no transaction)" },
  { method: "POST", path: "/api/telegram/webhook", description: "Telegram bot updates: commands and callback_query buttons, HTML cards with Mini App buttons (the bot signs nothing)" },
  { method: "GET", path: "/api/telegram/status", description: "Telegram bot status: Mini App and callback query support, menu button URL and deep links" },
  { method: "GET", path: "/recovery", description: "Offline refund exit HTML (0 CDNs, default-src 'none')" },
  { method: "GET", path: "/llms.txt", description: "This guide as plain text" },
  { method: "GET", path: "/.well-known/stellar.toml", description: "SEP-1 file that vouches for the demo relayer account" },
  { method: "GET", path: "/.well-known/paidmark.json", description: "This guide as JSON" },
];

export const CLI_COMMANDS = [
  "npx -y https://paidmark.onrender.com/paidmark.tgz try [file]",
  "paidmark status",
  "paidmark quote --currency EUR --amount 250 --pay XLM",
  "paidmark address <invoiceId>",
  "paidmark invoice <invoiceId>",
  "paidmark verify-passkey",
  "paidmark proofs",
  "paidmark verify-deployment",
  "paidmark audit",
  "paidmark rescue <recoveryFile> [--to <address>]",
];

export function discoveryDocument(origin: string, health: HealthInfo, proofs: DiscoveryProof[], webhooks: WebhookHub, invoices: DiscoveryInvoice[] = []) {
  const c = health.contracts;
  const usdc = invoices.find((i) => i.payAsset === "USDC");
  return {
    name: "Paidmark",
    description:
      "Your client pays. The file opens. Invoices in euros or dollars with milestone escrow on Stellar: the finished file is delivered locked, the approval sets the money aside and puts the key on the ledger, and one broken piece proven to the contract brings the money back. The payee can later prove an income without naming a client. Clients sign with a passkey, pay EURC one to one or another token at a locked Reflector rate, send to a W... address without a memo, and pay no network fee.",
    version: "paidmark-discovery-v1",
    origin,
    network: { name: "stellar-testnet", protocolVersion: health.protocolVersion, passphrase: "Test SDF Network ; September 2015" },
    links: {
      app: `${origin}/`,
      lockedWork: `${origin}/?view=work`,
      incomeProof: `${origin}/?view=income`,
      checkEveryClaim: `${origin}/?view=check`,
      exampleShop: `${origin}/example/shop`,
      checkout: `${origin}/?invoice=1003`,
      ...(usdc ? { usdcCheckout: `${origin}/?invoice=${usdc.invoiceId}` } : {}),
      receipt: `${origin}/?receipt=1001`,
      stats: `${origin}/?view=stats`,
      recovery: `${origin}/recovery`,
      llmsTxt: `${origin}/llms.txt`,
      wellKnown: `${origin}/.well-known/paidmark.json`,
      repository: REPOSITORY_URL,
    },
    contracts: {
      "paidmark-fx-guard": c.fxGuard,
      "paidmark-account-factory": c.accountFactory,
      "paidmark-escrow": c.escrow,
      ...(c.income ? { "paidmark-income": c.income } : {}),
      "paidmark-passkey-account": { wasmHash: c.passkeyAccountWasmHash, note: "deployed per user by paidmark-account-factory" },
      reflectorOracle: c.reflectorOracle,
      nativeXlmSac: c.nativeXlmSac,
      usdcSac: c.usdcSac,
      eurcSac: TESTNET.eurcSac,
    },
    api: {
      base: `${origin}/api`,
      routes: API_ROUTES.map((r) => ({ ...r, url: `${origin}${r.path}` })),
    },
    webhooks: {
      ...webhooks.describe(),
      subscribe: "Add webhookUrl (https) to POST /api/invoices/create or /api/invoices/submit-create. The answer carries webhook.signingSecret, once.",
      delivery: "At least once and in order per invoice, read from the escrow's ledger events, repeated until a 2xx answer, after 72 hours once a day for 30 days. Drop repeats by event id. After more than about 7 days without the API, invoice.caught_up carries the state of the invoice in place of the steps the RPC no longer has.",
      events: `${origin}/api/webhooks/events`,
      verify: `${origin}/api/webhooks/verify`,
      test: `${origin}/api/webhooks/test`,
      payloadShape: { id: "evt_<24 hex>", type: "invoice.funded", created: "<unix seconds>", livemode: false, network: "stellar-testnet", test: false, data: { invoiceId: 1003, summary: "..." } },
    },
    telegram: {
      handle: TELEGRAM_BOT_HANDLE,
      url: TELEGRAM_BOT_URL,
      commands: ["/start", "/help", "/quote", "/invoice", "/watch", "/stop", "/stats", "/proofs"],
      callbacks: ["cb:quote:<amount>:<EUR|USD>:<XLM|USDC|EURC>", "cb:invoice:<id>", "cb:stats", "cb:proofs", "cb:help"],
      parseMode: "HTML",
      spendsXlm: 0,
      status: `${origin}/api/telegram/status`,
      miniApp: {
        menuButtonUrl: `${origin}/?tg=1`,
        checkout: `${origin}/?invoice=1003&tg=1`,
        receipt: `${origin}/?receipt=1001&tg=1`,
        stats: `${origin}/?view=stats&tg=1`,
        invoiceTab: `${origin}/?tg=1&tab=invoice`,
        proofLedger: `${origin}/?tg=1&tab=audit`,
        tabs: ["passkey", "invoice", "escrow", "audit"],
        externalScripts: 0,
      },
    },
    cli: { package: "@paidmark/cli", commands: CLI_COMMANDS },
    showcaseInvoices: invoices.map((i) => ({ invoiceId: i.invoiceId, reference: i.reference, status: i.expectedStatus, settlement: i.payAsset ?? "XLM", checkout: `${origin}/?invoice=${i.invoiceId}` })),
    sellerIdentity: {
      passkeyCreator: "POST /api/invoices/prepare-create with creatorAccount (C... passkey account), then POST /api/invoices/submit-create; cancel with POST /api/invoices/:id/prepare-cancel and submit-cancel, take a new rate with prepare-requote and submit-requote",
      relayerQuickDemo: "POST /api/invoices/create: the demo relayer is the creator and the response carries a one-time HMAC cancelCode",
      feesPaidBySeller: "0 XLM (FeeBumpTransaction)",
    },
    proofs: proofs.map((p) => ({ step: p.step, title: p.title, txHash: p.txHash, explorerUrl: `https://stellar.expert/explorer/testnet/tx/${p.txHash}` })),
  };
}

export type DiscoveryDocument = ReturnType<typeof discoveryDocument>;

export function llmsTxt(doc: DiscoveryDocument): string {
  const c = doc.contracts;
  const w = doc.webhooks;
  const lines = [
    "# Paidmark",
    "",
    `> ${doc.description}`,
    "",
    `Origin: ${doc.origin}`,
    `Network: Stellar Testnet, Protocol ${doc.network.protocolVersion}. Testnet assets have no monetary value.`,
    `JSON version of this file: ${doc.links.wellKnown}`,
    "",
    "## Links",
    "",
    `- App: ${doc.links.app}`,
    `- Finished work, locked until it is paid (start here): ${doc.links.lockedWork}`,
    `- Prove an income without showing who paid: ${doc.links.incomeProof}`,
    `- Check every recorded transaction in your own browser: ${doc.links.checkEveryClaim}`,
    `- Example shop that sells a locked file: ${doc.links.exampleShop}`,
    `- Client checkout (invoice #1003): ${doc.links.checkout}`,
    ...("usdcCheckout" in doc.links && doc.links.usdcCheckout ? [`- Client checkout (USDC showcase invoice): ${doc.links.usdcCheckout}`] : []),
    `- Frozen receipt (invoice #1001): ${doc.links.receipt}`,
    `- Live stats and SHA-256 heartbeat: ${doc.links.stats}`,
    `- Offline refund exit: ${doc.links.recovery}`,
    `- Telegram bot ${doc.telegram.handle}: ${doc.telegram.url}`,
    `- Source: ${doc.links.repository}`,
    "",
    "## Contracts (Stellar Testnet)",
    "",
    `- paidmark-fx-guard: ${c["paidmark-fx-guard"]}`,
    `- paidmark-account-factory: ${c["paidmark-account-factory"]}`,
    `- paidmark-escrow: ${c["paidmark-escrow"]}`,
    ...("paidmark-income" in c ? [`- paidmark-income: ${c["paidmark-income"]}`] : []),
    `- paidmark-passkey-account Wasm hash: ${c["paidmark-passkey-account"].wasmHash} (one account per user, via the factory)`,
    `- Reflector oracle: ${c.reflectorOracle}`,
    `- Native XLM SAC: ${c.nativeXlmSac}`,
    `- USDC SAC: ${c.usdcSac}`,
    `- EURC SAC: ${c.eurcSac} (EUR invoices, at face value)`,
    "",
    "## API",
    "",
    ...doc.api.routes.map((r) => `- ${r.method} ${r.url}: ${r.description}`),
    "",
    "## Seller identity",
    "",
    `- Passkey seller: ${doc.sellerIdentity.passkeyCreator}`,
    `- Quick demo: ${doc.sellerIdentity.relayerQuickDemo}`,
    `- Fees paid by the seller: ${doc.sellerIdentity.feesPaidBySeller}`,
    ...(doc.showcaseInvoices.length
      ? ["", "## Showcase invoices", "", ...doc.showcaseInvoices.map((i) => `- #${i.invoiceId} ${i.reference} (${i.settlement}, recorded ${i.status}): ${i.checkout}`)]
      : []),
    "",
    "## Signed webhooks",
    "",
    `- Algorithm: ${w.algorithm} over the raw UTF-8 payloadJson`,
    `- Header: ${w.header}: sha256=<hex>`,
    `- Key fingerprint: ${w.keyFingerprint} (${w.keySource} key; the secret is never published)`,
    `- Events: ${w.eventTypes.join(", ")}`,
    `- Subscribe: ${w.subscribe}`,
    `- Delivery: ${w.delivery}`,
    `- Recent events: GET ${w.events}`,
    `- Verify: POST ${w.verify} with { "payloadJson": "...", "signatureHeader": "sha256=..." }`,
    `- Test: POST ${w.test}`,
    "",
    "## Telegram bot",
    "",
    `- ${doc.telegram.handle} (${doc.telegram.url}), signs nothing, spends 0 XLM; /watch sends a message when work arrives or money moves`,
    `- Commands: ${doc.telegram.commands.join(" ")}`,
    `- Callback buttons: ${doc.telegram.callbacks.join(", ")} (same read-only handlers)`,
    `- Replies: ${doc.telegram.parseMode} cards with inline keyboards; payments, releases and passkey setup open the Mini App`,
    `- Mini App: ${doc.telegram.miniApp.menuButtonUrl} (self-hosted bridge, ${doc.telegram.miniApp.externalScripts} external scripts)`,
    `- Mini App deep links: checkout ${doc.telegram.miniApp.checkout}, receipt ${doc.telegram.miniApp.receipt}, stats ${doc.telegram.miniApp.stats}, proof ledger ${doc.telegram.miniApp.proofLedger}`,
    `- Tabs: ?tab=${doc.telegram.miniApp.tabs.join("|")}`,
    `- Status: GET ${doc.telegram.status}`,
    "",
    "## CLI",
    "",
    ...doc.cli.commands.map((cmd) => `- ${cmd}`),
    "",
    `## Testnet proof transactions (${doc.proofs.length})`,
    "",
    ...doc.proofs.map((p) => `${p.step}. ${p.txHash}: ${p.title}`),
    "",
  ];
  return lines.join("\n");
}

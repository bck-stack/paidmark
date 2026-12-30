import { readFileSync } from "node:fs";
import { setDefaultAutoSelectFamilyAttemptTimeout, type AddressInfo } from "node:net";
import { join } from "node:path";
import { PARCEL_FREE_SAMPLES, errorMessage, type Deployment } from "@paidmark/sdk";
import { Autopay } from "./autopay.js";
import { createApp, createStateCache, depositFundedEvent } from "./app.js";
import { DEMO_STUDIO, DeliveryEngine, deliverySecret, deliveryStoreFromEnv, readPublicText, scopedStore } from "./delivery.js";
import { DemoStudio, serveDemoStudio } from "./demo-studio.js";
import { DEMO_LINK_SECRET } from "./demo-work.js";
import { ReadyDesk } from "./ready-desk.js";
import { OfferDesk } from "./offer-desk.js";
import { ParcelDesk } from "./parcels.js";
import { REPO_ROOT, loadDotEnv } from "./env.js";
import { reportProcessErrors, reporterFromEnv, type ErrorReporter } from "./monitoring.js";
import { SellerDomains } from "./seller.js";
import { LiveService } from "./service.js";
import { TelegramBot, telegramConfigFromEnv, type TelegramOptions } from "./telegram.js";
import { HttpError } from "./types.js";
import { webhookHubFromEnv } from "./webhooks.js";

// Node gives each address of a host 250 ms to connect. A distant host that needs longer fails with
// a bare "fetch failed" when the container has no IPv6 route to fall back on.
setDefaultAutoSelectFamilyAttemptTimeout(2_500);

let startupReporter: ErrorReporter | undefined;

async function main(): Promise<void> {
  loadDotEnv();
  const reporter = reporterFromEnv(process.env);
  if (reporter) {
    reportProcessErrors(reporter);
    startupReporter = reporter;
  }
  const deploymentPath = process.env.PAIDMARK_DEPLOYMENTS ?? join(REPO_ROOT, "deployments", "testnet.json");
  const deployment = JSON.parse(readFileSync(deploymentPath, "utf8")) as Deployment;
  const service = new LiveService({
    deployment,
    sponsorSecret: process.env.PAIDMARK_SPONSOR_SECRET || undefined,
    channelSecret: process.env.PAIDMARK_CHANNEL_SECRET || undefined,
    arbiterSecret: process.env.PAIDMARK_ARBITER_SECRET || undefined,
    guardianSecret: process.env.PAIDMARK_GUARDIAN_SECRET || undefined,
    demoPayerAccount: process.env.PAIDMARK_DEMO_PAYER_ACCOUNT || undefined,
    demoPayerPasskeyB64: process.env.PAIDMARK_DEMO_PAYER_PASSKEY || undefined,
    externalPayerSecret: process.env.PAIDMARK_EXTERNAL_PAYER_SECRET || undefined,
    liveRunsPath: process.env.PAIDMARK_LIVE_RUNS ?? join(REPO_ROOT, "deployments", "live-runs.json"),
  });
  await service.init();
  const roles = service.roles();
  console.log(
    `[api] roles: fee sponsor ${roles.feeSponsor}, escrow arbiter ${roles.escrowArbiter}, recovery guardian ${roles.recoveryGuardian} (role separation ${roles.roleSeparation ? "on" : "OFF"})`,
  );
  // Warm the /api/state cache in the background; a failed first read only
  // means the first visitor waits for a live read instead.
  const stateCache = createStateCache(service);
  void stateCache.warm().then((ok) => {
    if (ok) console.log("[api] /api/state cache warmed");
  });
  void service.keepEurcReady();
  const webhooks = webhookHubFromEnv(process.env);
  for (const w of webhooks.warnings) console.warn(`[api] ${w}`);
  console.log(
    `[api] Signed webhooks: HMAC-SHA256, ${webhooks.hub.keySource} key, fingerprint ${webhooks.hub.fingerprint}`,
  );
  // Studios are told about their invoices from the ledger's events, also after a restart.
  const { store, kind } = deliveryStoreFromEnv(process.env, join(REPO_ROOT, ".data", "deliveries.json"));
  const invoices = scopedStore(store, deployment.contracts.escrow.contractId);
  let studioUrl: (id: number) => string = () => "";
  const telegram = telegramConfigFromEnv(process.env);
  for (const w of telegram.warnings) console.warn(`[api] ${w}`);
  const telegramOptions: TelegramOptions = {
    botToken: telegram.botToken,
    webhookSecret: telegram.webhookSecret,
    publicOrigin: telegram.publicOrigin,
    follow: {
      start: async (invoiceId, chatId) => {
        const { invoice } = await service.getInvoice(invoiceId);
        return delivery.follow({ invoiceId, chatId, fromLedger: Number(invoice.created_ledger), milestones: invoice.milestones.length });
      },
      stop: (chatId, invoiceId) => delivery.unfollow(chatId, invoiceId),
    },
  };
  const bot = new TelegramBot(service, telegramOptions);
  const storeKey = deliverySecret(process.env.PAIDMARK_WEBHOOK_SECRET?.trim(), kind, join(REPO_ROOT, ".data", "delivery.key"));
  const parcels = new ParcelDesk({
    store: invoices,
    secret: storeKey,
    escrow: deployment.contracts.escrow.contractId,
    reviewOf: (id) => service.readReview(id),
    leadOf: async (id) => (await service.getInvoice(id)).invoice.splits[0]!.recipient,
    demo: service.demoWork,
  });
  service.settlement.files = parcels;
  const offers = new OfferDesk(invoices, storeKey);
  service.offers = offers;
  const delivery = new DeliveryEngine({
    store: invoices,
    key: storeKey,
    readEvents: (from) => service.invoiceEvents(from),
    readState: async (id) => {
      const { invoice, receipts, milestoneReview } = await service.getInvoice(id);
      return {
        status: invoice.status,
        milestones: (milestoneReview ?? []).map((m) => ({
          milestone_index: m.milestone_index,
          delivered: m.delivered_at !== "0",
          disputed: m.disputed,
          approved: !!m.awarded_at && m.awarded_at !== "0",
          released: m.released,
          payout_amount: receipts.find((r) => r.milestone_index === m.milestone_index)?.payout_amount ?? null,
        })),
      };
    },
    demoUrl: (id) => studioUrl(id),
    notifyChat: (chatId, news) => bot.notify(chatId, news),
  });
  const demoStudio = new DemoStudio(invoices, (id) => delivery.secretFor(id, DEMO_STUDIO), Date.now, async (id) => {
    // A visitor may bill through its own accounts and still use the demo studio's server: it has nothing to deliver there.
    const r = await service.studioDeliver(id).catch((e: unknown) => {
      if (e instanceof HttpError && e.code === "NotDemoStudio") return null;
      throw e;
    });
    if (r) {
      console.log(`[api] demo studio delivered milestone ${r.milestoneIndex + 1} of invoice #${id} (${r.txHash})`);
      stateCache.invalidate();
      delivery.nudge();
    }
    return r;
  }, async (id, milestoneIndex) => {
    const r = await service.studioAnswerOffer(id, milestoneIndex);
    if (!r) return;
    console.log(`[api] demo studio ${r.settled ? "took" : "asked for"} ${r.studioBps / 100}% of milestone ${milestoneIndex + 1} of invoice #${id} (${r.txHash})`);
    stateCache.invalidate();
    delivery.nudge();
  }, async (id, milestoneIndex) => {
    const r = await service.studioAnswerSeal(id, milestoneIndex);
    if (!r) return;
    console.log(`[api] demo studio opened its sealed offer for milestone ${milestoneIndex + 1} of invoice #${id} (${r.txHash})`);
    stateCache.invalidate();
    delivery.nudge();
  });
  studioUrl = (await serveDemoStudio(demoStudio)).url;
  try {
    const [open] = await Promise.all([delivery.load(), demoStudio.load(), parcels.load(), offers.load(), service.settlement.load(invoices)]);
    console.log(`[api] Webhook delivery: ${kind} store, ${open} invoices report to a studio's server`);
  } catch (e) {
    console.warn(`[api] webhook deliveries of earlier runs could not be loaded: ${errorMessage(e)}`);
  }
  void delivery.tick();
  setInterval(() => void delivery.tick(), 15_000);

  const autopay = new Autopay(service, invoices, (r) => {
    stateCache.invalidate();
    void webhooks.hub.emit(depositFundedEvent(r));
    console.log(`[api] invoice #${r.invoiceId} paid by a transfer signed before the money arrived (${r.txHash})`);
  });
  try {
    await autopay.load();
  } catch (e) {
    console.warn(`[api] automatic payments of earlier runs could not be loaded: ${errorMessage(e)}`);
  }

  const sellers = new SellerDomains(
    (domain) => readPublicText(`https://${domain}/.well-known/stellar.toml`),
    (account) => service.homeDomain(account),
  );

  // Locked work that waits for a visitor. A copy on a developer's machine makes its own with `--prepare`, or when somebody asks for the first one.
  const siteHost = process.env.PAIDMARK_PUBLIC_HOST?.trim() || process.env.RENDER_EXTERNAL_HOSTNAME?.trim();
  const ready = new ReadyDesk(invoices, storeKey, siteHost || "localhost", {
    make: (key, kind) => service.prepareReadyInvoice(key, kind === "spoiled", (invoiceId, fromLedger) => delivery.subscribe({ invoiceId, url: DEMO_STUDIO, fromLedger, milestones: 1 })),
    untouched: async (id) => {
      const [{ invoice }, views] = await Promise.all([service.getInvoice(id), parcels.view(id, DEMO_LINK_SECRET)]);
      const v = views[0];
      return invoice.status === "Funded" && v !== undefined && !v.locked && v.samples?.left === PARCEL_FREE_SAMPLES;
    },
    hand: (account, current, next) => service.handOver(account, current, next),
  });
  try {
    await ready.load();
    if (siteHost) {
      // The server before this one answers until this one listens, so no visitor waits for these questions.
      await Promise.race([ready.tidy(), new Promise((r) => setTimeout(r, 20_000))]);
      void ready.fill();
      setInterval(() => void ready.fill(), 10 * 60_000);
    }
  } catch (e) {
    console.warn(`[api] the ready desk could not be loaded: ${errorMessage(e)}`);
  }

  const app = createApp(service, {
    autopay,
    ready,
    sellers,
    webDist: process.env.PAIDMARK_WEB_DIST ?? join(REPO_ROOT, "apps", "web", "dist"),
    exampleHtml: join(REPO_ROOT, "examples", "locked-sale.html"),
    recoveryHtml: process.env.PAIDMARK_RECOVERY_HTML ?? join(REPO_ROOT, "recovery", "paidmark-refund-exit.html"),
    telegram: telegramOptions,
    reporter,
    logRequests: true,
    stateCache,
    webhooks: webhooks.hub,
    delivery,
    demoStudio,
    parcels,
    proofs: deployment.proofs.map((p) => ({ step: p.step, title: p.title, txHash: p.txHash })),
    showcaseInvoices: deployment.invoices.map((i) => ({ invoiceId: i.invoiceId, reference: i.reference, expectedStatus: i.expectedStatus, payAsset: i.payAsset })),
  });
  console.log(
    `[api] Telegram webhook /api/telegram/webhook: replies ${telegram.botToken ? "sent via Bot API" : "returned only (no bot token)"}, secret header ${telegram.webhookSecret ? "required" : "not checked"}, Mini App origin ${telegram.publicOrigin ?? "from each request"}`,
  );
  // Locks deposits whose payer closed the page after sending.
  let sweeping = false;
  setInterval(() => {
    if (sweeping) return;
    sweeping = true;
    service
      .sweepDepositBoxes((r) => {
        stateCache.invalidate();
        void webhooks.hub.emit(depositFundedEvent(r));
        console.log(`[api] deposit box of invoice #${r.invoiceId} locked into escrow (${r.txHash})`);
      })
      .then(() => autopay.sweep())
      .then(() => service.settlement.sweep())
      .catch((e: unknown) => console.warn(`[api] deposit box sweep failed: ${errorMessage(e)}`))
      .finally(() => (sweeping = false));
  }, 20_000);
  // Room for new files: sealed ones of settled milestones go after two weeks.
  const tidy = () => parcels.tidy().then((n) => n > 0 && console.log(`[api] deleted ${n} sealed files of settled milestones`), (e: unknown) => console.warn(`[api] old files could not be deleted: ${errorMessage(e)}`));
  setTimeout(() => void tidy(), 60_000);
  setInterval(() => void tidy(), 6 * 3_600_000);
  // PORT=0 picks a free ephemeral port; the log line reports the real one.
  const port = Number(process.env.PORT ?? 8788);
  const host = process.env.HOST ?? "0.0.0.0";
  const server = app.listen(port, host, (error) => {
    // Express 5 calls this function also when the port could not be opened.
    if (error) {
      const taken = (error as NodeJS.ErrnoException).code === "EADDRINUSE";
      console.error(`[api] failed to start: ${taken ? `port ${port} is in use by another program. Set PORT to a free one.` : error.message}`);
      void (startupReporter?.flush() ?? Promise.resolve()).finally(() => process.exit(1));
      return;
    }
    const actual = (server.address() as AddressInfo).port;
    console.log(`[api] Paidmark on http://localhost:${actual} (Stellar Testnet, escrow ${deployment.contracts.escrow.contractId})`);
    if (!siteHost && process.argv.includes("--prepare")) {
      console.log("[api] The first locked work for the front page is being made on Testnet. This takes about a minute.");
      void ready.prepared("sound").then((there) => there && console.log(`[api] The locked work is ready: http://localhost:${actual}`));
    }
  });
  // Node closes an idle connection after 5 seconds. A proxy in front of it that sends the next request
  // at that moment gets no answer and tells the visitor 502, so the proxy has to be the one that closes.
  server.keepAliveTimeout = 120_000;
  server.headersTimeout = 125_000;
}

main().catch((e: unknown) => {
  console.error("[api] failed to start:", e instanceof Error ? e.message : e);
  void (startupReporter?.flush() ?? Promise.resolve()).finally(() => process.exit(1));
});

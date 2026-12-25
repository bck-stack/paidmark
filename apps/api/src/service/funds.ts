import { horizonAccount, horizonGet } from "../horizon.js";
import {
  Asset,
  Keypair,
  Operation,
  TESTNET,
  TESTNET_USDC_ISSUER,
  testnetIssuerOf,
  createSoftwarePasskey,
  rpIdHash,
  errorMessage,
  friendbotMergeInto,
  fromE7,
  nativeBalanceStroops,
  scv,
  toE7,
  type SoftwarePasskey,
} from "@paidmark/sdk";
import { DEMO_USDC_CAP_STROOPS, USDC_PURCHASE_BUFFER_STROOPS, amountToStroops, boundedSendMax, cheapestXlmPath, planUsdcPurchase, stroopsToAmount, type StrictReceivePath } from "../usdc.js";
import { HttpError, type InvoiceView } from "../types.js";
import { PASSKEY_FUND_XLM, DEMO_RP_ID, classicAsset } from "./core.js";
import { ServiceCore } from "./core.js";

/** `fund-demo` tops the demo payer up when it holds less than the quote plus this buffer. */
const DEMO_PAYER_BUFFER_XLM = "50";
/** USDC bought for the demo payer on top of a payment it cannot cover (12 USDC). */
const DEMO_PAYER_USDC_STOCK_STROOPS = 120_000_000n;
/** Most EURC one demo payment gets. EURC has no market on the Testnet SDEX, so the stock comes from Circle's faucet. */
const DEMO_EURC_CAP_STROOPS = 100_000_000n;
/** Below this the demo studio's EURC is collected in the background: three visitors at 2 EURC. */
const DEMO_EURC_LOW_STROOPS = 60_000_000n;
/** Starting balance of a demo studio account: its reserve with two trustlines, and some room. */
const STUDIO_ACCOUNT_XLM = "5";
/** Top-ups bring the demo payer to the quote plus this amount. */
const DEMO_PAYER_TARGET_XLM = "500";
/** The sponsor is refilled with a Friendbot merge before a top-up would drop it below this. */
const SPONSOR_FLOOR_XLM = "1000";
const HORIZON_LAG_MS = 10_000;
/** Below this the sponsor buys more USDC while nobody waits: about two payments of the demo. */
const DEMO_USDC_LOW_STROOPS = 50_000_000n;

/** Test money of the demo: XLM, USDC and EURC for its payer, its studio and new accounts. */
export abstract class Funds extends ServiceCore {
  /** Opens the demo studio's accounts with their USDC and EURC trustlines, once, in one transaction. */
  protected ensureStudio(): Promise<void> {
    if (!this.studioReady) {
      const ready = (async () => {
        const missing: Keypair[] = [];
        for (const kp of Object.values(this.studio)) if (!(await this.accountExists(kp.publicKey()))) missing.push(kp);
        if (missing.length === 0) return;
        const hash = await this.submitClassic(
          this.sponsor,
          (b) => {
            for (const kp of missing) {
              const source = kp.publicKey();
              b.addOperation(Operation.createAccount({ source: this.sponsor.publicKey(), destination: source, startingBalance: STUDIO_ACCOUNT_XLM }));
              for (const code of ["USDC", "EURC"]) b.addOperation(Operation.changeTrust({ source, asset: classicAsset(code) }));
            }
            return b;
          },
          missing,
        );
        this.log(`demo studio accounts opened (${hash})`);
      })();
      this.studioReady = ready;
      ready.catch(() => {
        if (this.studioReady === ready) this.studioReady = null;
      });
    }
    return this.studioReady;
  }

  protected async ensureDemoPayer(): Promise<{ account: string; passkey: SoftwarePasskey }> {
    if (this.demo) return this.demo;
    this.demoInit ??= (async () => {
      const passkey = await createSoftwarePasskey("paidmark.local");
      const r = await this.relay(this.d.contracts.accountFactory.contractId, "deploy_passkey_account", [
        scv.bytes(passkey.credentialId),
        scv.bytes(passkey.publicKey),
        scv.accountRules({ guardian: null, recoveryDelaySecs: 0, rpIdHash: await rpIdHash(DEMO_RP_ID), requireVerification: false }),
      ]);
      const account = r.returnValue as string;
      await this.topUp(account, toE7(PASSKEY_FUND_XLM));
      this.demo = { account, passkey };
      this.log(`created ephemeral demo payer passkey account ${account}`);
    })();
    await this.demoInit;
    return this.demo!;
  }

  /** Sends Testnet XLM settlement funds (not fees) from the sponsor. */
  protected async topUp(to: string, amount: bigint): Promise<string> {
    await this.ensureSponsorXlm(amount);
    return this.give(TESTNET.nativeSac, to, amount);
  }

  /**
   * Test money from the sponsor. It only signs that it agrees; one of the sending accounts carries
   * the transfer, so visitors who need money at the same moment do not wait for each other.
   */
  private async give(token: string, to: string, amount: bigint): Promise<string> {
    const args = [scv.address(this.sponsor.publicKey()), scv.address(to), scv.i128(amount)];
    const signers = { [this.sponsor.publicKey()]: this.sponsor };
    return (await this.beside(to, (source) => this.chain.invoke({ source, feeBump: this.sponsor, contractId: token, method: "transfer", args, signers }))).hash;
  }

  /** What transfers on their way will still take from the sponsor's balance. */
  private readonly promised = { USDC: 0n, EURC: 0n };

  /** Sets `amount` aside for one visitor while `job` sends it. `others` is what was set aside before. */
  private async setAside<T>(code: "USDC" | "EURC", amount: bigint, job: (others: bigint) => Promise<T>): Promise<T> {
    const others = this.promised[code];
    this.promised[code] += amount;
    try {
      return await job(others);
    } finally {
      // Horizon shows the new balance a moment after the ledger has closed.
      setTimeout(() => (this.promised[code] -= amount), HORIZON_LAG_MS).unref();
    }
  }

  /**
   * Testnet only: refills the sponsor with a Friendbot merge (fresh keypair,
   * Friendbot, `accountMerge` into the sponsor) before `spend` would drop it
   * under the floor. Concurrent callers share one refill.
   */
  private async ensureSponsorXlm(spend: bigint): Promise<void> {
    const bal = await nativeBalanceStroops(this.sponsor.publicKey(), this.d.horizonUrl).catch(() => null);
    if (bal === null || bal >= spend + toE7(SPONSOR_FLOOR_XLM)) return;
    this.sponsorRefill ??= friendbotMergeInto(this.chain, this.sponsor.publicKey())
      .then((r) => this.log(`sponsor held ${fromE7(bal.toString(), 2)} XLM; refilled by Friendbot merge ${r.hash}`))
      .finally(() => {
        this.sponsorRefill = null;
      });
    await this.sponsorRefill;
  }

  /**
   * Keeps the demo payer passkey account able to pay `required` stroops of
   * XLM: below `required + 50 XLM` it is topped up to `required + 500 XLM`.
   */
  /** Payments on their way out of an account that several visitors pay from, oldest first. */
  private readonly outgoing = new Map<string, { amount: bigint }[]>();

  /**
   * Runs one payment out of a shared demo account. `due` is what the account has to hold for it: this
   * payment and the ones that started before it, so two visitors never rely on the same money.
   */
  protected async spendShared<T>(holder: string, token: string, amount: bigint, pay: (due: () => bigint) => Promise<T>): Promise<T> {
    const key = `${holder}:${token}`;
    const queue = this.outgoing.get(key) ?? [];
    this.outgoing.set(key, queue);
    const mine = { amount };
    queue.push(mine);
    try {
      return await pay(() => queue.slice(0, queue.indexOf(mine) + 1).reduce((sum, p) => sum + p.amount, 0n));
    } finally {
      queue.splice(queue.indexOf(mine), 1);
      if (queue.length === 0) this.outgoing.delete(key);
    }
  }

  protected async ensureDemoPayerXlm(account: string, due: () => bigint): Promise<string | null> {
    return this.oneTopUp(`${account}:XLM`, () => this.topUpDemoPayerXlm(account, due()));
  }

  private async topUpDemoPayerXlm(account: string, required: bigint): Promise<string | null> {
    const bal = await this.xlmBalance(account);
    if (bal >= required + toE7(DEMO_PAYER_BUFFER_XLM)) return null;
    const need = required + toE7(DEMO_PAYER_TARGET_XLM) - bal;
    const hash = await this.topUp(account, need);
    this.log(`demo payer ${account} held ${fromE7(bal.toString(), 2)} XLM; topped up with ${fromE7(need.toString(), 2)} XLM (${hash})`);
    return hash;
  }

  /**
   * Makes sure `holder` can cover `amount` of the invoice's settlement
   * asset. XLM comes from the sponsor; USDC is bought by the sponsor on the
   * Testnet SDEX (up to 25 USDC per funding) and sent with a SAC transfer;
   * EURC comes from the sponsor's stock (up to 10 EURC per funding).
   */
  /** One top-up at a time per holder and token: a second caller waits, then sees the new balance. */
  protected async ensureSettlementFunds(holder: string, inv: InvoiceView, amount: bigint | (() => bigint)): Promise<string | null> {
    return this.oneTopUp(`${holder}:${inv.pay_token}`, () => this.topUpSettlementFunds(holder, inv, typeof amount === "bigint" ? amount : amount()));
  }

  private async oneTopUp(key: string, topUp: () => Promise<string | null>): Promise<string | null> {
    for (let running; (running = this.toppingUp.get(key)); ) await running.catch(() => undefined);
    const p = topUp().finally(() => this.toppingUp.delete(key));
    this.toppingUp.set(key, p);
    return p;
  }

  private readonly toppingUp = new Map<string, Promise<string | null>>();

  private async topUpSettlementFunds(holder: string, inv: InvoiceView, amount: bigint): Promise<string | null> {
    const bal = await this.chain.tokenBalance(inv.pay_token, holder);
    if (bal >= amount) return null;
    if (inv.pay_symbol === "USDC" && inv.pay_token === this.d.references.usdcSac) {
      // The demo payer keeps a stock, so its next payments need no purchase first.
      const need = amount - bal;
      const stock = holder === this.demo?.account || holder === this.external.publicKey() ? DEMO_PAYER_USDC_STOCK_STROOPS : 0n;
      return this.sendDemoUsdc(holder, need + stock > DEMO_USDC_CAP_STROOPS ? need : need + stock);
    }
    if (inv.pay_symbol === "EURC" && inv.pay_token === this.payTokenFor("EURC")) return this.sendDemoEurc(holder, amount - bal);
    if (inv.pay_symbol !== "XLM") {
      throw new HttpError(409, `payer holds ${bal} ${inv.pay_symbol} stroops but needs ${amount}; the Testnet demo can only top up XLM, USDC and EURC`, "InsufficientFunds");
    }
    const need = amount - bal + toE7("5");
    return this.topUp(holder, need);
  }

  /** An account's classic USDC or EURC trustline balance in stroops, or null without a trustline. */
  protected async creditLine(account: string, code: string): Promise<bigint | null> {
    const acct = await horizonAccount(this.d.horizonUrl, account);
    const line = acct?.balances.find((b) => b.asset_code === code && b.asset_issuer === testnetIssuerOf(code));
    return line ? amountToStroops(line.balance) : null;
  }

  /**
   * Live Testnet USDC for a `C...` payer: the sponsor opens its USDC
   * trustline if needed, buys the shortfall plus a 10 USDC buffer on the
   * SDEX (XLM to USDC, `pathPaymentStrictReceive` with a bounded `sendMax`,
   * capped at 25 USDC), then sends exactly `need` USDC to the payer through
   * the USDC SAC (contract accounts need no trustline, `G...` holders do).
   */
  private sendDemoUsdc(holder: string, need: bigint): Promise<string> {
    return this.setAside("USDC", need, (others) => this.sendUsdcBeside(others, holder, need));
  }

  private async sendUsdcBeside(others: bigint, holder: string, need: bigint): Promise<string> {
    let held = await this.creditLine(this.sponsor.publicKey(), "USDC");
    // Validates the 25 USDC cap before any transaction is sent.
    planUsdcPurchase(need, held ?? 0n);
    if (held === null) {
      this.usdcLine ??= this.submitClassic(this.sponsor, (b) => b.addOperation(Operation.changeTrust({ source: this.sponsor.publicKey(), asset: classicAsset("USDC") })))
        .then((hash) => this.log(`sponsor opened a Testnet USDC trustline (${hash})`))
        .finally(() => (this.usdcLine = null));
      await this.usdcLine;
      held = 0n;
    }
    const buy = planUsdcPurchase(need, held - others);
    if (buy > 0n) await this.buyUsdc(buy);
    const hash = await this.give(this.d.references.usdcSac, holder, need);
    this.log(`sent ${stroopsToAmount(need)} Testnet USDC to ${holder} (${hash})`);
    // Buy for the next visitors now, so nobody has to wait for it.
    if (held - others + buy - need < DEMO_USDC_LOW_STROOPS) {
      this.usdcStock ??= this.buyUsdc(USDC_PURCHASE_BUFFER_STROOPS)
        .catch((e) => this.warn(`no Testnet USDC bought for the next payment yet: ${errorMessage(e)}`))
        .finally(() => (this.usdcStock = null));
    }
    return hash;
  }

  private usdcLine: Promise<void> | null = null;
  private usdcStock: Promise<void> | null = null;

  /** Buys Testnet USDC for the sponsor on the SDEX. */
  private async buyUsdc(buy: bigint): Promise<void> {
    const destAmount = stroopsToAmount(buy);
    const q = new URLSearchParams({
      source_assets: "native",
      destination_asset_type: "credit_alphanum4",
      destination_asset_code: "USDC",
      destination_asset_issuer: TESTNET_USDC_ISSUER,
      destination_amount: destAmount,
    });
    const res = await horizonGet(`${this.d.horizonUrl}/paths/strict-receive?${q}`);
    if (!res.ok) throw new HttpError(502, `Horizon path search failed with HTTP ${res.status}`, "SdexNoPath");
    const body = (await res.json()) as { _embedded?: { records?: StrictReceivePath[] } };
    const best = cheapestXlmPath(body._embedded?.records ?? []);
    if (!best) throw new HttpError(502, `no XLM to USDC path on the Testnet SDEX for ${destAmount} USDC`, "SdexNoPath");
    const sendMax = boundedSendMax(best.source_amount);
    await this.ensureSponsorXlm(toE7(sendMax));
    const path = best.path.map((p) => (p.asset_type === "native" ? Asset.native() : new Asset(p.asset_code!, p.asset_issuer!)));
    const hash = await this.submitClassic(this.sponsor, (b) =>
      b.addOperation(
        Operation.pathPaymentStrictReceive({
          source: this.sponsor.publicKey(),
          sendAsset: Asset.native(),
          sendMax,
          destination: this.sponsor.publicKey(),
          destAsset: classicAsset("USDC"),
          destAmount,
          path,
        }),
      ),
    );
    this.log(`sponsor bought ${destAmount} Testnet USDC on the SDEX for at most ${sendMax} XLM (${hash})`);
  }

  /**
   * Testnet EURC for a payer, from the sponsor's stock. When the stock is too
   * low, what the demo studio has earned in EURC goes back to it first.
   */
  private async sendDemoEurc(holder: string, need: bigint): Promise<string> {
    if (need > DEMO_EURC_CAP_STROOPS) {
      throw new HttpError(409, `the demo pays at most ${stroopsToAmount(DEMO_EURC_CAP_STROOPS)} EURC for a visitor; use a smaller invoice or a wallet with Testnet EURC`, "EurcDemoCapExceeded");
    }
    return this.setAside("EURC", need, (others) => this.sendEurcBeside(others, holder, need));
  }

  private async sendEurcBeside(others: bigint, holder: string, need: bigint): Promise<string> {
    const stock = async (): Promise<bigint> => ((await this.creditLine(this.sponsor.publicKey(), "EURC")) ?? 0n) - others;
    if ((await stock()) < need) {
      await this.returnStudioEurc();
      if ((await stock()) < need) {
        throw new HttpError(
          409,
          "the demo has no test EURC left right now. Pay from a Stellar wallet that holds some (https://faucet.circle.com gives 20 Testnet EURC), or use an invoice in USDC",
          "TestEurcOut",
        );
      }
    }
    const hash = await this.give(this.payTokenFor("EURC"), holder, need);
    this.log(`sent ${stroopsToAmount(need)} Testnet EURC to ${holder} (${hash})`);
    // Collect for the next visitor now, so nobody has to wait for it.
    void this.keepEurcReady();
    return hash;
  }

  /** What {@link sendDemoEurc} can still pay out: the sponsor's EURC and what the demo studio would return to it. */
  protected async demoEurcStock(): Promise<bigint> {
    const accounts = [this.sponsor, ...Object.values(this.studio)];
    const held = await Promise.all(accounts.map((kp) => this.creditLine(kp.publicKey(), "EURC").catch(() => null)));
    return held[0] === null ? 0n : held.reduce<bigint>((sum, b) => sum + (b ?? 0n), 0n);
  }

  /** Collects the demo studio's EURC when the sponsor's stock is low. Never fails: a payment tries again itself. */
  async keepEurcReady(): Promise<void> {
    try {
      const left = await this.creditLine(this.sponsor.publicKey(), "EURC");
      if (left !== null && left < DEMO_EURC_LOW_STROOPS) await this.returnStudioEurc();
    } catch (e) {
      this.warn(`the demo studio's EURC is not collected yet: ${errorMessage(e)}`);
    }
  }

  private studioReturn: Promise<void> | null = null;

  /** One collection at a time: two at once would both try to move the same balance. */
  private returnStudioEurc(): Promise<void> {
    this.studioReturn ??= this.collectStudioEurc().finally(() => (this.studioReturn = null));
    return this.studioReturn;
  }

  private async collectStudioEurc(): Promise<void> {
    if ((await this.creditLine(this.sponsor.publicKey(), "EURC")) === null) return;
    const held: { kp: Keypair; amount: bigint }[] = [];
    for (const kp of Object.values(this.studio)) {
      const amount = await this.creditLine(kp.publicKey(), "EURC").catch(() => null);
      if (amount) held.push({ kp, amount });
    }
    if (held.length === 0) return;
    const hash = await this.submitClassic(
      this.sponsor,
      (b) => {
        for (const { kp, amount } of held) {
          b.addOperation(Operation.payment({ source: kp.publicKey(), destination: this.sponsor.publicKey(), asset: classicAsset("EURC"), amount: stroopsToAmount(amount) }));
        }
        return b;
      },
      held.map((h) => h.kp),
    );
    this.log(`demo studio returned its Testnet EURC to the sponsor (${hash})`);
  }
}

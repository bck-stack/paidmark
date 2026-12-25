/**
 * Income proofs: what the browser needs from the ledger, and the relay that
 * sends its transactions, so that the account behind a proof does not show up
 * as the sender. The secret never comes here; the proof is made in the browser.
 */
import { DEMO_INCOME_SECRET, INCOME_PAYMENTS, PAIDMARK_ERRORS, PaidmarkContractError, incomeOwner, scv, type PaidmarkStellar, type xdr } from "@paidmark/sdk";
import { HttpError, type BookEntry, type PrepareInfo, type TxInfo } from "./types.js";

/** `MAX_INVOICES` of the contract. */
const PER_TRANSACTION = 10;

export interface CountableInvoice {
  invoiceId: number;
  reference: string;
  usdE7: string;
  paidAt: number;
}

export interface IncomeAccount {
  account: string;
  /** Decimal field element, null before the first count. */
  owner: string | null;
  /** Paid to this account and not counted yet, newest last, at most ten. */
  countable: CountableInvoice[];
}

export interface IncomeOpeningJson {
  root: string;
  index: number;
  siblings: string[];
  start: string;
  payments: { usdE7: string; paidAt: string }[];
}

export interface IncomeStatementJson {
  id: number;
  minUsdE7: string;
  since: number;
  purposeHex: string;
  provedAt: number;
  contractId: string;
}

export interface IncomeProofInput {
  minUsdE7: string;
  since: number;
  purposeHex: string;
  root: string;
  proof: { a: string; b: string; c: string };
}

interface Deps {
  chain: PaidmarkStellar;
  contractId: string;
  books: () => Promise<BookEntry[]>;
  relay: (method: string, args: xdr.ScVal[], asStudio?: boolean) => Promise<{ returnValue: unknown; tx: TxInfo }>;
  prepare: (account: string, args: xdr.ScVal[]) => Promise<PrepareInfo>;
  /** Contractor of the demo studio, whose secret is public. */
  studio: string;
}

const bytes = (hex: string): xdr.ScVal => scv.bytes(new Uint8Array(Buffer.from(hex, "hex")));

const proofArgs = (p: IncomeProofInput): xdr.ScVal[] => [scv.u64(p.minUsdE7), scv.u64(p.since), bytes(p.purposeHex), scv.u256(p.root), scv.struct({ a: bytes(p.proof.a), b: bytes(p.proof.b), c: bytes(p.proof.c) })];

/** The part of an invoice's receipts from number `from` on that went to `account`, as the contract counts it. */
export function earned(entry: Pick<BookEntry, "receipts">, account: string, from: number): { usdE7: bigint; paidAt: number } {
  let usdE7 = 0n;
  let paidAt = 0;
  for (const r of entry.receipts.slice(from)) {
    const total = BigInt(r.payout_amount);
    const own = r.payouts.filter((p) => p.recipient === account).reduce((sum, p) => sum + BigInt(p.amount), 0n);
    if (total <= 0n || own <= 0n) continue;
    usdE7 += (BigInt(r.payout_usd_e7) * own) / total;
    paidAt = Math.max(paidAt, Number(r.released_at));
  }
  return { usdE7, paidAt };
}

export class IncomeDesk {
  private demo: Promise<unknown> | null = null;

  constructor(private readonly d: Deps) {}

  private async read<T>(method: string, args: xdr.ScVal[] = []): Promise<T> {
    try {
      return (await this.d.chain.read<T>(this.d.contractId, method, args)).value;
    } catch (e) {
      if (e instanceof PaidmarkContractError && e.errorName === "StatementNotFound") throw new HttpError(404, "Nothing is on the ledger under this number.", e.errorName);
      throw e;
    }
  }

  async info(): Promise<{ contractId: string; earners: number }> {
    return { contractId: this.d.contractId, earners: Number(await this.read<number>("earners")) };
  }

  async account(account: string): Promise<IncomeAccount> {
    const [owner, books] = await Promise.all([this.read<string | null>("get_owner", [scv.address(account)]), this.d.books()]);
    const paid = books.filter((b) => b.invoice.payer !== account && earned(b, account, 0).usdE7 > 0n);
    const counted = await this.d.chain.readStored<number>(this.d.contractId, paid.map((b) => scv.vec([scv.symbol("Counted"), scv.u64(b.invoice.id), scv.address(account)])));
    const countable = paid
      .map((b, i) => ({ b, sum: earned(b, account, Number(counted[i] ?? 0)) }))
      .filter(({ sum }) => sum.usdE7 > 0n)
      .sort((x, y) => x.sum.paidAt - y.sum.paidAt)
      .slice(0, PER_TRANSACTION)
      .map(({ b, sum }) => ({ invoiceId: Number(b.invoice.id), reference: b.invoice.reference, usdE7: String(sum.usdE7), paidAt: sum.paidAt }));
    return { account, owner: owner === null ? null : String(owner), countable };
  }

  private addArgs(account: string, owner: string | bigint, invoices: number[]): xdr.ScVal[] {
    return [scv.address(account), scv.u256(owner), scv.vec(invoices.map((id) => scv.u64(id)))];
  }

  prepareCount(account: string, owner: string, invoices: number[]): Promise<PrepareInfo> {
    return this.d.prepare(account, this.addArgs(account, owner, invoices));
  }

  async opening(owner: string): Promise<IncomeOpeningJson> {
    if (BigInt(owner) === incomeOwner(DEMO_INCOME_SECRET)) await this.demoEarner();
    const o = await this.read<{ root: string; index: number; siblings: string[]; start: string; payments: { usd_e7: string; paid_at: string }[] }>("get_opening", [scv.u256(owner), scv.u32(INCOME_PAYMENTS)]);
    return { root: String(o.root), index: Number(o.index), siblings: o.siblings.map(String), start: String(o.start), payments: o.payments.map((p) => ({ usdE7: String(p.usd_e7), paidAt: String(p.paid_at) })) };
  }

  /** Counts the demo studio's paid invoices once, so that the sample has an income to prove. */
  private demoEarner(): Promise<unknown> {
    this.demo ??= (async () => {
      const { owner, countable } = await this.account(this.d.studio);
      if (owner === null && countable.length) await this.d.relay("add", this.addArgs(this.d.studio, incomeOwner(DEMO_INCOME_SECRET), countable.map((c) => c.invoiceId)), true);
    })();
    this.demo.catch(() => (this.demo = null));
    return this.demo;
  }

  /** Asks the contract without writing anything. */
  async check(p: IncomeProofInput): Promise<{ accepted: boolean; reason: string | null; code: string | null }> {
    try {
      await this.d.chain.read(this.d.contractId, "check", proofArgs(p));
      return { accepted: true, reason: null, code: null };
    } catch (e) {
      if (!(e instanceof PaidmarkContractError)) throw e;
      return { accepted: false, reason: (e.code !== null && PAIDMARK_ERRORS[e.code]?.message) || e.message, code: e.errorName };
    }
  }

  async prove(p: IncomeProofInput): Promise<IncomeStatementJson & { txHash: string; tx: TxInfo }> {
    // A wrong proof must not cost a transaction.
    const { accepted, reason, code } = await this.check(p);
    if (!accepted) throw new HttpError(422, `The contract refused the proof. ${reason}`, code ?? "InvalidProof");
    const { returnValue, tx } = await this.d.relay("prove", proofArgs(p));
    return { ...(await this.statement(Number(returnValue))), txHash: tx.txHash, tx };
  }

  async statement(id: number): Promise<IncomeStatementJson> {
    const s = await this.read<{ min_usd_e7: string; since: string; purpose: string; proved_at: string }>("get_statement", [scv.u64(id)]);
    return { id, minUsdE7: String(s.min_usd_e7), since: Number(s.since), purposeHex: s.purpose, provedAt: Number(s.proved_at), contractId: this.d.contractId };
  }
}

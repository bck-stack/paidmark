// The tree of `paidmark-income` in plain JavaScript, for the tests: what the
// contract computes on the ledger has to come out here as well.
import { INCOME_DEPTH, chainHead, incomeLeaf, incomeNode } from "@paidmark/sdk";

export class IncomeTree {
  earners = new Map();
  nodes = new Map();
  empty = Array.from({ length: INCOME_DEPTH }).reduce((list) => [...list, incomeNode(list.at(-1), list.at(-1))], [0n]);

  node(level, index) {
    return this.nodes.get(`${level}/${index}`) ?? this.empty[level];
  }

  add(owner, payments) {
    const e = this.earners.get(owner) ?? { index: this.earners.size, payments: [], heads: [0n] };
    for (const p of payments) {
      e.payments.push(p);
      e.heads.push(chainHead(e.heads.at(-1), p));
    }
    this.earners.set(owner, e);
    let value = incomeLeaf(owner, e.heads.at(-1));
    for (let level = 0, at = e.index; level <= INCOME_DEPTH; level++, at >>= 1) {
      this.nodes.set(`${level}/${at}`, value);
      if (level === INCOME_DEPTH) break;
      const other = this.node(level, at ^ 1);
      value = at & 1 ? incomeNode(other, value) : incomeNode(value, other);
    }
  }

  opening(owner, limit = 32) {
    const e = this.earners.get(owner);
    const from = Math.max(0, e.payments.length - limit);
    return {
      root: this.node(INCOME_DEPTH, 0),
      index: e.index,
      siblings: Array.from({ length: INCOME_DEPTH }, (_, level) => this.node(level, (e.index >> level) ^ 1)),
      start: e.heads[from],
      payments: e.payments.slice(from),
    };
  }
}

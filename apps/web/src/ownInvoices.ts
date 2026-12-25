/** The invoices this browser issued. The server lists only the newest ones, so a studio finds its own here. */
const MAX = 20;
const key = (escrow: string): string => `paidmark:issued:${escrow}`;

export function issuedHere(escrow: string): number[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(key(escrow)) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is number => Number.isSafeInteger(x)) : [];
  } catch {
    return [];
  }
}

export function rememberIssued(escrow: string, id: number): void {
  try {
    localStorage.setItem(key(escrow), JSON.stringify([id, ...issuedHere(escrow).filter((x) => x !== id)].slice(0, MAX)));
  } catch {
    // Without storage the invoice still opens from its link.
  }
}

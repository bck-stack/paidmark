import { bpsShare, fromE7, payStage, type PayStage } from "@paidmark/sdk/browser";
import type { InvoiceView } from "../api";
import { currencyLabel, dayTime, pct } from "../format";
import { useAmount } from "../mode";

/** What the invoice costs on which day, fixed when it was created. Nothing for an invoice without dates. */
export function PayDates({ inv, dueStroops }: { inv: InvoiceView; dueStroops: string }) {
  const money = useAmount();
  const { early_until, early_bps, due_ts, late_bps } = inv.dates;
  const hasEarly = early_until !== "0";
  const hasDue = due_ts !== "0";
  if (!hasEarly && !hasDue) return null;
  const now = payStage(inv);
  const amount = BigInt(inv.invoice_amount_e7);
  const rows: { stage: PayStage; when: string; e7: bigint }[] = [
    ...(hasEarly ? [{ stage: "early" as const, when: `Until ${dayTime(early_until)}`, e7: bpsShare(amount, 10_000 - early_bps) }] : []),
    { stage: "plain", when: hasDue ? `${hasEarly ? "Then until" : "Until"} ${dayTime(due_ts)}` : "After that", e7: amount },
    ...(late_bps > 0 ? [{ stage: "late" as const, when: "Later", e7: amount + bpsShare(amount, late_bps) }] : []),
  ];
  const back = bpsShare(BigInt(dueStroops), early_bps);
  return (
    <div className="mt-4" data-testid="pay-dates">
      {rows.length > 1 && (
        <ol className="flex flex-wrap gap-2">
          {rows.map((r) => (
            <li
              key={r.stage}
              aria-current={r.stage === now ? "step" : undefined}
              className={`min-w-[7.5rem] flex-1 rounded-lg border px-3 py-2 ${r.stage === now ? "border-forest bg-forest-wash" : "border-line text-ink-faint"}`}
              data-testid={`pay-date-${r.stage}`}
            >
              <span className="block text-[12px]">{r.when}</span>
              <span className="num block text-[16px] font-bold">
                {fromE7(r.e7, 2)} {currencyLabel(inv.invoice_currency)}
              </span>
            </li>
          ))}
        </ol>
      )}
      <p className="mt-2 text-[13px] text-ink-soft" data-testid="pay-dates-note">
        {now === "early"
          ? `Send the full ${money(dueStroops)} ${inv.pay_symbol}. The contract looks at the date and sends ${pct(early_bps)}, ${money(back)} ${inv.pay_symbol}, back to you in the same transaction.`
          : now === "late"
            ? `This invoice was due on ${dayTime(due_ts)}. The amount below includes the ${pct(late_bps)} for a late payment.`
            : hasDue
              ? `Due on ${dayTime(due_ts)}.${late_bps > 0 ? ` After that, ${pct(late_bps)} is added once.` : ""}`
              : "The discount for an early payment has ended."}
      </p>
    </div>
  );
}

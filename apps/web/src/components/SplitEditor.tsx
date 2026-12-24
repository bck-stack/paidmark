import { isAccountIdLocal, isContractIdLocal } from "@paidmark/sdk/browser";
import { Button, inputBase } from "./ui";

export interface SplitRow {
  /** Only a label on this screen; the contract stores the address and the share. */
  name: string;
  recipient: string;
  bps: number;
}

/** The escrow contract pays at most five recipients in one release. */
export const MAX_SPLITS = 5;

/** What is wrong with the recipients themselves; the shares have their own check. */
export function recipientProblem(rows: SplitRow[]): string | null {
  for (const r of rows) {
    const a = r.recipient.trim();
    if (!a) return `${r.name || "A recipient"} needs a Stellar address`;
    if (!isAccountIdLocal(a) && !isContractIdLocal(a)) return `${r.name || "A recipient"}: this is not a Stellar address (G... or C...)`;
  }
  return new Set(rows.map((r) => r.recipient.trim())).size === rows.length ? null : "Each address can appear only once";
}

/** Who gets paid when a milestone is released: name, address and share of every recipient. */
export function SplitEditor({ rows, onChange, own }: { rows: SplitRow[]; onChange: (rows: SplitRow[]) => void; own: string | null }) {
  const set = (i: number, patch: Partial<SplitRow>) => onChange(rows.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  return (
    <div className="space-y-3">
      {rows.map((s, i) => (
        <div key={i} className="space-y-1.5" data-testid={`split-${i}`}>
          <div className="flex items-center gap-2">
            <input className={`${inputBase} min-w-0 flex-1`} aria-label={`Recipient ${i + 1} name`} value={s.name} maxLength={40} onChange={(e) => set(i, { name: e.target.value })} />
            <input
              className={`${inputBase} w-20 shrink-0 text-right`}
              aria-label={`Recipient ${i + 1} share in percent`}
              type="number"
              min={0.01}
              max={100}
              step={0.01}
              value={s.bps / 100}
              onChange={(e) => set(i, { bps: Math.round(Number(e.target.value) * 100) })}
            />
            <span className="text-[13px] text-ink-faint">%</span>
            <button
              type="button"
              className="min-h-10 shrink-0 px-1 text-[13px] text-ink-faint underline disabled:opacity-40"
              aria-label={`Remove recipient ${i + 1}`}
              disabled={rows.length === 1}
              onClick={() => onChange(rows.filter((_, j) => j !== i))}
            >
              Remove
            </button>
          </div>
          <input
            className={`${inputBase} w-full font-mono text-[12px]`}
            aria-label={`Recipient ${i + 1} address`}
            placeholder="G... or C... address"
            spellCheck={false}
            autoComplete="off"
            value={s.recipient}
            onChange={(e) => set(i, { recipient: e.target.value.trim() })}
          />
        </div>
      ))}
      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" disabled={rows.length >= MAX_SPLITS} onClick={() => onChange([...rows, { name: `Recipient ${rows.length + 1}`, recipient: "", bps: Math.max(0, 10_000 - rows.reduce((a, r) => a + r.bps, 0)) }])}>
          Add a recipient
        </Button>
        {own && (rows.length > 1 || rows[0]?.recipient !== own) && (
          <Button variant="secondary" onClick={() => onChange([{ name: "Me", recipient: own, bps: 10_000 }])}>
            Pay everything to me
          </Button>
        )}
      </div>
    </div>
  );
}

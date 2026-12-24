import { inputBase } from "./ui";

export interface DateTerm {
  on: boolean;
  days: number;
  bps: number;
}

const MINUTE = 1 / 1440;

function Num({ value, max, label, testId, onChange, min = 0 }: { value: number; min?: number; max: number; label: string; testId: string; onChange: (n: number) => void }) {
  return (
    <input
      className={`${inputBase} w-16 text-right`}
      type="number"
      min={min}
      max={max}
      step="any"
      value={value}
      onChange={(e) => onChange(Math.max(min, Math.min(max, Number(e.target.value) || min)))}
      aria-label={label}
      data-testid={testId}
    />
  );
}

/** The seller's payment terms: a discount for paying early, a due date, and what a late payment adds. */
export function DateTermsFields({ early, due, onEarly, onDue, problem }: { early: DateTerm; due: DateTerm; onEarly: (t: DateTerm) => void; onDue: (t: DateTerm) => void; problem: string | null }) {
  const rush = due.on && due.days < 1;
  return (
    <div data-testid="date-terms">
      <p className="mb-2 text-[12px] font-semibold uppercase tracking-wide text-ink-faint">When it is paid</p>
      <div className="space-y-2 text-[13px]">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={early.on} onChange={(e) => onEarly({ ...early, on: e.target.checked })} data-testid="early-on" />
            Discount for paying early
          </label>
          {early.on && (
            <>
              <Num value={early.bps / 100} min={0.01} max={25} label="Discount in percent" testId="early-percent" onChange={(n) => onEarly({ ...early, bps: Math.round(n * 100) })} />
              <span>% within</span>
              <Num value={early.days} min={1} max={29} label="Days the discount lasts" testId="early-days" onChange={(n) => onEarly({ ...early, days: Math.round(n) })} />
              <span>days</span>
            </>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={due.on} onChange={(e) => onDue({ ...due, on: e.target.checked, days: rush ? 14 : due.days })} data-testid="due-on" />
            Due date
          </label>
          {due.on && (
            <>
              {rush ? (
                <span>one minute after you create it,</span>
              ) : (
                <>
                  <span>in</span>
                  <Num value={due.days} min={1} max={29} label="Days until it is due" testId="due-days" onChange={(n) => onDue({ ...due, days: Math.round(n) })} />
                  <span>days,</span>
                </>
              )}
              <span>later</span>
              <Num value={due.bps / 100} max={25} label="Added after the due date, in percent" testId="late-percent" onChange={(n) => onDue({ ...due, bps: Math.round(n * 100) })} />
              <span>% more</span>
              {!rush && !early.on && (
                <button type="button" className="text-[12px] text-cobalt underline" onClick={() => onDue({ on: true, days: MINUTE, bps: due.bps || 500 })} data-testid="due-rush">
                  try it: due in one minute
                </button>
              )}
            </>
          )}
        </div>
      </div>
      <p className={`mt-1 text-[12px] ${problem ? "text-brick" : "text-ink-faint"}`}>
        {problem ?? (early.on ? "The client sends the full amount. If it arrives in time, the contract returns the discount in the same transaction." : "The contract applies these on its own. They cannot change after the invoice is created.")}
      </p>
    </div>
  );
}

import { useState, type ReactNode } from "react";
import { RECOVERY_DOWNLOAD_URL, RECOVERY_URL, explorerAccount, explorerTx } from "../api";

export function Card({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <section className={`min-w-0 rounded-xl border border-line bg-white ${className}`}>{children}</section>;
}

export function CardHeader({ title, subtitle, right }: { title: string; subtitle?: ReactNode; right?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-3 border-b border-line px-5 py-4">
      <div className="min-w-0">
        <h3 className="text-[15px] font-semibold tracking-tight text-ink">{title}</h3>
        {subtitle && <p className="mt-0.5 text-[13px] text-ink-faint">{subtitle}</p>}
      </div>
      {right}
    </div>
  );
}

type Tone = "ink" | "forest" | "cobalt" | "ochre" | "brick" | "muted";

const toneClass: Record<Tone, string> = {
  ink: "bg-ink text-white border-ink",
  forest: "bg-forest-wash text-forest border-forest/25",
  cobalt: "bg-cobalt-wash text-cobalt border-cobalt/25",
  ochre: "bg-ochre-wash text-ochre border-ochre/25",
  brick: "bg-brick-wash text-brick border-brick/25",
  muted: "bg-paper text-ink-soft border-line",
};

export function Badge({ tone = "muted", children }: { tone?: Tone; children: ReactNode }) {
  return (
    <span className={`inline-flex items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] font-semibold ${toneClass[tone]}`}>
      {children}
    </span>
  );
}

const statusTone: Record<string, Tone> = {
  Draft: "muted",
  Funded: "ochre",
  PartiallyReleased: "cobalt",
  Completed: "forest",
  Refunded: "brick",
};

export function StatusPill({ status }: { status: string }) {
  const label = status === "PartiallyReleased" ? "Partially Released" : status;
  return <Badge tone={statusTone[status] ?? "muted"}>{label}</Badge>;
}

type Variant = "primary" | "secondary" | "cobalt" | "forest" | "ghost";

const variantClass: Record<Variant, string> = {
  primary: "bg-ink text-white hover:bg-black border-ink",
  secondary: "bg-white text-ink hover:bg-paper border-line",
  cobalt: "bg-cobalt text-white hover:bg-blue-800 border-cobalt",
  forest: "bg-forest text-white hover:bg-emerald-800 border-forest",
  ghost: "bg-transparent text-ink-soft hover:text-ink border-transparent",
};

export function Button({
  children,
  onClick,
  variant = "primary",
  disabled,
  busy,
  type = "button",
  className = "",
  testId,
}: {
  children: ReactNode;
  onClick?: () => void;
  variant?: Variant;
  disabled?: boolean;
  busy?: boolean;
  type?: "button" | "submit";
  className?: string;
  testId?: string;
}) {
  return (
    <button
      type={type}
      onClick={onClick}
      disabled={disabled || busy}
      data-testid={testId}
      className={`inline-flex items-center justify-center gap-2 rounded-lg border px-3.5 py-2 text-[13px] font-semibold transition disabled:cursor-not-allowed disabled:opacity-50 ${variantClass[variant]} ${className}`}
    >
      {busy && <span className="h-3 w-3 animate-spin rounded-full border-2 border-current border-t-transparent" />}
      {children}
    </button>
  );
}

export function short(s: string, head = 6, tail = 6): string {
  return s.length <= head + tail + 3 ? s : `${s.slice(0, head)}...${s.slice(-tail)}`;
}

export function TxLink({ hash, label }: { hash: string; label?: string }) {
  return (
    <a className="mono text-[12px] text-cobalt underline-offset-2 hover:underline" href={explorerTx(hash)} target="_blank" rel="noreferrer">
      {label ?? short(hash, 8, 8)}
    </a>
  );
}

export function AddressLink({ address, head = 6, tail = 6 }: { address: string; head?: number; tail?: number }) {
  return (
    <a className="mono text-[12px] text-cobalt underline-offset-2 hover:underline" href={explorerAccount(address)} target="_blank" rel="noreferrer" title={address}>
      {short(address, head, tail)}
    </a>
  );
}

export function CopyButton({ text, label = "Copy", testId }: { text: string; label?: string; testId?: string }) {
  const [done, setDone] = useState(false);
  return (
    <Button
      variant="secondary"
      testId={testId}
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        });
      }}
    >
      {done ? "Copied" : label}
    </Button>
  );
}

/** "Copy Pay Link" and "Open Client Checkout" for one invoice. */
export function PayLinkButtons({ invoiceId, link }: { invoiceId: number | string; link: string }) {
  return (
    <>
      <CopyButton text={link} label="Copy Pay Link" testId={`copy-pay-link-${invoiceId}`} />
      <a
        className="inline-flex items-center justify-center rounded-lg border border-line bg-white px-3.5 py-2 text-[13px] font-semibold text-ink hover:bg-paper"
        href={link}
        target="_blank"
        rel="noreferrer"
        data-testid={`open-checkout-${invoiceId}`}
      >
        Open Client Checkout
      </a>
    </>
  );
}

/** "Share Verified Receipt" (copies `/?receipt=<id>`) and a link that opens it. */
export function ShareReceiptButtons({ invoiceId, link }: { invoiceId: number | string; link: string }) {
  return (
    <>
      <CopyButton text={link} label="Share Verified Receipt" testId={`share-receipt-${invoiceId}`} />
      <a
        className="inline-flex items-center justify-center rounded-lg border border-forest/30 bg-forest-wash px-3.5 py-2 text-[13px] font-semibold text-forest hover:border-forest"
        href={link}
        target="_blank"
        rel="noreferrer"
        data-testid={`open-receipt-${invoiceId}`}
      >
        Open Verified Receipt
      </a>
    </>
  );
}

/** Offline refund exit page: works from file:// even if Paidmark's servers are gone. */
export function RecoveryDownload({ withOpen = false }: { withOpen?: boolean }) {
  const cls = "inline-flex items-center justify-center rounded-lg border border-line bg-white px-3.5 py-2 text-[13px] font-semibold text-ink hover:bg-paper";
  return (
    <>
      <a className={cls} href={RECOVERY_DOWNLOAD_URL} download="paidmark-refund-exit.html" data-testid="download-recovery">
        Download Offline Recovery HTML
      </a>
      {withOpen && (
        <a className={cls} href={RECOVERY_URL} target="_blank" rel="noreferrer" data-testid="open-recovery">
          Open Recovery Page
        </a>
      )}
    </>
  );
}

export function KV({ k, v }: { k: string; v: ReactNode }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-4 py-1.5 text-[13px]">
      <span className="text-ink-faint">{k}</span>
      <span className="num ml-auto min-w-0 text-right text-ink">{v}</span>
    </div>
  );
}

export function ErrorNote({ error }: { error: string | null }) {
  if (!error) return null;
  return <p className="rounded-lg border border-brick/25 bg-brick-wash px-3 py-2 text-[13px] text-brick break-anywhere">{error}</p>;
}

export function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return (
    <label className="block">
      <span className="mb-1 block text-[12px] font-semibold uppercase tracking-wide text-ink-faint">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-[12px] text-ink-faint">{hint}</span>}
    </label>
  );
}

export const inputBase =
  "rounded-lg border border-line bg-white px-3 py-2 text-[14px] text-ink outline-none focus:border-cobalt focus:ring-2 focus:ring-cobalt/15 num";
export const inputClass = `${inputBase} w-full`;

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  testIdPrefix,
}: {
  value: T;
  options: { value: T; label: string }[];
  onChange: (v: T) => void;
  testIdPrefix?: string;
}) {
  return (
    <div className="inline-flex rounded-lg border border-line bg-paper p-0.5">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          onClick={() => onChange(o.value)}
          data-testid={testIdPrefix ? `${testIdPrefix}-${o.value}` : undefined}
          aria-pressed={value === o.value}
          className={`rounded-md px-3 py-1.5 text-[13px] font-semibold transition ${value === o.value ? "bg-ink text-white shadow-sm" : "text-ink-faint hover:text-ink"}`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

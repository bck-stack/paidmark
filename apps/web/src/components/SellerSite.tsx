import { useEffect, useState } from "react";
import { normalizeDomain, sellerToml, type SellerCheck } from "@paidmark/sdk/browser";
import { api } from "../api";
import { useMode } from "../mode";
import { sellerHistory } from "../paidSellers";
import { rememberSellerSite, sellerSiteOf } from "../sellerSite";
import { Badge, Button, CopyButton, ErrorNote, Field, inputClass } from "./ui";

/** Asks once per invoice which website stands behind its creator. `named` comes from the payment link. */
export function useSellerCheck(account: string | null, named: string | null): [SellerCheck | null, () => void] {
  const [check, setCheck] = useState<SellerCheck | null>(null);
  const [again, setAgain] = useState(0);
  useEffect(() => {
    if (!account) return;
    let live = true;
    api.sellerCheck(account, named, again > 0).then(
      (c) => live && setCheck(c),
      (e: unknown) => live && setCheck({ account, domain: named, status: named ? "unreachable" : "none", reason: e instanceof Error ? e.message : String(e) }),
    );
    return () => {
      live = false;
    };
  }, [account, named, again]);
  return [check, () => setAgain((n) => n + 1)];
}

/** Next to the seller on the client's page: which website vouches for this account. */
export function SellerSiteLine({ check, onRetry }: { check: SellerCheck | null; onRetry: () => void }) {
  if (!check) return null;
  if (check.status === "verified") {
    return (
      <p className="mt-1 text-[12px] text-forest" data-testid="seller-site">
        <span className="font-semibold">{check.domain}</span> confirms on its website that this account is its own.
      </p>
    );
  }
  if (check.status === "unreachable") {
    return (
      <p className="mt-1 text-[12px] text-ochre" data-testid="seller-site">
        {check.domain} could not be asked whether this account is its own ({check.reason}). Ask the seller before you pay.{" "}
        <button type="button" className="font-semibold underline" onClick={onRetry}>
          Try again
        </button>
      </p>
    );
  }
  if (check.status === "none") {
    return (
      <p className="mt-1 text-[12px] text-ink-faint" data-testid="seller-site">
        No website confirms this seller. Pay only if you got this link from them yourself.
      </p>
    );
  }
  return null;
}

/** Next to the seller while an invoice is unpaid: whether this browser has paid the same account before. */
export function SellerHistoryLine({ account, site }: { account: string; site: string | null }) {
  const h = sellerHistory(account, site);
  if (h.kind === "empty") return null;
  if (h.kind === "known") {
    return (
      <p className="mt-1 text-[12px] text-forest" data-testid="seller-history">
        You have paid this account before (invoice #{h.lastInvoice}).
      </p>
    );
  }
  return (
    <p className="mt-1 text-[12px] text-ochre" data-testid="seller-history">
      {h.kind === "moved" ? (
        <>
          You paid {site} before, at another account ({h.before.slice(0, 5)}...{h.before.slice(-4)}, invoice #{h.lastInvoice}). Its website now names this one. If nobody told you about the change, ask first.
        </>
      ) : (
        "You have never paid this account from this browser. If you know this seller, the account has changed: ask before you pay."
      )}
    </p>
  );
}

/** Replaces the ways to pay when the link names a website that does not know this account. */
export function SellerMismatch({ check, onRetry }: { check: SellerCheck; onRetry: () => void }) {
  return (
    <div className="space-y-2 rounded-lg border border-brick/40 bg-brick-wash p-4 text-[14px]" role="alert" data-testid="seller-mismatch">
      <p className="font-bold text-brick">Do not pay this invoice.</p>
      <p className="text-ink-soft">
        The link says it comes from <strong>{check.domain}</strong>, but that website does not confirm the account that gets the money{check.reason ? ` (${check.reason})` : ""}. Somebody may have copied or changed the invoice. Contact {check.domain} in a way you
        already know.
      </p>
      <Button variant="secondary" onClick={onRetry} testId="seller-recheck">
        Check again
      </Button>
    </div>
  );
}

/** The seller's side: names its website once, puts two lines on it, and its payment links carry the name from then on. */
export function SellerSiteSetup({ account }: { account: string }) {
  const plain = useMode().mode === "plain";
  const [raw, setRaw] = useState(sellerSiteOf(account) ?? "");
  const [check, setCheck] = useState<SellerCheck | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const domain = normalizeDomain(raw);
  const saved = sellerSiteOf(account);
  const lines = sellerToml([account]);

  const verify = async () => {
    if (!domain) return;
    setBusy(true);
    setError(null);
    try {
      const c = await api.sellerCheck(account, domain, true);
      setCheck(c);
      if (c.status === "verified") rememberSellerSite(account, domain);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <details className="rounded-lg border border-line px-4 py-3 text-[13px]" data-testid="seller-site-setup">
      <summary className="cursor-pointer font-semibold select-none">
        {saved ? (
          <>
            Your links say <span className="text-forest">{saved}</span>
          </>
        ) : plain ? (
          "Show your clients that the invoice is really yours"
        ) : (
          "Link this account to your website (SEP-1 ACCOUNTS)"
        )}
      </summary>
      <div className="mt-3 space-y-3">
        <p className="text-ink-soft">
          Your website confirms your account, so a copied invoice with another account gives itself away: the client is told not to pay and the pay buttons disappear.
        </p>
        <Field label="Your website">
          <input className={inputClass} value={raw} onChange={(e) => setRaw(e.target.value)} placeholder="studio.example" spellCheck={false} autoComplete="off" data-testid="seller-site-input" />
        </Field>
        <div className="rounded-lg border border-line bg-paper p-3">
          <div className="flex items-center justify-between gap-2">
            <p className="text-[12px] text-ink-soft">
              Put this file at <span className="mono break-all">{domain ?? "your-website"}/.well-known/stellar.toml</span>
            </p>
            <CopyButton text={lines} label="Copy" />
          </div>
          <pre className="mono mt-2 text-[11px] break-all whitespace-pre-wrap text-ink">{lines}</pre>
        </div>
        <Button variant="secondary" onClick={() => void verify()} busy={busy} disabled={!domain || busy} testId="seller-site-check">
          Check my website
        </Button>
        {check && (
          <p className="flex flex-wrap items-center gap-2" data-testid="seller-site-result">
            {check.status === "verified" ? (
              <>
                <Badge tone="forest">Confirmed</Badge> New payment links name {check.domain}.
              </>
            ) : check.status === "mismatch" ? (
              <>
                <Badge tone="ochre">Not yet</Badge> {check.reason ? `${check.domain}: ${check.reason}.` : `${check.domain} answers, but its file does not list this account.`}
              </>
            ) : (
              <>
                <Badge tone="ochre">Not yet</Badge> {check.reason}
              </>
            )}
          </p>
        )}
        <ErrorNote error={error} />
      </div>
    </details>
  );
}

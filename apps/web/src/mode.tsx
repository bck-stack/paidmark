import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";

/**
 * Plain English vs Technical copy. Persisted in localStorage and mirrored
 * in the `?mode=plain|technical` URL parameter; Plain is the default.
 */
export type Mode = "plain" | "technical";

const STORAGE_KEY = "waybill-mode";

function readInitialMode(): Mode {
  const fromUrl = new URLSearchParams(window.location.search).get("mode");
  if (fromUrl === "plain" || fromUrl === "technical") return fromUrl;
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (stored === "plain" || stored === "technical") return stored;
  } catch {
    /* storage blocked */
  }
  return "plain";
}

export const COPY = {
  plain: {
    headerTagline: "Get paid in USDC in about 5 seconds",
    networkBadge: "Live on Stellar",
    testnetBadge: "Test money only",
    eyebrow: "Invoicing for freelancers and studios",
    heroTitle: "Bill in euros. Get paid in USDC.",
    heroSubtitle:
      "Send one link. Your client pays in USDC, a dollar stablecoin, with FaceID instead of a wallet, zero gas fees and no memo codes. The euro amount is converted at the live rate, and once you approve a milestone, the split hits contractor and tax accounts in about 5 seconds.",
    heroNote: "Everything below runs live on the Stellar test network with test money.",
    tabs: { passkey: "1. Sign in with FaceID", invoice: "2. Bill a Client", escrow: "3. Get Paid & Split", proofs: "4. Proof It Is Real" },
    selfTestTitle: "Check that it all works live (5 seconds)",
    selfTestSubtitle: "Reads the live contracts without sending money. Costs nothing.",
    selfTestLabels: [
      "Live euro, dollar and XLM exchange rates",
      "One payment address per invoice",
      "FaceID-style signature checked by the contract",
      "Protection against bad exchange rates",
      "Network fees covered for your client",
    ],
    telemetry: { network: "Stellar test network", eurUsd: "EUR/USD", sponsorOn: "Fees covered (clients pay $0)", sponsorLow: "Fee sponsor low" },
    liveStats: "Live Stats",
    invoiceBuilderSubtitle: "Bill in EUR or USD. Your client pays in USDC (digital dollars) by default, or in XLM, at today's live rate.",
    quoteTitle: "Live exchange rate",
    quoteSubtitle: "Today's rate from the Reflector price feed, locked when your client pays",
    depositLabel: "Payment address for this invoice",
    invoicesTitle: "Your invoices",
    proofsContractsTitle: "Live contracts",
    webhooks: {
      subtitle: "Every invoice update is sealed with a secret key, so your accounting tool can prove it really came from Waybill.",
      emit: "Send Test Webhook",
      verify: "Verify Signature",
      tamper: "Tamper 1 Byte",
      keyLabel: "Key ID (the secret itself is never shown)",
      signatureLabel: "Signature",
      payloadLabel: "Message",
      empty: "No webhooks yet. Send a test one; it creates no payment.",
      validNote: "The message is exactly what Waybill sent.",
      invalidNote: "One character changed, so the signature no longer matches. A receiver would reject this message.",
      eventLabels: {
        "invoice.created": "Invoice sent",
        "invoice.funded": "Payment received",
        "milestone.released": "Milestone paid out",
        "invoice.completed": "Invoice completed",
        "invoice.requoted": "Rate updated",
        "invoice.refunded": "Refunded",
        "invoice.reconciled": "Wallet payment matched",
      } as Record<string, string>,
    },
  },
  technical: {
    headerTagline: "Stablecoin invoicing and milestone escrow",
    networkBadge: "Protocol 30",
    testnetBadge: "Testnet only",
    eyebrow: "Stellar Hacks: Full Orbit",
    heroTitle: "Seed-free, gasless, memo-less stablecoin invoicing on Stellar Protocol 30.",
    heroSubtitle:
      "EUR or USD invoices settled in Circle USDC (or XLM) at a locked rate from the Reflector fiat EUR/USD feed, cross-checked against Chainlink and RedStone, CAP-51 WebAuthn secp256r1 passkey smart accounts as seller and buyer identity, FeeBumpTransaction sponsorship, CAP-84 W... invoice routing and milestone escrow with atomic splits and a refund path for misdirected deposits.",
    heroNote: "Every button below runs against contracts deployed on Stellar Testnet.",
    tabs: { passkey: "1. Passkey Wallet", invoice: "2. Issue & Fund Invoice", escrow: "3. Milestones & Escrow", proofs: "4. On-Chain Proofs" },
    selfTestTitle: "5-second self-test",
    selfTestSubtitle: "Read-only simulations against the deployed Testnet contracts. Spends 0 XLM.",
    selfTestLabels: [
      "Reflector EUR/USD, USDC, XLM + Chainlink and RedStone cross-check",
      "CAP-84 W... invoice lookup",
      "On-chain WebAuthn secp256r1 verification",
      "Slippage guard rejection (SlippageExceeded)",
      "Fee-bump sponsor readiness",
    ],
    telemetry: { network: "Stellar Testnet Protocol", eurUsd: "Reflector EUR/USD", sponsorOn: "Gas Sponsor Active (0 XLM User Fee)", sponsorLow: "Gas Sponsor Low" },
    liveStats: "Live Stats",
    invoiceBuilderSubtitle: "Denominate in EUR or USD, settle in USDC (default) or XLM, priced live by the Reflector SEP-40 fiat and crypto feeds and cross-checked against Chainlink (EUR) and RedStone (XLM, USDC).",
    quoteTitle: "Live Reflector FX quote",
    quoteSubtitle: "waybill-fx-guard.quote_settlement simulation, rounded up by 1 stroop",
    depositLabel: "CAP-84 W... deposit address",
    invoicesTitle: "Testnet invoices",
    proofsContractsTitle: "Deployed contracts",
    webhooks: {
      subtitle: "HMAC-SHA256 over the raw UTF-8 payload, sent as X-Waybill-Signature-256: sha256=<hex>, checked with timingSafeEqual.",
      emit: "Emit Test Webhook",
      verify: "Verify HMAC-SHA256",
      tamper: "Tamper 1 Byte",
      keyLabel: "Key fingerprint (one-way SHA-256)",
      signatureLabel: "X-Waybill-Signature-256",
      payloadLabel: "payloadJson (signed bytes)",
      empty: "No events yet. Emit a synthetic invoice.funded event; no transaction is submitted.",
      validNote: "HMAC-SHA256 of the exact payload bytes matches the header.",
      invalidNote: "1 byte flipped in invoiceId; the recomputed HMAC no longer matches, so timingSafeEqual fails.",
      eventLabels: {} as Record<string, string>,
    },
  },
} as const;

export type Copy = (typeof COPY)[Mode];

interface ModeValue {
  mode: Mode;
  setMode: (m: Mode) => void;
  copy: Copy;
}

const ModeContext = createContext<ModeValue>({ mode: "plain", setMode: () => undefined, copy: COPY.plain });

export function ModeProvider({ children }: { children: ReactNode }) {
  const [mode, setModeState] = useState<Mode>(readInitialMode);

  const setMode = useCallback((m: Mode) => {
    setModeState(m);
    try {
      window.localStorage.setItem(STORAGE_KEY, m);
    } catch {
      /* storage blocked */
    }
    const url = new URL(window.location.href);
    url.searchParams.set("mode", m);
    window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.mode = mode;
  }, [mode]);

  const value = useMemo(() => ({ mode, setMode, copy: COPY[mode] }), [mode, setMode]);
  return <ModeContext.Provider value={value}>{children}</ModeContext.Provider>;
}

export function useMode(): ModeValue {
  return useContext(ModeContext);
}

/** Keeps the current mode when linking to another view of the app. */
export function withMode(href: string, mode: Mode): string {
  const url = new URL(href, window.location.origin);
  url.searchParams.set("mode", mode);
  return `${url.pathname}${url.search}`;
}

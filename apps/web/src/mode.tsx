import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { fromE7 } from "@paidmark/sdk/browser";

/**
 * Plain English vs Technical copy. Persisted in localStorage and mirrored
 * in the `?mode=plain|technical` URL parameter; Plain is the default.
 */
export type Mode = "plain" | "technical";

const STORAGE_KEY = "paidmark-mode";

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
    headerTagline: "Get paid in about 5 seconds",
    testnetBadge: "Test money only",
    heroTitle: "Your client pays. The file opens.",
    heroSubtitle:
      "Bill in euros and send one link. The client sees your finished work locked and approves it with a fingerprint. The file opens on their device, which checks every piece of it: all right, and you are paid; one wrong, and the money goes back.",
    /** The same on a phone, where the button has to be in sight. */
    heroShort: "Send one link. Your client sees the work locked and approves it with a fingerprint. One wrong piece, and the money goes back.",
    heroPoints: [
      ["A wrong payment comes back.", "Every invoice has its own address and needs no memo. Whatever is sent above the amount returns in the transaction that pays the invoice."],
      ["Euros stay euros.", "One euro is one EURC, or the client pays USDC at today's rate. No wallet, no fee."],
      ["Fair to both sides.", "The client looks before approving, and a broken file proves itself to the contract. A studio that hears nothing for 7 days can collect."],
    ],
    tabs: { passkey: "1. Sign in with Face ID", invoice: "2. Bill a Client", escrow: "3. Get Paid & Split", proofs: "4. Proof It Is Real" },
    selfTestTitle: "Check that it all works live (5 seconds)",
    selfTestSubtitle: "Reads the live contracts without sending money. Costs nothing.",
    selfTestLabels: [
      "Live euro, dollar and XLM exchange rates",
      "One payment address per invoice",
      "Face ID-style signature checked by the contract",
      "Protection against bad exchange rates",
      "Network fees covered for your client",
    ],
    telemetry: { network: "Stellar test network", eurUsd: "EUR/USD", sponsorOn: "Fees covered (clients pay $0)", sponsorLow: "Fee sponsor low" },
    liveStats: "Live Stats",
    invoiceBuilderSubtitle: "Bill in EUR or USD. An invoice in euros is paid in EURC (digital euros), one to one. USDC (digital dollars) and XLM are paid at today's live rate.",
    quoteTitle: "Live exchange rate",
    quoteSubtitle: "Today's rate from the Reflector price feed, locked when your client pays",
    depositLabel: "This invoice's address on chain",
    invoicesTitle: "Your invoices",
    proofsContractsTitle: "Live contracts",
    webhooks: {
      subtitle: "Every invoice update is sealed with a secret key, so your accounting tool can prove it really came from Paidmark.",
      emit: "Send Test Webhook",
      verify: "Verify Signature",
      tamper: "Tamper 1 Byte",
      keyLabel: "Key ID (the secret itself is never shown)",
      signatureLabel: "Signature",
      payloadLabel: "Message",
      empty: "No webhooks yet. Send a test one; it creates no payment.",
      validNote: "The message is exactly what Paidmark sent.",
      invalidNote: "One character changed, so the signature no longer matches. A receiver would reject this message.",
      eventLabels: {
        "invoice.created": "Invoice sent",
        "invoice.funded": "Payment received",
        "milestone.released": "Milestone paid out",
        "invoice.completed": "Invoice completed",
        "invoice.requoted": "Rate updated",
        "invoice.refunded": "Refunded",
        "invoice.reconciled": "Wallet payment matched",
        "milestone.delivered": "Work delivered",
        "milestone.disputed": "Milestone disputed",
        "milestone.dispute_resolved": "Dispute resolved",
        "milestone.split_offered": "Split offered",
        "milestone.offer_sealed": "Offer sealed",
        "milestone.offers_opened": "Sealed offers opened",
        "milestone.awarded": "Money set aside for the file",
        "milestone.opened": "File opened",
        "milestone.bad_file": "Bad file proven, money back",
        "milestone.never_opened": "Key never came, money back",
        "invoice.overpayment_returned": "Overpayment returned",
        "milestone.split": "Milestone split",
        "invoice.caught_up": "State after a long pause",
      } as Record<string, string>,
    },
  },
  technical: {
    headerTagline: "Stablecoin invoicing and milestone escrow",
    testnetBadge: "Testnet only",
    heroTitle: "A fair exchange of a file for money, settled by the contract.",
    heroSubtitle:
      "The delivery is sealed in 4 KB pieces (SHA-256 in counter mode) under a Merkle root on the ledger. release_milestone sets the money aside, open_delivery publishes the key, and the client's device checks every piece. settle_delivery pays the studio; prove_bad_piece opens one piece inside the contract and refunds the client. Accounts are passkeys (CAP-51); invoices settle 1:1 in EURC, or in USDC at a live rate.",
    heroShort: "release_milestone sets the money aside, open_delivery publishes the key, and the client's device checks every piece. prove_bad_piece refunds the client.",
    heroPoints: [
      ["fund_from_box(invoice, payer):", "a plain transfer to a contract address derived from both funds the invoice without a memo or a signature, and any excess returns to that payer in the same transaction."],
      ["mark_milestone_delivered(file_hash, key_hash, pieces_root):", "a 7-day review window with dispute_milestone for the payer, then a permissionless claim. A dispute ends by offer_split from both sides, by the arbiter the invoice names, or at its deadline by the split it fixed at creation (settle_lapsed_dispute)."],
    ],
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
    invoiceBuilderSubtitle: "Denominate in EUR or USD, settle in EURC (EUR only, face value, the default), USDC or XLM, the last two priced live by the Reflector SEP-40 fiat and crypto feeds and cross-checked against Chainlink (EUR) and RedStone (XLM, USDC).",
    quoteTitle: "Live Reflector FX quote",
    quoteSubtitle: "paidmark-fx-guard.quote_settlement simulation, rounded up to a whole stroop",
    depositLabel: "CAP-84 W... invoice address",
    invoicesTitle: "Testnet invoices",
    proofsContractsTitle: "Deployed contracts",
    webhooks: {
      subtitle: "HMAC-SHA256 over the raw UTF-8 payload, sent as X-Paidmark-Signature-256: sha256=<hex>, checked with timingSafeEqual.",
      emit: "Emit Test Webhook",
      verify: "Verify HMAC-SHA256",
      tamper: "Tamper 1 Byte",
      keyLabel: "Key fingerprint (one-way SHA-256)",
      signatureLabel: "X-Paidmark-Signature-256",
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

/** Plain mode shows an amount of money with two digits, rounded; the other one shows what the ledger holds. */
export function useAmount(): (units: bigint | string | number, digits?: number) => string {
  const { mode } = useMode();
  return useCallback(
    (units, digits = 7) => {
      const v = BigInt(units);
      const cents = fromE7(v < 0n ? v - 50_000n : v + 50_000n, 2);
      // An amount below half a cent is still an amount.
      return mode === "plain" && (v === 0n || !/^-?0\.00$/.test(cents)) ? cents : fromE7(v, digits);
    },
    [mode],
  );
}

/** Keeps the current mode when linking to another view of the app. */
export function withMode(href: string, mode: Mode): string {
  const url = new URL(href, window.location.origin);
  url.searchParams.set("mode", mode);
  return `${url.pathname}${url.search}`;
}

/**
 * The first page with the title, text and picture that a chat or a mail shows
 * when someone pastes a link. A pay link says what it is before it is opened;
 * the part after `#`, which opens a locked delivery, never reaches this server.
 */
const PLAIN = {
  title: "Paidmark: your client pays, the file opens",
  text: "Bill in euros and send one link. Your client sees the finished work locked, approves it with a fingerprint, and that one payment opens the file. Stellar Testnet.",
};

const numeric = (v: unknown): string | null => (typeof v === "string" && /^\d{1,12}$/.test(v) ? v : null);

/** What a link to this page is about, from its address alone. */
export function linkCard(query: Record<string, unknown>): { title: string; text: string } {
  const invoice = numeric(query.invoice);
  if (invoice) return { title: `Invoice #${invoice} on Paidmark`, text: "See the finished work before you pay. Pay without an app or a wallet; nothing goes out until you approve. Stellar Testnet, test money only." };
  const receipt = numeric(query.receipt);
  if (receipt) return { title: `Receipt for invoice #${receipt} on Paidmark`, text: "Every amount on it can be checked against the Stellar Testnet ledger." };
  if (query.view === "work") return { title: "The work is finished. Look at it, then press your finger.", text: "One press opens the file. If it is not the one you were promised, the money comes back. Test money, no app, no sign-up." };
  return PLAIN;
}

const attr = (s: string): string => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function pageFor(html: string, origin: string, query: Record<string, unknown>): string {
  const { title, text } = linkCard(query);
  const tags = [
    `<meta property="og:type" content="website" />`,
    `<meta property="og:site_name" content="Paidmark" />`,
    `<meta property="og:title" content="${attr(title)}" />`,
    `<meta property="og:description" content="${attr(text)}" />`,
    `<meta property="og:image" content="${attr(origin)}/og.png" />`,
    `<meta property="og:image:width" content="1200" />`,
    `<meta property="og:image:height" content="630" />`,
    `<meta name="twitter:card" content="summary_large_image" />`,
  ].join("\n    ");
  return html
    .replace(/<title>[^<]*<\/title>/, () => `<title>${attr(title)}</title>`)
    .replace(/<meta name="description"[^>]*>/, () => `<meta name="description" content="${attr(text)}" />`)
    .replace("</head>", () => `  ${tags}\n  </head>`);
}

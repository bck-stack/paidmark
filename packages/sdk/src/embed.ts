/**
 * Embeddable "Pay with Paidmark" button. Browser safe.
 *
 * `paidmarkButtonScript()` is the source served at `GET /embed/paidmark-button.js`:
 * no dependencies, no `innerHTML`. It reads `data-invoice` (digits only) and
 * the optional `data-label` from its own `<script>` tag and inserts one styled
 * link to `<origin>/?invoice=<id>` right after the tag, where `<origin>` is
 * the origin the script was loaded from. `data-locked` turns the link into a
 * card with the blurred file and the state of the sale; its value is the
 * secret of the client's link, or empty.
 */

export const EMBED_SCRIPT_PATH = "/embed/paidmark-button.js";
export const EMBED_DEFAULT_LABEL = "Pay with Paidmark";

const BUTTON_CSS = [
  "display:inline-flex",
  "align-items:center",
  "gap:8px",
  "padding:10px 18px",
  "border-radius:10px",
  "background:#0f172a",
  "color:#fff",
  "font:600 14px/1.2 system-ui,-apple-system,Segoe UI,Roboto,sans-serif",
  "text-decoration:none",
  "border:1px solid #1e293b",
  "box-shadow:0 1px 2px rgba(0,0,0,.2)",
].join(";");

/** What `GET /embed/locked/:id` tells a website about an invoice. */
export interface LockedSale {
  invoiceId: number;
  /** unpaid; paid, nothing delivered yet; delivered and locked; paid out and open; cancelled or refunded. */
  state: "unpaid" | "working" | "locked" | "open" | "ended";
  label: string;
  /** What this step is worth, in the currency of the invoice. */
  amount: string;
  /** The blurred preview as a data URL, for a page that has the secret of the client's link. */
  preview: string | null;
}

export const EMBED_LOCKED_PATH = "/embed/locked";
/** Text of the link for each state; `$` stands for the amount. */
const LOCKED_LABELS: Record<LockedSale["state"], string> = {
  unpaid: "Pay $ and lock it in",
  working: "Paid. The file is on its way",
  locked: "Look closer, approve and open it",
  open: "Paid. Open the file",
  ended: "This sale has ended",
};
const CARD_CSS = "display:inline-block;width:100%;max-width:360px;overflow:hidden;border:1px solid #cbd5e1;border-radius:14px;background:#fff;color:#0f172a;font:400 14px/1.4 system-ui,-apple-system,Segoe UI,Roboto,sans-serif";
const ROW_CSS = "display:flex;justify-content:space-between;gap:12px;padding:12px 14px 10px";
const POLL_MS = 4_000;
/** The card stops asking after half an hour. */
const POLL_TIMES = 450;

/**
 * Source of the script. Without `data-locked` it makes no request. With it,
 * the button grows into a card that follows one sale: the blurred file, what
 * it costs, and the next step. Paying and opening happen on Paidmark's own
 * page, never inside another website.
 */
export function paidmarkButtonScript(): string {
  return `/* Paidmark "Pay with Paidmark" button. 0 dependencies. 0 network requests, unless data-locked asks for the state of a locked file. */
(function () {
  var s = document.currentScript;
  if (!s || !s.parentNode) return;
  var id = String(s.getAttribute("data-invoice") || "").replace(/[^0-9]/g, "");
  if (!id) return;
  var origin;
  try { origin = new URL(s.src).origin; } catch (e) { return; }
  var secret = s.getAttribute("data-locked");
  var a = document.createElement("a");
  a.href = origin + "/?invoice=" + id + (secret ? "#k=" + encodeURIComponent(secret) : "");
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  a.textContent = s.getAttribute("data-label") || ${JSON.stringify(EMBED_DEFAULT_LABEL)};
  a.setAttribute("data-paidmark-invoice", id);
  a.style.cssText = ${JSON.stringify(BUTTON_CSS)};
  if (secret === null) { s.parentNode.insertBefore(a, s.nextSibling); return; }

  var labels = ${JSON.stringify(LOCKED_LABELS)};
  var card = document.createElement("div"), img = document.createElement("img"), row = document.createElement("div");
  var what = document.createElement("span"), price = document.createElement("strong");
  card.style.cssText = ${JSON.stringify(CARD_CSS)};
  row.style.cssText = ${JSON.stringify(ROW_CSS)};
  img.style.cssText = "display:none;width:100%";
  img.alt = "The finished file, blurred until it is paid";
  a.style.cssText += ";display:block;margin:0 14px 14px;text-align:center";
  row.appendChild(what); row.appendChild(price);
  card.appendChild(img); card.appendChild(row); card.appendChild(a);
  s.parentNode.insertBefore(card, s.nextSibling);
  var left = ${POLL_TIMES};
  // The server gets a pass made from the secret, not the secret itself.
  var pass = Promise.resolve(secret);
  if (secret.indexOf("p_") === 0) pass = !window.crypto || !crypto.subtle ? Promise.resolve("") : crypto.subtle.digest("SHA-256", new TextEncoder().encode("paidmark-link-pass|" + secret)).then(function (h) {
    return btoa(String.fromCharCode.apply(null, new Uint8Array(h))).split("+").join("-").split("/").join("_").split("=")[0];
  });
  function show(d) {
    card.setAttribute("data-state", d.state);
    what.textContent = d.label;
    price.textContent = d.amount;
    a.textContent = labels[d.state].replace("$", d.amount);
    if (d.preview && d.preview.indexOf("data:image/") === 0) { img.src = d.preview; img.style.display = "block"; }
  }
  function look() {
    if (!card.isConnected || left-- <= 0) return;
    if (document.hidden) { setTimeout(look, ${POLL_MS}); return; }
    pass.then(function (p) { return fetch(origin + "${EMBED_LOCKED_PATH}/" + id, p ? { headers: { "x-paidmark-link": p } } : {}); })
      .then(function (r) { if (!r.ok) throw r.status; return r.json(); })
      .then(function (d) { show(d); if (d.state !== "open" && d.state !== "ended") setTimeout(look, ${POLL_MS}); })
      .catch(function () { setTimeout(look, ${POLL_MS * 3}); });
  }
  look();
})();
`;
}

function escapeAttr(v: string): string {
  return v.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Copyable HTML snippet that renders the button for one invoice, or with a client's link secret the card of the locked file. */
export function paidmarkEmbedSnippet(origin: string, invoiceId: number | string, label?: string, lockedSecret?: string | null): string {
  const id = String(invoiceId).replace(/[^0-9]/g, "");
  if (!id) throw new Error("invoice id must be numeric");
  const base = origin.replace(/\/+$/, "");
  const labelAttr = label ? ` data-label="${escapeAttr(label)}"` : "";
  const lockedAttr = lockedSecret === undefined ? "" : ` data-locked="${escapeAttr(lockedSecret ?? "")}"`;
  return `<script src="${escapeAttr(base)}${EMBED_SCRIPT_PATH}" data-invoice="${id}"${labelAttr}${lockedAttr} async></script>`;
}

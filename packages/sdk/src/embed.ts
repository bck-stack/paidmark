/**
 * Embeddable "Pay with Paidmark" button. Browser safe.
 *
 * `paidmarkButtonScript()` is the source served at `GET /embed/paidmark-button.js`:
 * no dependencies, no network requests, no `innerHTML`. It reads
 * `data-invoice` (digits only) and the optional `data-label` from its own
 * `<script>` tag and inserts one styled link to `<origin>/?invoice=<id>`
 * right after the tag, where `<origin>` is the origin the script was loaded
 * from.
 */

export const EMBED_SCRIPT_PATH = "/embed/paidmark-button.js";
export const EMBED_DEFAULT_LABEL = "Pay with Paidmark (EUR -> USDC)";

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

/** Source of the 0-dependency button script. */
export function paidmarkButtonScript(): string {
  return `/* Paidmark "Pay with Paidmark" button. 0 dependencies, 0 network requests. */
(function () {
  var s = document.currentScript;
  if (!s || !s.parentNode) return;
  var id = String(s.getAttribute("data-invoice") || "").replace(/[^0-9]/g, "");
  if (!id) return;
  var origin;
  try { origin = new URL(s.src).origin; } catch (e) { return; }
  var a = document.createElement("a");
  a.href = origin + "/?invoice=" + id;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  a.textContent = s.getAttribute("data-label") || ${JSON.stringify(EMBED_DEFAULT_LABEL)};
  a.setAttribute("data-paidmark-invoice", id);
  a.style.cssText = ${JSON.stringify(BUTTON_CSS)};
  s.parentNode.insertBefore(a, s.nextSibling);
})();
`;
}

function escapeAttr(v: string): string {
  return v.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Copyable HTML snippet that renders the button for one invoice. */
export function paidmarkEmbedSnippet(origin: string, invoiceId: number | string, label?: string): string {
  const id = String(invoiceId).replace(/[^0-9]/g, "");
  if (!id) throw new Error("invoice id must be numeric");
  const base = origin.replace(/\/+$/, "");
  const labelAttr = label ? ` data-label="${escapeAttr(label)}"` : "";
  return `<script src="${escapeAttr(base)}${EMBED_SCRIPT_PATH}" data-invoice="${id}"${labelAttr} async></script>`;
}

/**
 * The secret in a client's payment link. It stands behind the `#`, which a
 * browser never sends to a server on its own, and neither does the page: it
 * shows the server a pass made from the secret. The secret itself lifts the
 * second lock of the file, on this device.
 */
import { linkPass, newLinkSecret } from "@paidmark/sdk/browser";

const KEY = "paidmark.linkSecrets";
const SHAPE = /^[A-Za-z0-9_-]{22,64}$/;

function all(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "{}") as Record<string, string>;
  } catch {
    return {};
  }
}

function keep(id: number | string, secret: string): void {
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...all(), [String(id)]: secret }));
  } catch {
    // Without storage the link in the address bar still works on this page.
  }
}

/** The secret in this page's address, or the one this browser kept for the invoice. */
export function linkSecret(id: number | string): string | null {
  const page = new URLSearchParams(window.location.search).get("invoice");
  const fromAddress = page === String(id) ? new URLSearchParams(window.location.hash.slice(1)).get("k") : null;
  if (fromAddress && SHAPE.test(fromAddress)) {
    if (all()[String(id)] !== fromAddress) keep(id, fromAddress);
    return fromAddress;
  }
  return all()[String(id)] ?? null;
}

/** For the studio's browser: makes the secret on first use. */
export function ensureLinkSecret(id: number | string): string {
  const known = linkSecret(id);
  if (known) return known;
  const secret = newLinkSecret();
  keep(id, secret);
  return secret;
}

/** What lets this browser in at the server, without telling it the secret. */
export async function visitorPass(id: number | string): Promise<string | null> {
  const secret = linkSecret(id);
  return secret && linkPass(secret);
}

/**
 * Zero-dependency Telegram Mini App bridge.
 *
 * Paidmark does not load `telegram-web-app.js` from telegram.org. This module
 * speaks the documented Mini App event protocol directly:
 * - a host-provided `window.Telegram.WebApp` object, when one exists;
 * - `window.TelegramWebviewProxy.postEvent(type, json)` in the iOS, Android
 *   and desktop clients;
 * - `window.parent.postMessage(json, origin)` when the app runs in an iframe
 *   on Telegram Web, which has several addresses under telegram.org.
 *
 * Only presentation events are sent (`web_app_ready`, `web_app_expand`,
 * `web_app_set_header_color`, `web_app_set_background_color`), and
 * `web_app_open_link` when the visitor asks for their own browser. The bridge
 * never reads `initData` and never signs anything: payments still go through
 * the normal passkey flow of the page.
 */

/** Paidmark's paper surface (`--color-paper` in index.css). */
export const TELEGRAM_SURFACE = "#f8f7f4";
const TELEGRAM_WEB_ORIGIN = "https://web.telegram.org";

/** The Telegram Web page that hosts this frame. */
function parentOrigin(): string {
  const from = window.location.ancestorOrigins?.[0] ?? (document.referrer ? new URL(document.referrer).origin : "");
  return /^https:\/\/(?:[a-z0-9-]+\.)*telegram\.org$/i.test(from) ? from : TELEGRAM_WEB_ORIGIN;
}

const SESSION_KEY = "paidmark.tg";

interface TelegramWebAppObject {
  ready?: () => void;
  expand?: () => void;
  setHeaderColor?: (color: string) => void;
  setBackgroundColor?: (color: string) => void;
  openLink?: (url: string) => void;
}

declare global {
  interface Window {
    Telegram?: { WebApp?: TelegramWebAppObject };
    TelegramWebviewProxy?: { postEvent: (eventType: string, eventData: string) => void };
  }
}

type TelegramEvent = "web_app_ready" | "web_app_expand" | "web_app_set_header_color" | "web_app_set_background_color" | "web_app_open_link";

let initialized = false;

function readSession(): boolean {
  try {
    return window.sessionStorage.getItem(SESSION_KEY) === "1";
  } catch {
    return false;
  }
}

function writeSession(): void {
  try {
    window.sessionStorage.setItem(SESSION_KEY, "1");
  } catch {
    // Storage can be disabled; detection then relies on ?tg=1 on each load.
  }
}

/**
 * True inside a Telegram Mini App: a Telegram host object, the `?tg=1` flag the
 * bot adds to every button, Telegram's `#tgWebApp...` launch parameters, or an
 * earlier page of the same session that was opened that way.
 */
export function detectTelegramMiniApp(): boolean {
  if (typeof window === "undefined") return false;
  if (window.Telegram?.WebApp || window.TelegramWebviewProxy) return true;
  if (new URLSearchParams(window.location.search).get("tg") === "1") return true;
  if (/(?:^#|&)tgWebApp(?:Data|Version|Platform)=/.test(window.location.hash)) return true;
  return readSession();
}

/** Sends one Mini App event to the Telegram client. Returns false outside Telegram. */
export function postTelegramEvent(eventType: TelegramEvent, eventData: Record<string, unknown> = {}): boolean {
  try {
    const proxy = window.TelegramWebviewProxy;
    if (proxy && typeof proxy.postEvent === "function") {
      proxy.postEvent(eventType, JSON.stringify(eventData));
      return true;
    }
    if (window.parent && window.parent !== window) {
      // A wrong target origin makes the browser drop the message silently.
      window.parent.postMessage(JSON.stringify({ eventType, eventData }), parentOrigin());
      return true;
    }
  } catch {
    // Telegram events are cosmetic; the page works without them.
  }
  return false;
}

/**
 * Prepares the page for Telegram once: marks `<html data-tg="1">`, tells the
 * client the app is ready, expands it to full height and paints the Telegram
 * header and background in Paidmark's paper colour. Safe to call repeatedly.
 */
export function initTelegramMiniApp(): boolean {
  if (initialized) return true;
  if (!detectTelegramMiniApp()) return false;
  initialized = true;
  writeSession();
  document.documentElement.dataset.tg = "1";
  const host = window.Telegram?.WebApp;
  if (host) {
    try {
      host.ready?.();
      host.expand?.();
      host.setHeaderColor?.(TELEGRAM_SURFACE);
      host.setBackgroundColor?.(TELEGRAM_SURFACE);
    } catch {
      // Older clients may not support every method.
    }
  } else {
    postTelegramEvent("web_app_ready");
    postTelegramEvent("web_app_expand");
    postTelegramEvent("web_app_set_header_color", { color: TELEGRAM_SURFACE });
    postTelegramEvent("web_app_set_background_color", { color: TELEGRAM_SURFACE });
  }
  return true;
}

/** The client's secret in this page's address, without Telegram's own launch data. */
const clientSecretHash = (): string => {
  const secret = new URLSearchParams(window.location.hash.slice(1)).get("k");
  return secret ? `#k=${encodeURIComponent(secret)}` : "";
};

/** Opens this page, or `path` of this site, outside Telegram, where a page may ask for Face ID. */
export function openInBrowser(path = window.location.pathname + window.location.search + clientSecretHash()): void {
  const url = new URL(path, window.location.origin);
  url.searchParams.delete("tg");
  const host = window.Telegram?.WebApp;
  if (host?.openLink) host.openLink(url.href);
  else if (!postTelegramEvent("web_app_open_link", { url: url.href })) window.open(url.href, "_blank", "noopener");
}

/** True once `initTelegramMiniApp` ran inside Telegram. */
export function isTelegramMiniApp(): boolean {
  return typeof document !== "undefined" && document.documentElement.dataset.tg === "1";
}

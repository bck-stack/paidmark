import { useEffect, useRef } from "react";

/**
 * One Paidmark sale on your own page: the locked file, what it costs, how far the sale is, and the
 * next step. This file is all you need; copy it into any React project. The client pays and opens
 * the file on Paidmark's own page, so no key and no money ever passes through yours.
 */
export function PaidmarkCheckout({ invoiceId, linkSecret = "", buttonOnly = false, origin = "https://paidmark.onrender.com" }: {
  invoiceId: number;
  /** The part after `#k=` in your client's link. With it the card shows the blurred preview. */
  linkSecret?: string;
  buttonOnly?: boolean;
  origin?: string;
}) {
  const place = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const script = document.createElement("script");
    script.src = `${origin.replace(/\/+$/, "")}/embed/paidmark-button.js`;
    script.dataset.invoice = String(invoiceId);
    if (!buttonOnly) script.dataset.locked = linkSecret;
    place.current!.replaceChildren(script);
  }, [invoiceId, linkSecret, buttonOnly, origin]);
  return <div ref={place} />;
}

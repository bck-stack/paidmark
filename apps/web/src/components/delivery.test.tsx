import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeParcel, parcelHash, unpackParcel, type Parcel } from "@paidmark/sdk/browser";
import { api, type OpenSquares, type ParcelView } from "../api";
import { ensureLinkSecret, linkSecret } from "../clientLink";
import { payLink } from "../receipts";
import { DeliverPanel } from "./DeliverPanel";
import { DeliveredWork } from "./DeliveredWork";

const PREVIEW = { bytes: Uint8Array.of(1, 2, 3), type: "image/webp", url: "data:image/webp;base64,AQID" };
const cut = vi.hoisted(() => ({ squares: null as unknown }));
vi.mock("../preview", () => ({ autoPreview: async () => PREVIEW, picturePreview: async () => PREVIEW, cutPicture: async () => cut.squares && { preview: PREVIEW, squares: cut.squares } }));

const saved = vi.hoisted(() => ({ calls: [] as { name: string; body: string }[] }));
vi.mock("../receipts", async (original) => ({
  ...(await original<typeof import("../receipts")>()),
  downloadBytes: (name: string, _type: string, body: Uint8Array) => saved.calls.push({ name, body: new TextDecoder().decode(body) }),
}));

const WORK = "the finished logo";
/** jsdom's File cannot give its bytes. */
const file = (text = WORK) => Object.assign(new File([text], "logo.svg", { type: "image/svg+xml" }), { arrayBuffer: async () => new TextEncoder().encode(text).buffer });
const pick = (testId: string, f: File) => fireEvent.change(screen.getByTestId(testId), { target: { files: [f] } });

// jsdom has no object URLs.
Object.assign(URL, { createObjectURL: () => "blob:picture", revokeObjectURL: () => undefined });
beforeEach(() => {
  localStorage.clear();
  saved.calls.length = 0;
  cut.squares = null;
  window.history.replaceState(null, "", "/");
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("the client's link", () => {
  it("carries a secret behind the #, which the client's browser keeps for that invoice only", () => {
    const secret = ensureLinkSecret(1052);
    expect(ensureLinkSecret(1052)).toBe(secret);
    expect(payLink(1052)).toMatch(new RegExp(`/\\?invoice=1052#k=${secret}$`));
    expect(payLink(1053)).not.toContain("#");
    localStorage.clear();
    window.history.replaceState(null, "", `/?invoice=1052#k=${secret}`);
    expect(linkSecret(1053)).toBeNull();
    expect(linkSecret(1052)).toBe(secret);
    window.history.replaceState(null, "", "/?invoice=1052");
    expect(linkSecret(1052)).toBe(secret);
  });
});

describe("the studio's delivery", () => {
  const panel = (ledgerHash: string | null, onDeliver: (delivery: { fileHash: string; keyHash?: string }) => Promise<boolean>) => (
    <DeliverPanel escrow="CESCROW" id={1052} index={0} creator={null} canSign={!ledgerHash} ledgerHash={ledgerHash} busy={false} onDeliver={onDeliver} />
  );

  it("signs one hash for the sealed file, then sends exactly that; a broken upload is finished with the same file", async () => {
    const sent: Parcel[] = [];
    const send = vi.spyOn(api, "sendParcel").mockRejectedValueOnce(new Error("the line dropped"));
    send.mockImplementation(async (_id, _idx, body) => (sent.push(unpackParcel(body)), { checkedAt: "now" }));
    const onDeliver = vi.fn(async (_delivery: { fileHash: string; keyHash?: string }) => true);
    const view = render(panel(null, onDeliver));
    pick("deliver-0", file());
    expect((await screen.findByTestId("seller-preview-0")).getAttribute("src")).toBe(PREVIEW.url);
    fireEvent.click(screen.getByTestId("sign-delivery-0"));
    await screen.findByText("the line dropped");
    const { fileHash: hash, keyHash } = onDeliver.mock.calls[0]![0];

    // The page was closed and opened again; the ledger already has the hash.
    view.unmount();
    render(panel(hash, onDeliver));
    pick("resend-0", file("something else"));
    await screen.findByText(/this is not the file you delivered/);
    expect(sent).toHaveLength(0);
    pick("resend-0", file());
    expect((await screen.findByTestId("client-link-0")).textContent).toContain("#k=");
    expect(await parcelHash(sent[0]!.slip)).toBe(hash);
    expect(sent[0]!.slip.key).toBe(keyHash);
    expect(new TextDecoder().decode(sent[0]!.sealed)).not.toContain(WORK);
    expect(onDeliver).toHaveBeenCalledTimes(1);
  });

  it("sends nothing when the signature was refused, and can record a fingerprint alone", async () => {
    const send = vi.spyOn(api, "sendParcel");
    const onDeliver = vi.fn(async (_delivery: { fileHash: string; keyHash?: string }) => false);
    render(panel(null, onDeliver));
    pick("deliver-0", file());
    fireEvent.click(await screen.findByTestId("sign-delivery-0"));
    await waitFor(() => expect(onDeliver).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId("fingerprint-only-0").hasAttribute("disabled")).toBe(false));
    fireEvent.click(screen.getByTestId("fingerprint-only-0"));
    await waitFor(() => expect(onDeliver).toHaveBeenCalledTimes(2));
    expect(onDeliver.mock.calls[1]![0]).toEqual({ fileHash: Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(WORK))).toString("hex") });
    expect(send).not.toHaveBeenCalled();
  });
});

describe("what the client sees", () => {
  let parcel: Parcel;
  let onLedger: string;
  const view = (over: Partial<ParcelView & { locked: false }> = {}): ParcelView => ({ milestone: 0, locked: false, slip: parcel.slip, preview: PREVIEW.url, squares: null, checkedAt: "now", ...over });
  const show = (released: boolean, fileKey: string | null = null) => render(<DeliveredWork id={1052} index={0} label="Logo" ledgerHash={onLedger} keyHash={parcel.slip.key} fileKey={fileKey} released={released} />);

  beforeEach(async () => {
    parcel = await makeParcel({ escrow: "CESCROW", invoice: 1052, milestone: 0, name: "logo.svg", type: "image/svg+xml", file: new TextEncoder().encode(WORK), preview: PREVIEW, linkSecret: "s".repeat(24) });
    onLedger = await parcelHash(parcel.slip);
  });

  it("holds the locked file before paying, and opens it with the key from the payment, without the server", async () => {
    vi.spyOn(api, "parcels").mockResolvedValue({ parcels: [view()] });
    const sealed = vi.spyOn(api, "sealedParcel").mockResolvedValue(new Uint8Array(parcel.sealed));
    const key = vi.spyOn(api, "parcelKey").mockResolvedValue(parcel.keyHex);
    const before = show(false);
    expect((await screen.findByTestId("parcel-preview")).getAttribute("src")).toBe(PREVIEW.url);
    await waitFor(() => expect(screen.getByTestId("parcel-note-0").textContent).toContain("on this device already, locked"));
    expect(screen.getByTestId("parcel-note-0").textContent).toContain("in the same transaction, or neither happens");
    expect(screen.queryByTestId("parcel-save-0")).toBeNull();
    before.unmount();
    show(true, parcel.keyHex);
    fireEvent.click(await screen.findByTestId("parcel-save-0"));
    await screen.findByTestId("parcel-saved-0");
    expect(saved.calls).toEqual([{ name: "logo.svg", body: WORK }]);
    expect(screen.getByTestId("parcel-opened-by-0").textContent).toContain("The payment itself carried the key");
    expect(sealed).toHaveBeenCalledTimes(1);
    expect(key).not.toHaveBeenCalled();
    // After a split no key is on the ledger, so the server hands it out.
    cleanup();
    show(true);
    await screen.findByTestId("parcel-save-0");
    expect(key).toHaveBeenCalledTimes(1);
  });

  it("comes into view when the visitor's own approval opened it, and not on a later visit", async () => {
    vi.spyOn(api, "parcels").mockResolvedValue({ parcels: [view()] });
    vi.spyOn(api, "sealedParcel").mockResolvedValue(new Uint8Array(parcel.sealed));
    const up = vi.fn();
    Object.assign(Element.prototype, { scrollIntoView: up });
    try {
      show(true, parcel.keyHex);
      await screen.findByTestId("parcel-save-0");
      expect(up).not.toHaveBeenCalled();
      cleanup();
      render(<DeliveredWork id={1052} index={0} label="Logo" ledgerHash={onLedger} keyHash={parcel.slip.key} fileKey={parcel.keyHex} released justPaid />);
      await screen.findByTestId("parcel-save-0");
      expect(up).toHaveBeenCalledOnce();
    } finally {
      delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });

  it("opens the squares the client taps, checks each one, and stops at the last free one", async () => {
    const parts = ["a", "b", "c", "d", "e", "f"].map((t) => new TextEncoder().encode(t));
    parcel = await makeParcel({ escrow: "CESCROW", invoice: 1052, milestone: 0, name: "logo.png", type: "image/png", file: new TextEncoder().encode(WORK), preview: PREVIEW, squares: { cols: 3, rows: 2, width: 300, height: 200, type: "image/webp", parts }, linkSecret: "s".repeat(24) });
    onLedger = await parcelHash(parcel.slip);
    let opened: OpenSquares["opened"] = [];
    let swap = false;
    vi.spyOn(api, "parcels").mockResolvedValue({ parcels: [view({ squares: { opened: [], left: 5 } })] });
    vi.spyOn(api, "sealedParcel").mockResolvedValue(new Uint8Array(parcel.sealed));
    const tap = vi.spyOn(api, "openSquare").mockImplementation(async (_id, _idx, n) => {
      opened = [...opened, { n, image: `data:image/webp;base64,${Buffer.from(parts[swap ? 0 : n]!).toString("base64")}` }];
      return { opened, left: 5 - opened.length };
    });
    show(false);
    expect((await screen.findByTestId("squares-left-0")).textContent).toContain("Tap any 5 squares");
    for (const n of [4, 1, 5, 0, 2]) {
      fireEvent.click(screen.getByTestId(`square-0-${n}`));
      await screen.findByLabelText(`Square ${n + 1}, open`);
    }
    expect(screen.getByTestId("squares-left-0").textContent).toContain("Those were your squares");
    expect(screen.getByTestId("square-0-3").hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByTestId("square-0-4"));
    expect(screen.getByTestId("square-big-0").querySelector("img")!.getAttribute("alt")).toContain("Square 5 of Logo");
    expect(tap).toHaveBeenCalledTimes(5);

    cleanup();
    opened = [];
    swap = true;
    show(false);
    fireEvent.click(await screen.findByTestId("square-0-3"));
    expect((await screen.findByTestId("parcel-problem-0")).textContent).toContain("Do not approve this: square 4 is not the one the studio fixed before you chose");
  });

  it("warns before paying when the preview or the slip is not what the studio signed, and refuses a swapped file", async () => {
    const parcels = vi.spyOn(api, "parcels").mockResolvedValue({ parcels: [view({ preview: "data:image/webp;base64,CQkJ" })] });
    show(false);
    expect((await screen.findByTestId("parcel-problem-0")).textContent).toContain("the preview is not the one the studio signed");
    cleanup();
    parcels.mockResolvedValue({ parcels: [view({ slip: { ...parcel.slip, name: "other.svg" } })] });
    show(false);
    expect((await screen.findByTestId("parcel-problem-0")).textContent).toContain("not the delivery whose hash is on the ledger");
    cleanup();
    parcels.mockResolvedValue({ parcels: [view()] });
    const sealed = vi.spyOn(api, "sealedParcel").mockResolvedValue(new Uint8Array(parcel.sealed.map((b) => b ^ 1)));
    show(true, parcel.keyHex);
    await screen.findByText(/something else than the studio delivered/);
    expect(screen.queryByTestId("parcel-save-0")).toBeNull();
    // A server that failed once may be asked again.
    sealed.mockResolvedValue(new Uint8Array(parcel.sealed));
    fireEvent.click(screen.getByTestId("parcel-retry-0"));
    await screen.findByTestId("parcel-save-0");
    expect(saved.calls).toEqual([]);
  });

  it("tells an arbiter whether the file they were sent is the one that is locked", async () => {
    vi.spyOn(api, "parcels").mockResolvedValue({ parcels: [view()] });
    render(<DeliveredWork id={1052} index={0} label="Logo" ledgerHash={onLedger} released={false} arbiter />);
    await screen.findByTestId("arbiter-file-check");
    pick("arbiter-file", file("another logo"));
    expect((await screen.findByText("This is not the file the studio delivered.")).className).toContain("text-brick");
    pick("arbiter-file", file());
    expect((await screen.findByText("This is the file the studio delivered.")).className).toContain("text-forest");
  });

  it("says so when no file is here, or when this is not the client's link", async () => {
    const parcels = vi.spyOn(api, "parcels").mockResolvedValue({ parcels: [] });
    show(false);
    expect((await screen.findByTestId("parcel-none-0")).textContent).toContain("Approve only if you already have the work");
    cleanup();
    parcels.mockResolvedValue({ parcels: [{ milestone: 0, locked: true }] });
    show(false);
    expect((await screen.findByTestId("parcel-locked-0")).textContent).toContain("Open the link that the studio sent");
  });
});

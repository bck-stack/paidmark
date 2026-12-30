import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { base64Encode, bytesToHex, coverParcel, makeParcel, parcelHash, sampleKeys, sealedSample, sha256HexOf, unpackParcel, type Parcel } from "@paidmark/sdk/browser";
import { api, type MilestoneReview, type OpenSamples, type ParcelView } from "../api";
import { ensureLinkSecret, linkSecret } from "../clientLink";
import { forgetOpenings, newConfirmation } from "../opening";
import { keptKeys } from "../parcelStore";
import { payLink } from "../receipts";
import { DeliverPanel } from "./DeliverPanel";
import { DeliveredWork } from "./DeliveredWork";

const PREVIEW = { bytes: Uint8Array.of(1, 2, 3), type: "image/webp", url: "data:image/webp;base64,AQID" };
const PARTS = ["a", "b", "c", "d", "e", "f"].map((t) => new TextEncoder().encode(t.repeat(30)));
const GRID = { cols: 3, rows: 2, width: 300, height: 200 };
const SAMPLES = { grid: GRID, type: "image/webp", labels: PARTS.map(() => ""), parts: PARTS };
const work = vi.hoisted(() => ({ samples: null as unknown }));
vi.mock("../preview", () => ({ picturePreview: async () => PREVIEW, prepareWork: async () => ({ preview: PREVIEW, samples: work.samples }) }));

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
  work.samples = null;
  forgetOpenings();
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
  type Delivery = { fileHash: string; keyHash?: string; piecesRoot?: string };
  const panel = (ledgerHash: string | null, onDeliver: (delivery: Delivery) => Promise<boolean>) => (
    <DeliverPanel escrow="CESCROW" id={1052} index={0} creator={null} canSign={!ledgerHash} ledgerHash={ledgerHash} busy={false} onDeliver={onDeliver} />
  );

  it("signs three hashes for the sealed file, then sends exactly that; a broken upload is finished with the same file", async () => {
    work.samples = SAMPLES;
    const sent: Parcel[] = [];
    const send = vi.spyOn(api, "sendParcel").mockRejectedValueOnce(new Error("the line dropped"));
    send.mockImplementation(async (_id, _idx, body) => (sent.push(unpackParcel(body)), { checkedAt: "now" }) as never);
    const onDeliver = vi.fn(async (_delivery: Delivery) => true);
    const view = render(panel(null, onDeliver));
    pick("deliver-0", file());
    expect((await screen.findByTestId("seller-preview-0")).getAttribute("src")).toBe(PREVIEW.url);
    fireEvent.click(screen.getByTestId("sign-delivery-0"));
    await screen.findByText("the line dropped");
    const { fileHash: hash, keyHash, piecesRoot } = onDeliver.mock.calls[0]![0];

    // The page was closed and opened again; the ledger already has the hash.
    view.unmount();
    render(panel(hash, onDeliver));
    pick("resend-0", file("something else"));
    await screen.findByText(/this is not the file you delivered/);
    expect(sent).toHaveLength(0);
    pick("resend-0", file());
    expect((await screen.findByTestId("client-link-0")).textContent).toContain("#k=");
    const { slip, sealed, keyHex } = sent[0]!;
    expect(await parcelHash(slip)).toBe(hash);
    expect([slip.key, slip.pieces]).toEqual([keyHash, piecesRoot]);
    expect(slip.samples).toMatchObject({ grid: GRID, sizes: PARTS.map((p) => p.length) });
    expect(keyHex).toMatch(/^[0-9a-f]{64}$/);
    expect(new TextDecoder().decode(sealed)).not.toContain(WORK);
    expect(onDeliver).toHaveBeenCalledTimes(1);
    expect(keptKeys()).toEqual([]);
  });

  it("keeps the key in this browser when the studio wants that, and says what it has to do", async () => {
    const sent: Parcel[] = [];
    vi.spyOn(api, "sendParcel").mockImplementation(async (_id, _idx, body) => (sent.push(unpackParcel(body)), { checkedAt: "now" }) as never);
    let hash = "";
    const onDeliver = vi.fn(async (d: Delivery) => ((hash = d.fileHash), true));
    const view = render(panel(null, onDeliver));
    pick("deliver-0", file());
    fireEvent.click(await screen.findByTestId("keep-key-0"));
    fireEvent.click(screen.getByTestId("sign-delivery-0"));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.keyHex).toBeNull();
    expect(sent[0]!.slip.keyAt).toBe("studio");
    view.rerender(panel(hash, onDeliver));
    expect((await screen.findByTestId("key-here-0")).textContent).toContain("Only this browser has the key");
    const [kept] = keptKeys();
    expect(await sha256HexOf(Uint8Array.from(Buffer.from(kept!.keyHex, "hex")))).toBe(sent[0]!.slip.key);
  });

  it("names the parts of a work that is no picture before the studio signs", async () => {
    work.samples = { grid: null, type: "text/plain", labels: ["index.html, lines 1 to 40", "index.html, lines 41 to 80"], parts: PARTS.slice(0, 2) };
    render(panel(null, vi.fn()));
    pick("deliver-0", file());
    expect((await screen.findByTestId("seller-samples-0")).textContent).toBe("index.html, lines 1 to 40index.html, lines 41 to 80");
  });

  it("sends nothing when the signature was refused, and can record a fingerprint alone", async () => {
    const send = vi.spyOn(api, "sendParcel");
    const onDeliver = vi.fn(async (_delivery: Delivery) => false);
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
  let parcel: Parcel & { keyHex: string };
  let ledger: MilestoneReview;
  type Open = ParcelView & { locked: false };
  const now = Math.floor(Date.now() / 1000);
  const view = (over: Partial<Open> = {}): Open => ({ milestone: 0, locked: false, slip: parcel.slip, preview: PREVIEW.url, samples: null, compared: true, checkedAt: "now", gone: false, ...over });
  const answer = (...views: ParcelView[]) => vi.spyOn(api, "parcels").mockResolvedValue({ parcels: views });
  const show = (over: Partial<MilestoneReview> = {}, more: Partial<Parameters<typeof DeliveredWork>[0]> = {}) => render(<DeliveredWork id={1052} index={0} label="Logo" symbol="EURC" review={{ ...ledger, ...over }} {...more} />);
  const make = async (over: Partial<Parameters<typeof makeParcel>[0]> = {}) => {
    parcel = await makeParcel({ escrow: "CESCROW", invoice: 1052, milestone: 0, name: "logo.svg", type: "image/svg+xml", file: new TextEncoder().encode(WORK), preview: PREVIEW, linkSecret: "s".repeat(24), ...over });
    ledger = { milestone_index: 0, released: false, delivered_at: String(now - 60), review_ends_at: String(now + 7 * 86_400), disputed: false, disputed_at: "0", dispute_timeout_at: "0", file_hash: await parcelHash(parcel.slip), key_hash: parcel.slip.key, pieces_root: parcel.slip.pieces };
  };
  const parts = () => vi.spyOn(api, "parcelPart").mockImplementation(async (_id, _idx, part) => new Uint8Array(part === "leaves" ? parcel.leaves : parcel.sealed));
  const approved = (confirm: string | null = null) => ({ awarded_at: String(now), award_ends_at: String(now + 3 * 86_400), award_confirm: confirm }) as Partial<MilestoneReview>;
  const text = (id: string) => screen.getByTestId(id).textContent!;

  beforeEach(() => make());

  it("holds the locked file before the approval; after it this device checks every piece and tells the contract", async () => {
    answer(view());
    const part = parts();
    const before = show();
    expect((await screen.findByTestId("parcel-preview")).getAttribute("src")).toBe(PREVIEW.url);
    await waitFor(() => expect(text("parcel-note-0")).toContain("on this device already, locked"));
    expect(text("parcel-note-0")).toContain("the contract gives the money back");
    expect(screen.queryByTestId("parcel-save-0")).toBeNull();
    before.unmount();

    const confirm = await newConfirmation(1052, 0);
    const key = vi.spyOn(api, "parcelKey").mockResolvedValue({ keyHex: parcel.keyHex, waitsFor: null });
    const settle = vi.spyOn(api, "settle").mockResolvedValue({ txHash: "ab".repeat(32) } as never);
    const onMoney = vi.fn();
    show(approved(confirm), { onMoney });
    fireEvent.click(await screen.findByTestId("parcel-save-0"));
    expect((await screen.findByTestId("parcel-saved-0")).textContent).toBe("Saved.");
    expect(screen.queryByTestId("parcel-browser-0")).toBeNull();
    expect(saved.calls).toEqual([{ name: "logo.svg", body: WORK }]);
    await waitFor(() => expect(text("parcel-money-0")).toContain("the studio is paid"));
    expect(await sha256HexOf(Uint8Array.from(Buffer.from(settle.mock.calls[0]![2], "hex")))).toBe(confirm);
    expect(onMoney).toHaveBeenCalledOnce();
    expect(part).toHaveBeenCalledTimes(2);
    expect(key).toHaveBeenCalledTimes(1);
  });

  it("inside Telegram it does not claim a file was saved, and offers the visitor's own browser", async () => {
    document.documentElement.dataset.tg = "1";
    const openLink = vi.fn();
    window.Telegram = { WebApp: { openLink } };
    try {
      answer(view());
      parts();
      vi.spyOn(api, "parcelKey").mockResolvedValue({ keyHex: parcel.keyHex, waitsFor: null });
      show(approved("ee".repeat(32)));
      fireEvent.click(await screen.findByTestId("parcel-save-0"));
      expect((await screen.findByTestId("parcel-saved-0")).textContent).not.toContain("Saved");
      fireEvent.click(screen.getByTestId("parcel-browser-0"));
      expect(openLink).toHaveBeenCalledWith(`${location.origin}/?invoice=1052`);
    } finally {
      delete document.documentElement.dataset.tg;
      delete window.Telegram;
    }
  });

  it("proves a piece that is not as promised, and the money comes back", async () => {
    await make({ spoil: 0 });
    answer(view());
    parts();
    vi.spyOn(api, "parcelKey").mockResolvedValue({ keyHex: parcel.keyHex, waitsFor: null });
    const settle = vi.spyOn(api, "settle");
    const bad = vi.spyOn(api, "badPiece").mockResolvedValue({ txHash: "cd".repeat(32), returnedStroops: "20000000" } as never);
    show(approved(await newConfirmation(1052, 0)));
    await waitFor(() => expect(text("parcel-money-0")).toContain("gave 2.00 EURC back to you"));
    expect(text("parcel-money-0")).toContain("Piece 1 of 1 is not what the studio promised");
    expect(bad.mock.calls[0]![2]).toMatchObject({ piece: 0, path: [] });
    expect(settle).not.toHaveBeenCalled();
    expect(screen.queryByTestId("parcel-save-0")).toBeNull();
  });

  it("without the secret of the approval the file opens, and the contract pays at the end of the hour", async () => {
    answer(view());
    parts();
    vi.spyOn(api, "parcelKey").mockResolvedValue({ keyHex: parcel.keyHex, waitsFor: null });
    const settle = vi.spyOn(api, "settle");
    show(approved("ee".repeat(32)));
    await screen.findByTestId("parcel-save-0");
    expect(text("parcel-money-0")).toContain("The contract pays the studio at");
    expect(settle).not.toHaveBeenCalled();
  });

  it("does not vouch for parts that make no file, and hands them all over", async () => {
    await make({ v: 3, samples: { ...SAMPLES, type: "image/png" }, assembled: PARTS[0]!, keyAt: "studio" });
    answer(view());
    parts();
    vi.spyOn(api, "parcelKey").mockResolvedValue({ keyHex: parcel.keyHex, waitsFor: null });
    const settle = vi.spyOn(api, "settle");
    show(approved(await newConfirmation(1052, 0)));
    await screen.findByTestId("parcel-loose-0");
    expect(text("parcel-money-0")).toContain("The contract pays the studio at");
    expect(settle).not.toHaveBeenCalled();
  });

  it("after a dispute the page names the split both sides settled on", async () => {
    answer(view());
    parts();
    vi.spyOn(api, "parcelKey").mockResolvedValue({ keyHex: parcel.keyHex, waitsFor: null });
    show({ ...approved(), award_bps: 5_500 });
    await screen.findByTestId("parcel-save-0");
    expect(text("parcel-money-0")).toContain("The contract pays 55% to the studio and 45% back to you, as settled, at");
  });

  it("waits for a studio that keeps its key, and takes the key from the ledger once it is there", async () => {
    await make({ keyAt: "studio" });
    answer(view());
    parts();
    const key = vi.spyOn(api, "parcelKey").mockResolvedValue({ keyHex: null, waitsFor: "studio" });
    const waiting = show(approved());
    await waitFor(() => expect(text("parcel-money-0")).toContain("as soon as that device answers"));
    expect(text("parcel-money-0")).toContain("the money goes back to you");
    waiting.unmount();
    forgetOpenings();
    key.mockClear();
    show({ released: true, file_key: parcel.keyHex } as Partial<MilestoneReview>);
    await screen.findByTestId("parcel-save-0");
    expect(key).not.toHaveBeenCalled();
  });

  it("comes into view when the visitor's own approval opened it, and not on a later visit", async () => {
    answer(view());
    parts();
    const up = vi.fn();
    Object.assign(Element.prototype, { scrollIntoView: up });
    try {
      const paid = { released: true, file_key: parcel.keyHex } as Partial<MilestoneReview>;
      show(paid);
      await screen.findByTestId("parcel-save-0");
      expect(up).not.toHaveBeenCalled();
      cleanup();
      show(paid, { justPaid: true });
      await screen.findByTestId("parcel-save-0");
      expect(up).toHaveBeenCalledOnce();
    } finally {
      delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });

  /** Sample `n` as the server hands it out, or another one in its place. */
  const handOut = (n: number, from = n) => {
    return { n, sealed: base64Encode(sealedSample(parcel.slip, parcel.sealed, from)), keys: sampleKeys(parcel.slip, parcel.keyHex, from) };
  };

  it("opens the squares the client taps, checks each one, and stops at the last free one", async () => {
    await make({ name: "logo.png", type: "image/png", samples: SAMPLES });
    let opened: OpenSamples["opened"] = [];
    let swap = false;
    answer(view({ samples: { opened: [], waiting: [], left: 5 } }));
    parts();
    const tap = vi.spyOn(api, "openSample").mockImplementation(async (_id, _idx, n) => {
      opened = [...opened, handOut(n, swap ? 0 : n)];
      return { opened, waiting: [], left: 5 - opened.length };
    });
    show();
    expect((await screen.findByTestId("samples-left-0")).textContent).toContain("Tap any 5 squares");
    for (const n of [4, 1, 5, 0, 2]) {
      fireEvent.click(screen.getByTestId(`sample-0-${n}`));
      await screen.findByLabelText(`Square ${n + 1}, open`);
    }
    expect(text("samples-left-0")).toContain("Those were your squares");
    expect(screen.getByTestId("sample-0-3").hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByTestId("sample-0-4"));
    expect(screen.getByTestId("sample-big-0").querySelector("img")!.getAttribute("alt")).toContain("square 5 of Logo");
    expect(tap).toHaveBeenCalledTimes(5);

    // Tapped quickly one after another: none is lost, and a sixth is not asked for.
    cleanup();
    opened = [];
    tap.mockClear();
    show();
    await screen.findByTestId("sample-0-0");
    for (const n of [4, 1, 5, 0, 2, 3]) fireEvent.click(screen.getByTestId(`sample-0-${n}`));
    for (const n of [4, 1, 5, 0, 2]) await screen.findByLabelText(`Square ${n + 1}, open`);
    expect(tap.mock.calls.map((c) => c[2])).toEqual([4, 1, 5, 0, 2]);
    expect(text("samples-left-0")).toContain("Those were your squares");

    cleanup();
    opened = [];
    swap = true;
    show();
    fireEvent.click(await screen.findByTestId("sample-0-3"));
    expect((await screen.findByTestId("parcel-problem-0")).textContent).toContain("Do not approve this: square 4 is not the one the studio fixed before you chose");
  });

  it("takes the pieces of a sample from its own copy when the server cannot see the file", async () => {
    const secret = ensureLinkSecret(1052);
    const text = Array.from({ length: 4 }, (_, i) => `part ${i} of a private file`);
    await make({ name: "notes.txt", type: "text/plain", preview: null, linkSecret: secret, samples: { grid: null, type: "text/plain", labels: ["a", "b", "c", "d"], parts: text.map((t) => new TextEncoder().encode(t)), whole: true } });
    const covered = await coverParcel(parcel, secret);
    answer(view({ preview: null, samples: { opened: [], waiting: [], left: 2 } }));
    vi.spyOn(api, "parcelPart").mockImplementation(async (_id, _idx, part) => new Uint8Array(part === "leaves" ? parcel.leaves : covered.sealed));
    vi.spyOn(api, "openSample").mockResolvedValue({ opened: [{ ...handOut(2), sealed: "" }], waiting: [], left: 1 });
    show();
    fireEvent.click(await screen.findByTestId("sample-0-2"));
    expect((await screen.findByTestId("sample-big-0")).textContent).toContain("part 2 of a private file");
  });

  it("shows the words of a text part, and waits for a studio that keeps its key", async () => {
    const labels = ["page.html, lines 1 to 30", "page.html, lines 31 to 60", "page.html, lines 61 to 90", "style.css"];
    await make({ name: "site.zip", type: "application/zip", keyAt: "studio", preview: null, samples: { grid: null, type: "text/plain", labels, parts: ["<h1>Hello</h1>", "<p>Bye</p>", "<p>More</p>", "p {}"].map((t) => new TextEncoder().encode(t)) } });
    answer(view({ preview: null, compared: null, samples: { opened: [], waiting: [], left: 2 } }));
    parts();
    vi.spyOn(api, "openSample").mockResolvedValueOnce({ opened: [], waiting: [1], left: 1 }).mockResolvedValueOnce({ opened: [handOut(0)], waiting: [1], left: 0 });
    show();
    await screen.findByTestId("sample-0-1");
    expect(text("samples-left-0")).toContain("Open any 2 parts");
    expect(text("parcel-uncompared-0")).toContain("cannot compare them");
    expect(text("parcel-blind-0")).toContain("nobody has opened this file before you");
    fireEvent.click(screen.getByTestId("sample-0-1"));
    expect((await screen.findByTestId("samples-waiting-0")).textContent).toContain("as soon as it is online");
    fireEvent.click(screen.getByTestId("sample-0-0"));
    expect((await screen.findByTestId("sample-big-0")).textContent).toContain("<h1>Hello</h1>");
  });

  it("warns before the approval when the preview or the slip is not what the studio signed, and refuses a swapped file", async () => {
    const parcels = answer(view({ preview: "data:image/webp;base64,CQkJ" }));
    show();
    expect((await screen.findByTestId("parcel-problem-0")).textContent).toContain("the preview is not the one the studio signed");
    cleanup();
    parcels.mockResolvedValue({ parcels: [view({ slip: { ...parcel.slip, name: "other.svg" } })] });
    show();
    expect((await screen.findByTestId("parcel-problem-0")).textContent).toContain("Do not approve this");
    cleanup();
    // A file of its own, so that no earlier download is used again.
    await make({ keyHex: bytesToHex(new Uint8Array(32).fill(7)) });
    parcels.mockResolvedValue({ parcels: [view()] });
    const swapped = vi.spyOn(api, "parcelPart").mockImplementation(async (_id, _idx, part) => (part === "leaves" ? new Uint8Array(parcel.leaves) : new Uint8Array(parcel.sealed.map((b) => b ^ 1))));
    show({ released: true, file_key: parcel.keyHex } as Partial<MilestoneReview>);
    await screen.findByText(/something else than the studio delivered/);
    expect(screen.queryByTestId("parcel-save-0")).toBeNull();
    // A server that failed once may be asked again.
    swapped.mockRestore();
    parts();
    fireEvent.click(screen.getByTestId("parcel-retry-0"));
    await screen.findByTestId("parcel-save-0");
    expect(saved.calls).toEqual([]);
  });

  it("tells an arbiter whether the file they were sent is the one that is locked", async () => {
    answer(view());
    parts();
    show({}, { arbiter: true });
    await screen.findByTestId("arbiter-file-check");
    pick("arbiter-file", file("another logo"));
    expect((await screen.findByText("This is not the file the studio delivered.")).className).toContain("text-brick");
    pick("arbiter-file", file());
    expect((await screen.findByText("This is the file the studio delivered.")).className).toContain("text-forest");
  });

  it("says so when no file is here, or when this is not the client's link", async () => {
    const parcels = answer();
    show();
    expect((await screen.findByTestId("parcel-none-0")).textContent).toContain("a locked file on the ledger, but the file has not arrived here");
    cleanup();
    show({ key_hash: null, pieces_root: null });
    expect((await screen.findByTestId("parcel-none-0")).textContent).toContain("Approve only if you already have the work");
    cleanup();
    parcels.mockResolvedValue({ parcels: [{ milestone: 0, locked: true }] });
    show();
    expect((await screen.findByTestId("parcel-locked-0")).textContent).toContain("Open the link that the studio sent");
  });

  it("does not show a blurred preview after the sealed copy was deleted", async () => {
    await make({ name: "logo.png", type: "image/png" });
    answer(view({ gone: true }));
    show({ released: true, file_key: parcel.keyHex } as Partial<MilestoneReview>);
    await screen.findByTestId("parcel-gone-0");
    expect(screen.queryByTestId("parcel-preview-box-0")).toBeNull();
    const card = screen.getByTestId("parcel-view-0");
    expect(card.innerHTML).not.toContain("background-image");
  });
});

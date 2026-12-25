import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PasskeyAccountInfo } from "../api";
import { ModeProvider } from "../mode";
import { mockFetch } from "../test/fetchMock";
import { MY_PASSKEY, TX, makeWallet } from "../test/fixtures";
import { RecoveryAlarm } from "./RecoveryAlarm";
import { RecoveryPanel } from "./RecoveryPanel";

const store = vi.hoisted(() => ({ waiting: null as unknown }));
vi.mock("../wallet", () => ({
  loadWaitingKey: async () => store.waiting,
  saveWaitingKey: async (w: unknown) => void (store.waiting = w),
  dropWaitingKey: async () => void (store.waiting = null),
  createInstantPasskey: async () => ({ kind: "software", credentialId: Uint8Array.of(9), publicKey: new Uint8Array(65).fill(4), rpId: "localhost" }),
}));
vi.mock("../signer", () => ({ signPrepared: vi.fn(async (p: { requestId: string }) => ({ requestId: p.requestId })) }));

const NEW_KEY = "04".repeat(65);
const soon = () => Math.floor(Date.now() / 1000) + 3600;
const wallet = () => {
  const w = makeWallet();
  return { ...w, meta: { ...w.meta, guardian: "G", recoveryCode: "ab".repeat(16) } };
};
const info = (over: Partial<PasskeyAccountInfo> = {}): PasskeyAccountInfo => ({ accountId: MY_PASSKEY, credentialIdHex: "0102", publicKeyHex: "02", rpIdHashHex: null, guardian: "G", guardianIsApiGuardian: true, recoveryDelaySecs: 3600, requireVerification: false, recovery: null, authCount: 0, rotationCount: 0, createdLedger: 1, ...over });
const recovery = (publicKeyHex: string) => ({ credentialIdHex: "09", publicKeyHex, readyAt: soon() });
const panel = (onChain: PasskeyAccountInfo, reread = vi.fn()) => (
  <ModeProvider>
    <RecoveryPanel wallet={wallet()} onChain={onChain} onWallet={vi.fn()} reread={reread} />
  </ModeProvider>
);

beforeEach(() => void (store.waiting = null));

describe("RecoveryPanel", () => {
  it("asks for a new key with the code, waits, and lets the current key stop it", async () => {
    const calls = mockFetch({
      "POST /api/passkey/recover": () => ({ txHash: TX, readyAt: soon() }),
      "POST /api/passkey/recover/cancel/prepare": () => ({ requestId: "r", challengeHex32: "00".repeat(32), signer: MY_PASSKEY, action: "cancel_recovery", expiresAtLedger: 1 }),
      "POST /api/passkey/recover/cancel/submit": () => ({ txHash: TX }),
    });
    const { rerender } = render(panel(info()));
    fireEvent.click(await screen.findByTestId("recover-account"));
    expect((await screen.findByTestId("waiting-key")).textContent).toContain("Your new key takes over in");
    rerender(panel(info({ recovery: recovery(NEW_KEY) })));
    // It is this browser's own request, so nobody is warned about it.
    expect(screen.queryByTestId("recovery-strange")).toBeNull();
    fireEvent.click(screen.getByTestId("recovery-stop"));
    await screen.findByTestId("recovery-stopped");
    expect(store.waiting).toBeNull();
    expect(calls.map((c) => c.path)).toEqual(["/api/passkey/recover", "/api/passkey/recover/cancel/prepare", "/api/passkey/recover/cancel/submit"]);
  });

  it("warns about a request that somebody else made", async () => {
    render(panel(info({ recovery: recovery("05".repeat(65)) })));
    expect((await screen.findByTestId("recovery-strange")).textContent).toContain("stop it now");
    expect(screen.getByTestId("recovery-stop")).toBeTruthy();
  });

  it("sends the owner of an own recovery key to the file", async () => {
    render(panel(info({ guardianIsApiGuardian: false })));
    expect((await screen.findByTestId("own-guardian")).textContent).toContain("not this server");
    expect(screen.queryByTestId("recover-account")).toBeNull();
  });
});

describe("RecoveryAlarm", () => {
  const show = (key: string | null) => {
    const calls = mockFetch({ "GET /api/passkey/C.*": () => info({ recovery: key ? recovery(key) : null }) as never });
    render(<ModeProvider><RecoveryAlarm wallet={wallet()} /></ModeProvider>);
    return calls;
  };

  it("stands on every page while a strange key waits", async () => {
    show("05".repeat(65));
    expect((await screen.findByTestId("recovery-alarm")).querySelector("a")!.getAttribute("href")).toBe("/?tab=passkey&mode=plain");
  });

  it("stays away without a request, and for this browser's own", async () => {
    store.waiting = { key: { publicKey: new Uint8Array(65).fill(4) } };
    const calls = show(NEW_KEY);
    await waitFor(() => expect(calls).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId("recovery-alarm")).toBeNull();
  });
});

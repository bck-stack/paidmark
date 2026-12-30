import { fireEvent, render, screen } from "@testing-library/react";
import { Keypair, parseRecoveryFile } from "@paidmark/sdk";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { ModeProvider } from "../mode";
import { mockFetch } from "../test/fetchMock";
import { MY_PASSKEY, makeWallet } from "../test/fixtures";
import { createInstantPasskey, toMeta, type WalletRecord } from "../wallet";
import { PasskeyTab } from "./PasskeyTab";

vi.mock("../wallet", () => ({
  createBiometricPasskey: vi.fn(),
  createInstantPasskey: vi.fn(),
  forgetWallet: vi.fn(),
  isBrowserPasskeyAvailable: vi.fn(async () => false),
  loadWaitingKey: vi.fn(async () => null),
  saveWaitingKey: vi.fn(),
  dropWaitingKey: vi.fn(),
  saveWallet: vi.fn(),
  signChallenge: vi.fn(),
  toMeta: vi.fn(),
}));

function renderTab(withWallet: boolean) {
  mockFetch({
    "GET /api/passkey/.*": () => ({
      accountId: MY_PASSKEY,
      credentialIdHex: "0102",
      publicKeyHex: "04" + "ab".repeat(64),
      rpIdHashHex: null,
      guardian: null,
      guardianIsApiGuardian: false,
      recoveryDelaySecs: 0,
      requireVerification: false,
      recovery: null,
      authCount: 0,
      rotationCount: 0,
      createdLedger: 1,
    }),
  });
  render(
    <ModeProvider>
      <PasskeyTab wallet={withWallet ? makeWallet() : null} onWallet={vi.fn()} onDone={vi.fn()} />
    </ModeProvider>,
  );
}

describe("PasskeyTab Be the Client", () => {
  it("without a passkey, prompts to create one here first", async () => {
    // Telegram: the key that works comes first, and Face ID is one tap away in the browser.
    document.documentElement.dataset.tg = "1";
    const postEvent = vi.fn();
    window.TelegramWebviewProxy = { postEvent };
    renderTab(false);
    fireEvent.click(await screen.findByTestId("open-in-browser"));
    expect(postEvent).toHaveBeenCalledWith("web_app_open_link", JSON.stringify({ url: `${window.location.origin}/?tab=passkey` }));
    expect(screen.queryByTestId("create-biometric")).toBeNull();
    expect((screen.getByTestId("create-instant") as HTMLButtonElement).disabled).toBe(false);
    delete document.documentElement.dataset.tg;
    delete window.TelegramWebviewProxy;
    const hint = screen.getByTestId("be-the-client-hint");
    expect(hint.textContent).toContain("Try with your own Passkey (Be the Client):");
    expect(hint.textContent).toContain("Windows Hello");
    expect(screen.queryByTestId("be-client-usdc")).toBeNull();
  });

  it("with a passkey, offers the one-click invoices for my own passkey", async () => {
    renderTab(true);
    await screen.findByTestId("be-the-client");
    expect(screen.getByTestId("be-client-usdc").textContent).toBe("Create & Open 2 EUR -> USDC Invoice for My Passkey");
    expect(screen.getByTestId("be-client-xlm").textContent).toBe("Create & Open 2 EUR -> XLM Invoice for My Passkey");
    expect(screen.queryByTestId("be-the-client-hint")).toBeNull();
  });
});

describe("PasskeyTab recovery", () => {
  it("registers the owner's own key, never sends its secret, and hands over the file", async () => {
    vi.mocked(createInstantPasskey).mockResolvedValue({ kind: "software", credentialId: Uint8Array.of(1), publicKey: new Uint8Array(65).fill(4), rpId: "localhost" });
    vi.mocked(toMeta).mockImplementation((p, accountAddress, extra) => ({ ...makeWallet(accountAddress).meta, rpId: p.rpId, ...extra }));
    const calls = mockFetch({
      "POST /api/passkey/deploy": (b) => ({ accountAddress: MY_PASSKEY, guardian: (b as { guardian: string }).guardian, recoveryCode: null, txHash: null }),
      "GET /api/passkey/.*": () => ({ __status: 404 }),
    });
    const Page = () => {
      const [w, setW] = useState<WalletRecord | null>(null);
      return <PasskeyTab wallet={w} onWallet={setW} onDone={vi.fn()} />;
    };
    render(<ModeProvider><Page /></ModeProvider>);
    fireEvent.click(screen.getByTestId("recovery-own"));
    fireEvent.change(screen.getByTestId("recovery-wait"), { target: { value: "172800" } });
    fireEvent.click(screen.getByTestId("create-instant"));
    const card = await screen.findByTestId("recovery-file", undefined, { timeout: 10_000 });
    expect(card.textContent).toContain("Save your recovery file now");
    const body = calls.find((c) => c.path === "/api/passkey/deploy")!.body as Record<string, unknown>;
    expect(body).toMatchObject({ recoveryDelaySecs: 172_800, requireVerification: false });
    expect(body.guardian).toMatch(/^G[A-Z2-7]{55}$/);
    expect(body.enableGuardian).toBeUndefined();
    expect(JSON.stringify(calls)).not.toMatch(/\bS[A-Z2-7]{55}\b/);
    const text = vi.fn(async (_: string) => {});
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText: text } });
    fireEvent.click(screen.getByText("Copy its text"));
    const file = parseRecoveryFile(text.mock.calls[0]![0]);
    expect(file).toMatchObject({ account: MY_PASSKEY, rpId: "localhost" });
    expect(Keypair.fromSecret(file.recoveryKey!).publicKey()).toBe(body.guardian);
    // Telegram may drop the download without a word, so the page does not call the file saved there. jsdom has no object URLs.
    Object.assign(URL, { createObjectURL: () => "blob:file", revokeObjectURL: () => undefined });
    document.documentElement.dataset.tg = "1";
    try {
      fireEvent.click(screen.getByTestId("save-recovery-file"));
      expect(screen.getByTestId("recovery-file-check").textContent).toContain("Copy its text");
      expect(screen.getByTestId("recovery-file").textContent).toContain("Save your recovery file now");
    } finally {
      delete document.documentElement.dataset.tg;
    }
  }, 20_000);
});

import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ModeProvider } from "../mode";
import { mockFetch } from "../test/fetchMock";
import { MY_PASSKEY, makeWallet } from "../test/fixtures";
import { PasskeyTab } from "./PasskeyTab";

vi.mock("../wallet", () => ({
  createBiometricPasskey: vi.fn(),
  createInstantPasskey: vi.fn(),
  forgetWallet: vi.fn(),
  isBrowserPasskeyAvailable: vi.fn(async () => false),
  rotatedWallet: vi.fn(),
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

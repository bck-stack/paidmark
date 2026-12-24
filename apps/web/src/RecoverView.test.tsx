import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Keypair } from "@paidmark/sdk";
import { STELLAR_TESTNET, recoveryFileText, type RecoveryFile } from "@paidmark/sdk/browser";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ModeProvider } from "./mode";
import { RecoverView } from "./RecoverView";
import { mockFetch } from "./test/fetchMock";
import { MY_PASSKEY, makeWallet } from "./test/fixtures";

const rescue = vi.hoisted(() => ({ lookAtAccount: vi.fn(), swapPasskey: vi.fn(), moveMoney: vi.fn() }));
vi.mock("@paidmark/sdk/rescue", () => ({ ...rescue, PaidmarkStellar: class {} }));
const wallets = vi.hoisted(() => ({ saveWallet: vi.fn(async () => {}), forgetWallet: vi.fn(async () => {}) }));
vi.mock("./wallet", () => ({
  ...wallets,
  isBrowserPasskeyAvailable: async () => false,
  createBiometricPasskey: vi.fn(),
  createInstantPasskey: async () => ({ kind: "software", credentialId: Uint8Array.of(9), publicKey: new Uint8Array(65).fill(4), rpId: "localhost" }),
  toMeta: (p: { rpId: string; kind: string }, accountAddress: string, extra: object) => ({ kind: p.kind, rpId: p.rpId, accountAddress, ...extra }),
}));

const KEY = Keypair.random().secret();
const base = { kind: "paidmark-recovery", version: 1, networkPassphrase: STELLAR_TESTNET.networkPassphrase, account: MY_PASSKEY, rpId: "paidmark.example", createdAt: "" } as const;
const ownFile: RecoveryFile = { ...base, recoveryKey: KEY };
const codeFile: RecoveryFile = { ...base, recoveryCode: "ab".repeat(16) };
const onWallet = vi.fn();

function openPage(file: RecoveryFile, wallet: ReturnType<typeof makeWallet> | null = null) {
  render(
    <ModeProvider>
      <RecoverView wallet={wallet} onWallet={onWallet} />
    </ModeProvider>,
  );
  fireEvent.change(screen.getByTestId("recover-text"), { target: { value: recoveryFileText(file) } });
  fireEvent.click(screen.getByTestId("recover-read"));
  return screen.findByTestId("recover-account");
}

beforeEach(() => {
  vi.clearAllMocks();
  rescue.lookAtAccount.mockResolvedValue({ guardian: "G", credentialIdHex: "01", rpIdHashHex: "aa", rotationCount: 0, holds: [{ symbol: "EURC", tokenId: "C", amount: 20_000_000n }] });
});

describe("RecoverView", () => {
  it("opens the account here with the owner's key and without Paidmark's API", async () => {
    const calls = mockFetch({});
    rescue.swapPasskey.mockResolvedValue({ hash: "ab".repeat(32) });
    expect((await openPage(ownFile)).textContent).toMatch(/2\.00 EURC.*your file alone/);
    fireEvent.click(screen.getByTestId("recover-open"));
    expect((await screen.findByTestId("recover-opened")).textContent).toContain("You are back in.");
    // The new key signs for the website the account is pinned to, wherever this page runs.
    expect(onWallet).toHaveBeenCalledWith(expect.objectContaining({ meta: expect.objectContaining({ accountAddress: MY_PASSKEY, rpId: "paidmark.example", rotationCount: 1 }) }));
    expect(wallets.saveWallet).toHaveBeenCalledOnce();
    expect(calls).toEqual([]);
  });

  it("with a code, asks Paidmark's helper and offers no transfer", async () => {
    const calls = mockFetch({ "POST /api/passkey/rotate": () => ({ txHash: "cd".repeat(32), rotationCount: 3 }) });
    expect((await openPage(codeFile)).textContent).toContain("Paidmark's helper, with your code");
    expect(screen.queryByTestId("recover-move")).toBeNull();
    fireEvent.click(screen.getByTestId("recover-open"));
    await screen.findByTestId("recover-opened");
    expect(calls[0]!.body).toMatchObject({ accountId: MY_PASSKEY, recoveryCode: "ab".repeat(16), newRpId: "paidmark.example" });
    expect(rescue.swapPasskey).not.toHaveBeenCalled();
  });

  it("does not replace another account of this browser unasked", async () => {
    mockFetch({});
    await openPage(ownFile, makeWallet("CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC"));
    const open = screen.getByTestId("recover-open") as HTMLButtonElement;
    expect(open.disabled).toBe(true);
    fireEvent.click(screen.getByTestId("recover-replace").querySelector("input")!);
    expect(open.disabled).toBe(false);
  });

  it("sends the money away, says what stayed, and forgets the replaced key", async () => {
    mockFetch({});
    rescue.moveMoney.mockResolvedValue({ rotation: {}, sent: [{ symbol: "EURC", amount: 20_000_000n, txHash: "ef".repeat(32) }], failed: [{ symbol: "XLM", amount: 5n, reason: "no trustline" }] });
    await openPage(ownFile, makeWallet());
    fireEvent.change(screen.getByTestId("recover-to"), { target: { value: " GDEST " } });
    fireEvent.click(screen.getByTestId("recover-move"));
    expect((await screen.findByTestId("recover-moved")).textContent).toMatch(/2\.00 EURC sent\..*XLM stayed in the account: no trustline/);
    expect(rescue.moveMoney.mock.calls[0]![2]).toBe("GDEST");
    expect(onWallet).toHaveBeenCalledWith(null);
    expect(screen.queryByTestId("recover-open")).toBeNull();
  });

  it("explains a wrong file and shows no account", async () => {
    mockFetch({});
    render(
      <ModeProvider>
        <RecoverView wallet={null} onWallet={onWallet} />
      </ModeProvider>,
    );
    fireEvent.change(screen.getByTestId("recover-text"), { target: { value: "{}" } });
    fireEvent.click(screen.getByTestId("recover-read"));
    await waitFor(() => expect(screen.getByTestId("recover-view").textContent).toContain("This is not a Paidmark recovery file."));
    expect(screen.queryByTestId("recover-account")).toBeNull();
  });
});

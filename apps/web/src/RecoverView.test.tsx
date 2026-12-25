import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Keypair } from "@paidmark/sdk";
import { STELLAR_TESTNET, recoveryFileText, type RecoveryFile } from "@paidmark/sdk/browser";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ModeProvider } from "./mode";
import { RecoverView } from "./RecoverView";
import { mockFetch } from "./test/fetchMock";
import { MY_PASSKEY, makeWallet } from "./test/fixtures";

const chain = vi.hoisted(() => ({ lookAtAccount: vi.fn(), proposePasskey: vi.fn(), finishRecovery: vi.fn(), moveMoney: vi.fn() }));
vi.mock("@paidmark/sdk/rescue", () => ({ ...chain, PaidmarkStellar: class {} }));
const store = vi.hoisted(() => ({ waiting: null as unknown }));
const wallets = vi.hoisted(() => ({ saveWallet: vi.fn(async () => {}), forgetWallet: vi.fn(async () => {}) }));
vi.mock("./wallet", () => ({
  ...wallets,
  loadWaitingKey: async () => store.waiting,
  saveWaitingKey: async (w: unknown) => void (store.waiting = w),
  dropWaitingKey: async () => void (store.waiting = null),
  isBrowserPasskeyAvailable: async () => false,
  createBiometricPasskey: vi.fn(),
  createInstantPasskey: async () => ({ kind: "software", credentialId: Uint8Array.of(9), publicKey: new Uint8Array(65).fill(4), rpId: "localhost" }),
  toMeta: (p: { rpId: string; kind: string }, accountAddress: string, extra: object) => ({ kind: p.kind, rpId: p.rpId, accountAddress, ...extra }),
}));

const NEW_KEY = "04".repeat(65);
const now = () => Math.floor(Date.now() / 1000);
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

const account = { guardian: "G", credentialIdHex: "01", publicKeyHex: "02", rpIdHashHex: "aa", recoveryDelaySecs: 172_800, rotationCount: 0, pending: null as unknown, holds: [{ symbol: "EURC", tokenId: "C", amount: 20_000_000n }] };
/** The account as it stands after this browser's new key was asked for. */
const asked = (readyAt: number, publicKeyHex = NEW_KEY) => chain.lookAtAccount.mockResolvedValue({ ...account, pending: { credentialIdHex: "09", publicKeyHex, readyAt } });

beforeEach(() => {
  vi.clearAllMocks();
  store.waiting = null;
  chain.lookAtAccount.mockResolvedValue(account);
});

describe("RecoverView", () => {
  it("asks for a new key with the owner's file and lets it in after the wait, without Paidmark's API", async () => {
    const calls = mockFetch({});
    chain.proposePasskey.mockResolvedValue({ hash: "aa".repeat(32), readyAt: now() - 20 });
    chain.finishRecovery.mockResolvedValue({ hash: "ab".repeat(32) });
    const card = (await openPage(ownFile)).textContent;
    expect(card).toMatch(/2\.00 EURC.*your file alone/);
    expect(card).toContain("48 hours");
    asked(now() - 20);
    fireEvent.click(screen.getByTestId("recover-open"));
    expect((await screen.findByTestId("recover-opened")).textContent).toContain("You are back in.");
    // The new key signs for the website the account is pinned to, wherever this page runs.
    expect(onWallet).toHaveBeenCalledWith(expect.objectContaining({ meta: expect.objectContaining({ accountAddress: MY_PASSKEY, rpId: "paidmark.example", rotationCount: 1 }) }));
    expect(wallets.saveWallet).toHaveBeenCalledOnce();
    expect(store.waiting).toBeNull();
    expect(calls).toEqual([]);
  });

  it("keeps the new key in this browser while it waits, also over a reload", async () => {
    mockFetch({});
    chain.proposePasskey.mockResolvedValue({ hash: "aa".repeat(32), readyAt: now() + 172_800 });
    await openPage(ownFile);
    fireEvent.click(screen.getByTestId("recover-open"));
    expect((await screen.findByTestId("waiting-key")).textContent).toMatch(/takes over in 48 hours.*You may close this page/);
    expect(onWallet).not.toHaveBeenCalled();
    cleanup();
    render(<ModeProvider><RecoverView wallet={null} onWallet={onWallet} /></ModeProvider>);
    await screen.findByTestId("waiting-key");
    fireEvent.click(screen.getByTestId("waiting-key-drop"));
    await waitFor(() => expect(screen.queryByTestId("waiting-key")).toBeNull());
    expect(store.waiting).toBeNull();
  });

  it("says so when the key in use has stopped the request", async () => {
    mockFetch({});
    store.waiting = { account: MY_PASSKEY, key: { publicKey: new Uint8Array(65).fill(4), rpId: "x" }, readyAt: now() - 20, rpIdHashHex: null, guardian: null, recoveryCode: null };
    render(<ModeProvider><RecoverView wallet={null} onWallet={onWallet} /></ModeProvider>);
    await screen.findByText(/The key in use has stopped this request/);
    expect(onWallet).not.toHaveBeenCalled();
  });

  it("with a code, asks Paidmark's helper and offers no transfer", async () => {
    const calls = mockFetch({
      "POST /api/passkey/recover": () => ({ txHash: "cc".repeat(32), readyAt: now() - 20 }),
      "POST /api/passkey/recover/finish": () => ({ txHash: "cd".repeat(32) }),
    });
    expect((await openPage(codeFile)).textContent).toContain("Paidmark's helper, with your code");
    expect(screen.queryByTestId("recover-move")).toBeNull();
    asked(now() - 20);
    fireEvent.click(screen.getByTestId("recover-open"));
    await screen.findByTestId("recover-opened");
    expect(calls.map((c) => c.path)).toEqual(["/api/passkey/recover", "/api/passkey/recover/finish"]);
    expect(calls[0]!.body).toMatchObject({ accountId: MY_PASSKEY, recoveryCode: "ab".repeat(16), newRpId: "paidmark.example" });
    expect(chain.proposePasskey).not.toHaveBeenCalled();
  });

  it("warns that another device has already asked for a key", async () => {
    mockFetch({});
    asked(now() + 3600, "05".repeat(65));
    await openPage(ownFile);
    expect(screen.getByTestId("recover-pending").textContent).toContain("Another device has already asked");
  });

  it("does not replace another account of this browser unasked", async () => {
    mockFetch({});
    await openPage(ownFile, makeWallet("CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC"));
    const open = screen.getByTestId("recover-open") as HTMLButtonElement;
    expect(open.disabled).toBe(true);
    fireEvent.click(screen.getByTestId("recover-replace").querySelector("input")!);
    expect(open.disabled).toBe(false);
  });

  it("sends the money away once the wait is over, says what stayed, and forgets the replaced key", async () => {
    mockFetch({});
    chain.moveMoney.mockResolvedValueOnce({ waitUntil: now() + 172_800 }).mockResolvedValueOnce({ recovery: {}, sent: [{ symbol: "EURC", amount: 20_000_000n, txHash: "ef".repeat(32) }], failed: [{ symbol: "XLM", amount: 5n, reason: "no trustline" }] });
    await openPage(ownFile, makeWallet());
    fireEvent.change(screen.getByTestId("recover-to"), { target: { value: " GDEST " } });
    fireEvent.click(screen.getByTestId("recover-move"));
    expect((await screen.findByTestId("recover-wait-until")).textContent).toContain("send the money then");
    fireEvent.click(screen.getByTestId("recover-move"));
    expect((await screen.findByTestId("recover-moved")).textContent).toMatch(/2\.00 EURC sent\..*XLM stayed in the account: no trustline/);
    expect(chain.moveMoney.mock.calls[0]![2]).toBe("GDEST");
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

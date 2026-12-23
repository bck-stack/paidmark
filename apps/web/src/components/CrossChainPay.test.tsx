import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { CCTP_EVM_TOKEN_MESSENGER, CCTP_SOURCE_DOMAINS, parseCctpForwarderHookData } from "@paidmark/sdk/browser";
import type { CctpConfig } from "../api";
import { mockFetch } from "../test/fetchMock";
import { MY_PASSKEY } from "../test/fixtures";
import { CrossChainPay, readPendingBurn } from "./CrossChainPay";

const BURN = `0x${"ab".repeat(32)}`;
const base = CCTP_SOURCE_DOMAINS[0]!;
const config = { sourceDomains: [{ domain: base.domain, name: base.name, fastFeeBps: 1.3 }] } as unknown as CctpConfig;
const complete = { status: 200, sourceDomain: base.domain, txHash: BURN, error: null, messages: [{ status: "complete", message: "0x01", attestation: "0x02", readyToReceive: true, forwardRecipient: MY_PASSKEY }] };
const circle = (messages: () => unknown = () => complete) =>
  mockFetch({
    "GET /api/cctp/attestation/.*": messages,
    "POST /api/cctp/receive": () => ({ forwardRecipient: MY_PASSKEY, amountStroops: "10000000", txHash: "cd".repeat(32), tx: {} }),
  });

function wallet(over: Partial<Record<string, (params: unknown[]) => unknown>> = {}) {
  const sent: { to: string; data: string }[] = [];
  const request = vi.fn(async ({ method, params = [] }: { method: string; params?: unknown[] }) => {
    if (over[method]) return over[method]!(params);
    if (method === "eth_requestAccounts") return ["0x98ef646fd1B435f3bc5BB720556B9090C82eb217"];
    if (method === "eth_call") return (params[0] as { data: string }).data.startsWith("0x70a08231") ? "0x989680" : "0x0";
    if (method === "eth_sendTransaction") return sent.push(params[0] as { to: string; data: string }) === 1 ? `0x${"11".repeat(32)}` : BURN;
    if (method === "eth_getTransactionReceipt") return { status: "0x1" };
    return null;
  });
  vi.stubGlobal("ethereum", { request });
  return { sent, request };
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe("paying with USDC from another chain", () => {
  it("approves, burns to the buyer's account, mints and hands over to the invoice payment", async () => {
    circle();
    const { sent, request } = wallet();
    const onArrived = vi.fn();
    render(<CrossChainPay account={MY_PASSKEY} dueStroops="10000000" config={config} onArrived={onArrived} />);
    fireEvent.click(await screen.findByText("Send 1.00 USDC from Base Sepolia"));
    await waitFor(() => expect(onArrived).toHaveBeenCalledOnce());
    expect(request).toHaveBeenCalledWith({ method: "wallet_switchEthereumChain", params: [{ chainId: "0x14a34" }] });
    expect(sent.map((t) => t.to)).toEqual([base.usdc, CCTP_EVM_TOKEN_MESSENGER]);
    expect(parseCctpForwarderHookData(sent[1]!.data.slice(10 + 9 * 64))).toBe(MY_PASSKEY);
    expect(screen.getByTestId("cross-chain-minted").textContent).toContain("1.00 USDC received");
    expect(readPendingBurn(MY_PASSKEY)).toBeNull();
  });

  it("sends nothing when the wallet holds too little or the buyer declines", async () => {
    circle();
    const poor = wallet({ eth_call: () => "0x1" });
    render(<CrossChainPay account={MY_PASSKEY} dueStroops="10000000" config={config} />);
    fireEvent.click(await screen.findByTestId("cross-chain-start"));
    expect(await screen.findByText(/this wallet holds 0.000001 USDC on Base Sepolia/)).toBeTruthy();
    expect(poor.sent).toEqual([]);
    cleanup();
    wallet({ eth_requestAccounts: () => Promise.reject(Object.assign(new Error("no"), { code: 4001 })) });
    render(<CrossChainPay account={MY_PASSKEY} dueStroops="10000000" config={config} />);
    fireEvent.click(await screen.findByTestId("cross-chain-start"));
    expect(await screen.findByText(/You declined the request/)).toBeTruthy();
  });

  it("finishes a burn from an earlier visit without a wallet", async () => {
    circle();
    localStorage.setItem(`paidmark.cctp.${MY_PASSKEY}`, JSON.stringify({ domain: base.domain, hash: BURN, startedAt: 1 }));
    const onArrived = vi.fn();
    render(<CrossChainPay account={MY_PASSKEY} dueStroops="10000000" config={config} onArrived={onArrived} />);
    expect(screen.queryByTestId("cross-chain-start")).toBeNull();
    fireEvent.click(screen.getByTestId("cross-chain-continue"));
    await waitFor(() => expect(onArrived).toHaveBeenCalledOnce());
  });
});

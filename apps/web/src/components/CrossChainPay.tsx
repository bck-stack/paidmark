import { useCallback, useEffect, useRef, useState } from "react";
import { CCTP_SOURCE_DOMAINS, cctpBurnAmounts, encodeBurnToStellar, encodeUsdcApprove, CCTP_EVM_TOKEN_MESSENGER, fromE7, type CctpSourceChain } from "@paidmark/sdk/browser";
import { api, type CctpConfig } from "../api";
import { Button, ErrorNote, TxLink, inputClass } from "./ui";
import { plainDecimal } from "../format";

/** EIP-1193 provider of an EVM browser wallet (MetaMask, Rabby, Coinbase Wallet, ...). */
export interface Eip1193 {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
}

/** A burn Circle has not delivered yet. Kept in this browser so a reload never loses it. */
interface PendingBurn {
  domain: number;
  hash: string;
  startedAt: number;
}

type Step = "idle" | "connect" | "approve" | "burn" | "attest" | "mint" | "done";

const STEP_TEXT: Record<Exclude<Step, "idle">, string> = {
  connect: "Connecting your wallet",
  approve: "Allow the USDC transfer in your wallet",
  burn: "Confirm the payment in your wallet",
  attest: "Circle is confirming the transfer",
  mint: "Delivering USDC on Stellar",
  done: "USDC arrived in your Paidmark account",
};
const ORDER: Step[] = ["connect", "approve", "burn", "attest", "mint", "done"];

const POLL_MS = 3_000;
const RECEIPT_TIMEOUT_MS = 180_000;
const ATTEST_TIMEOUT_MS = 30 * 60_000;
/** Where the last payment came from, so the way back is filled in already. */
export const sourceKey = (account: string) => `paidmark.cctp.source.${account}`;
const pendingKey = (account: string) => `paidmark.cctp.${account}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function readPendingBurn(account: string): PendingBurn | null {
  try {
    const v = JSON.parse(localStorage.getItem(pendingKey(account)) ?? "null") as PendingBurn | null;
    return v && /^0x[0-9a-fA-F]{64}$/.test(v.hash) && Number.isInteger(v.domain) ? v : null;
  } catch {
    return null;
  }
}

export function walletError(e: unknown): string {
  const code = (e as { code?: number } | null)?.code;
  if (code === 4001) return "You declined the request in your wallet. Nothing was sent.";
  const message = (e as { message?: string } | null)?.message;
  return message ? message.slice(0, 240) : String(e).slice(0, 240);
}

export async function useChain(eth: Eip1193, chain: CctpSourceChain): Promise<void> {
  const chainId = `0x${chain.chainId.toString(16)}`;
  try {
    await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId }] });
  } catch (e) {
    if ((e as { code?: number }).code !== 4902) throw e;
    await eth.request({
      method: "wallet_addEthereumChain",
      params: [
        {
          chainId,
          chainName: chain.name,
          rpcUrls: [chain.rpcUrl],
          blockExplorerUrls: [chain.explorer],
          nativeCurrency: { name: chain.gasSymbol, symbol: chain.gasSymbol, decimals: 18 },
        },
      ],
    });
  }
}

export async function evmReceipt(eth: Eip1193, hash: string): Promise<void> {
  const until = Date.now() + RECEIPT_TIMEOUT_MS;
  while (Date.now() < until) {
    const r = (await eth.request({ method: "eth_getTransactionReceipt", params: [hash] })) as { status?: string } | null;
    if (r) {
      if (r.status === "0x0") throw new Error("the transaction failed on the source chain; no USDC moved");
      return;
    }
    await sleep(POLL_MS);
  }
  throw new Error("the source chain has not confirmed the transaction yet");
}

const uint = (hex: unknown): bigint => (typeof hex === "string" && /^0x[0-9a-fA-F]+$/.test(hex) ? BigInt(hex) : 0n);

/**
 * Pay with USDC held on another chain: approve and burn in an EVM browser
 * wallet, wait for Circle's attestation, mint into the buyer's passkey account
 * on Stellar. The caller then takes the invoice payment itself (`onArrived`).
 */
export function CrossChainPay({
  account,
  dueStroops,
  config,
  onArrived,
}: {
  account: string;
  /** USDC this invoice needs on Stellar (7 decimals); without it the buyer picks an amount. */
  dueStroops?: string;
  config: CctpConfig | null;
  onArrived?: () => void;
}) {
  const [eth, setEth] = useState<Eip1193 | null>(null);
  const [domain, setDomain] = useState(CCTP_SOURCE_DOMAINS[0]!.domain);
  const [amount, setAmount] = useState("1");
  const [step, setStep] = useState<Step>("idle");
  const [burn, setBurn] = useState<PendingBurn | null>(() => readPendingBurn(account));
  const [minted, setMinted] = useState<{ txHash: string; amountStroops: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [seconds, setSeconds] = useState(0);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    setEth((window as unknown as { ethereum?: Eip1193 }).ethereum ?? null);
    return () => {
      alive.current = false;
    };
  }, []);
  const running = step !== "idle" && step !== "done";
  useEffect(() => {
    if (!running) return;
    const t0 = Date.now();
    const t = setInterval(() => setSeconds(Math.round((Date.now() - t0) / 1000)), 1000);
    return () => clearInterval(t);
  }, [running]);

  const chain = CCTP_SOURCE_DOMAINS.find((d) => d.domain === domain)!;
  const feeBps = config?.sourceDomains.find((d) => d.domain === domain)?.fastFeeBps ?? null;
  const typed = plainDecimal(amount);
  const wanted = dueStroops ? BigInt(dueStroops) : /^\d{1,6}(\.\d{1,6})?$/.test(typed) ? BigInt(Math.round(Number(typed) * 1e7)) : 0n;
  const plan = wanted > 0n && feeBps !== null ? cctpBurnAmounts(wanted, feeBps) : null;

  /** Everything after the burn; also resumes one from an earlier visit. */
  const deliver = useCallback(
    async (b: PendingBurn) => {
      setStep("attest");
      const until = Date.now() + ATTEST_TIMEOUT_MS;
      for (;;) {
        if (!alive.current) return;
        const info = await api.cctpAttestation(b.domain, b.hash).catch(() => null);
        const ready = info?.messages.find((m) => m.readyToReceive && m.message && m.attestation);
        if (ready) {
          setStep("mint");
          const r = await api.cctpReceive(ready.message!, ready.attestation!);
          localStorage.removeItem(pendingKey(account));
          setBurn(null);
          setMinted({ txHash: r.txHash, amountStroops: r.amountStroops });
          setStep("done");
          onArrived?.();
          return;
        }
        if (Date.now() > until) throw new Error("Circle has not confirmed the transfer yet. It is safe to come back later and press Continue.");
        await sleep(POLL_MS);
      }
    },
    [account, onArrived],
  );

  const guard = async (work: () => Promise<void>) => {
    setError(null);
    setSeconds(0);
    try {
      await work();
    } catch (e) {
      if (!alive.current) return;
      setError(walletError(e));
      setStep("idle");
    }
  };

  const pay = () =>
    guard(async () => {
      if (!eth || !plan) return;
      setStep("connect");
      const [from] = (await eth.request({ method: "eth_requestAccounts" })) as string[];
      if (!from) throw new Error("your wallet did not share an account");
      await useChain(eth, chain);
      const call = (data: string) => eth.request({ method: "eth_call", params: [{ to: chain.usdc, data }, "latest"] });
      const arg = (address: string) => address.slice(2).toLowerCase().padStart(64, "0");
      const balance = uint(await call(`0x70a08231${arg(from)}`));
      if (balance < plan.amount6) throw new Error(`this wallet holds ${Number(balance) / 1e6} USDC on ${chain.name}; the payment needs ${Number(plan.amount6) / 1e6}`);
      const send = async (to: string, data: string) => String(await eth.request({ method: "eth_sendTransaction", params: [{ from, to, data }] }));
      const allowance = uint(await call(`0xdd62ed3e${arg(from)}${arg(CCTP_EVM_TOKEN_MESSENGER)}`));
      if (allowance < plan.amount6) {
        setStep("approve");
        await evmReceipt(eth, await send(chain.usdc, encodeUsdcApprove(plan.amount6)));
      }
      setStep("burn");
      const hash = await send(CCTP_EVM_TOKEN_MESSENGER, encodeBurnToStellar({ ...plan, usdc: chain.usdc, forwardRecipient: account }));
      const b = { domain: chain.domain, hash, startedAt: Date.now() };
      localStorage.setItem(pendingKey(account), JSON.stringify(b));
      try {
        localStorage.setItem(sourceKey(account), JSON.stringify({ domain: chain.domain, address: from }));
      } catch {
        // Only a convenience for the way back.
      }
      setBurn(b);
      await evmReceipt(eth, hash);
      await deliver(b);
    });

  const burnChain = burn ? CCTP_SOURCE_DOMAINS.find((d) => d.domain === burn.domain) : null;
  return (
    <div className="space-y-3" data-testid="cross-chain-pay">
      {!running && step !== "done" && burn && (
        <div className="rounded-lg border border-ochre/40 bg-paper p-3">
          <p>A payment from {burnChain?.name ?? "another chain"} is still on its way to your account.</p>
          <Button className="mt-2" variant="forest" onClick={() => void guard(() => deliver(burn))} testId="cross-chain-continue">
            Continue
          </Button>
        </div>
      )}
      {!burn && !running && step !== "done" && (
        <div className="flex flex-wrap items-end gap-2">
          <label className="text-[12px] font-semibold text-ink-faint">
            Pay from
            <select className={`${inputClass} mt-1`} value={domain} onChange={(e) => setDomain(Number(e.target.value))} data-testid="cross-chain-source">
              {CCTP_SOURCE_DOMAINS.map((d) => (
                <option key={d.domain} value={d.domain}>
                  {d.name}
                </option>
              ))}
            </select>
          </label>
          {!dueStroops && (
            <label className="text-[12px] font-semibold text-ink-faint">
              USDC
              <input className={`${inputClass} mt-1 w-24`} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} data-testid="cross-chain-amount" />
            </label>
          )}
          <Button variant="cobalt" onClick={() => void pay()} disabled={!eth || !plan} testId="cross-chain-start">
            {plan ? `Send ${(Number(plan.amount6) / 1e6).toFixed(2)} USDC from ${chain.name}` : `Send USDC from ${chain.name}`}
          </Button>
          {!eth && <p className="w-full text-[12px] text-ink-faint">Open this page in a browser with an EVM wallet such as MetaMask or Rabby, or use the manual steps below.</p>}
          {config && feeBps === null && <p className="w-full text-[12px] text-ochre">Circle does not quote a fee for {chain.name} right now. Try another chain.</p>}
        </div>
      )}
      {step !== "idle" && (
        <ol className="space-y-1" data-testid="cross-chain-steps" aria-live="polite">
          {ORDER.slice(0, ORDER.indexOf(step) + 1).map((s) => {
            const current = s === step && step !== "done";
            return (
              <li key={s} className={current ? "font-semibold text-ink" : "text-forest"}>
                {current ? "... " : "✓ "}
                {STEP_TEXT[s as Exclude<Step, "idle">]}
                {current && <span className="num font-normal text-ink-faint"> {seconds} s</span>}
              </li>
            );
          })}
        </ol>
      )}
      {burn && burnChain && (
        <p className="text-[12px]">
          <a className="text-cobalt underline" href={`${burnChain.explorer}/tx/${burn.hash}`} target="_blank" rel="noopener noreferrer">
            Payment on {burnChain.name}
          </a>
        </p>
      )}
      {minted && (
        <p className="text-forest" data-testid="cross-chain-minted">
          {fromE7(minted.amountStroops, 2)} USDC received: <TxLink hash={minted.txHash} />
        </p>
      )}
      <ErrorNote error={error} />
    </div>
  );
}

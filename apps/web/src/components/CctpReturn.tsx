import { useEffect, useRef, useState } from "react";
import { CCTP_EVM_MESSAGE_TRANSMITTER, CCTP_SOURCE_DOMAINS, CCTP_STELLAR_TESTNET, encodeReceiveMessage, evmAddressToBytes32Hex, hexToBytes, isEvmAddress, sigDataToJson, toE7 } from "@paidmark/sdk/browser";
import { api } from "../api";
import { signChallenge, type WalletRecord } from "../wallet";
import { evmReceipt, sourceKey, useChain, walletError, type Eip1193 } from "./CrossChainPay";
import { Button, ErrorNote, TxLink, inputClass } from "./ui";
import { plainDecimal } from "../format";

/** USDC that has left Stellar and waits to be received on the other chain. Kept in this browser until then. */
interface Leaving {
  txHash: string;
  domain: number;
  amount: string;
}

const LOOK_AGAIN_MS = 4_000;
const leavingKey = (account: string) => `paidmark.cctp.return.${account}`;

function stored<T>(key: string): T | null {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "null") as T | null;
  } catch {
    return null;
  }
}

function keep(key: string, value: unknown): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // The open page still knows it.
  }
}

/**
 * The way back for USDC that came from another chain: change, a discount or a
 * refund lies in the buyer's account on Stellar. The passkey signs twice,
 * Circle confirms, and the buyer's own wallet receives it on the other chain.
 */
export function CctpReturn({ account, wallet }: { account: string; wallet: WalletRecord }) {
  const [from] = useState(() => stored<{ domain: number; address: string }>(sourceKey(account)));
  const [domain, setDomain] = useState(CCTP_SOURCE_DOMAINS.some((d) => d.domain === from?.domain) ? from!.domain : CCTP_SOURCE_DOMAINS[0]!.domain);
  const [address, setAddress] = useState(from?.address ?? "");
  const [amount, setAmount] = useState("1");
  const [mine, setMine] = useState(false);
  const [doing, setDoing] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [leaving, setLeaving] = useState<Leaving | null>(() => stored<Leaving>(leavingKey(account)));
  const [ready, setReady] = useState<{ message: string; attestation: string } | null>(null);
  const [received, setReceived] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const chain = CCTP_SOURCE_DOMAINS.find((d) => d.domain === (leaving?.domain ?? domain))!;
  const to = address.trim();
  const cleanAmount = plainDecimal(amount);
  const addressOk = isEvmAddress(to) && !/^0x0{40}$/.test(to);
  const amountOk = /^\d{1,6}(\.\d{1,6})?$/.test(cleanAmount) && Number(cleanAmount) > 0;

  // Circle confirms a transfer from Stellar within a minute or two.
  useEffect(() => {
    if (!leaving || ready || received) return;
    let live = true;
    const look = async () => {
      const seen = await api.cctpAttestation(CCTP_STELLAR_TESTNET.domain, leaving.txHash).catch(() => null);
      const m = seen?.messages.find((x) => x.status === "complete" && x.message && x.attestation?.startsWith("0x"));
      if (live && m) setReady({ message: m.message!, attestation: m.attestation! });
    };
    void look();
    const t = setInterval(() => void look(), LOOK_AGAIN_MS);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [leaving, ready, received]);

  const work = async (job: () => Promise<void>) => {
    setError(null);
    try {
      await job();
    } catch (e) {
      if (alive.current) setError(walletError(e));
    } finally {
      if (alive.current) setDoing(null);
    }
  };

  const send = () =>
    work(async () => {
      evmAddressToBytes32Hex(to);
      for (const text of ["Signature 1 of 2: Circle may collect this amount", "Signature 2 of 2: send it"]) {
        setDoing(text);
        const prep = await api.cctpReturnPrepare({ account, destinationDomain: domain, evmRecipient: to, amountStroops: toE7(cleanAmount).toString() });
        const { txHash } = await api.cctpReturnSubmit({ requestId: prep.requestId, ...sigDataToJson(await signChallenge(wallet, hexToBytes(prep.challengeHex32))) });
        // An earlier try may have left the permission in place.
        if (prep.step === "allow") continue;
        const gone = { txHash, domain, amount: cleanAmount };
        keep(leavingKey(account), gone);
        setLeaving(gone);
        return;
      }
      throw new Error("Circle's contract did not get the permission. Try again.");
    });

  const receive = () =>
    work(async () => {
      const eth = (window as unknown as { ethereum?: Eip1193 }).ethereum;
      if (!eth) throw new Error("Open this page in a browser with an EVM wallet such as MetaMask or Rabby. The USDC waits there for you.");
      setDoing("Confirm it in your wallet");
      const [who] = (await eth.request({ method: "eth_requestAccounts" })) as string[];
      await useChain(eth, chain);
      const hash = String(await eth.request({ method: "eth_sendTransaction", params: [{ from: who, to: CCTP_EVM_MESSAGE_TRANSMITTER, data: encodeReceiveMessage(ready!.message, ready!.attestation) }] }));
      setDoing(`Waiting for ${chain.name}`);
      await evmReceipt(eth, hash);
      keep(leavingKey(account), null);
      setReceived(hash);
    });

  if (leaving) {
    return (
      <div className="space-y-2 rounded-lg border border-line bg-paper p-3 text-[13px]" data-testid="cctp-return-leaving" aria-live="polite">
        <p>
          <strong>{leaving.amount} USDC</strong> left your account for {chain.name}. <TxLink hash={leaving.txHash} />
        </p>
        {received ? (
          <p className="text-forest" data-testid="cctp-return-done">
            Received.{" "}
            <a className="underline" href={`${chain.explorer}/tx/${received}`} target="_blank" rel="noopener noreferrer">
              See it on {chain.name}
            </a>
          </p>
        ) : ready ? (
          <Button variant="cobalt" onClick={() => void receive()} busy={doing !== null} testId="cctp-return-receive">
            {doing ?? `Receive it on ${chain.name}`}
          </Button>
        ) : (
          <p className="text-ink-soft">Circle is confirming it. That takes a minute or two, and you may close this page.</p>
        )}
        {!received && <p className="text-[12px] text-ink-faint">Your wallet pays the network fee of {chain.name}.</p>}
        <ErrorNote error={error} />
      </div>
    );
  }
  return (
    <details className="rounded-lg border border-line bg-paper p-3 text-[13px]" data-testid="cctp-return">
      <summary className="cursor-pointer font-semibold">Send USDC back to another chain</summary>
      <p className="mt-1.5 text-ink-soft">Change, a discount or a refund arrives in your account on Stellar. From here it goes back to your wallet on the chain it came from.</p>
      <div className="mt-2 flex flex-wrap items-end gap-2">
        <label className="text-[12px] font-semibold text-ink-faint">
          To
          <select className={`${inputClass} mt-1`} value={domain} onChange={(e) => (setDomain(Number(e.target.value)), setMine(false))} data-testid="cctp-return-domain">
            {CCTP_SOURCE_DOMAINS.map((d) => (
              <option key={d.domain} value={d.domain}>
                {d.name}
              </option>
            ))}
          </select>
        </label>
        <label className="text-[12px] font-semibold text-ink-faint">
          USDC
          <input className={`${inputClass} mt-1 w-24`} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} data-testid="cctp-return-amount" />
        </label>
        <label className="min-w-0 flex-1 basis-56 text-[12px] font-semibold text-ink-faint">
          Your address there
          <input className={`${inputClass} mono mt-1`} value={address} placeholder="0x..." spellCheck={false} onChange={(e) => (setAddress(e.target.value), setMine(false))} data-testid="cctp-return-address" />
        </label>
      </div>
      {to !== "" && !addressOk && (
        <p className="mt-1 text-[12px] text-brick" data-testid="cctp-return-address-error">
          This is not an address on {chain.name}. It starts with 0x and has 42 characters.
        </p>
      )}
      <label className="mt-2 flex items-start gap-2">
        <input type="checkbox" className="mt-0.5 accent-cobalt" checked={mine} disabled={!addressOk} onChange={(e) => setMine(e.target.checked)} data-testid="cctp-return-mine" />
        <span>This is my own wallet on {chain.name}. Nobody can bring the money back from a wrong address.</span>
      </label>
      <Button className="mt-2" variant="cobalt" disabled={!addressOk || !amountOk || !mine || doing !== null} busy={doing !== null} onClick={() => void send()} testId="cctp-return-send">
        {doing ?? `Send ${amountOk ? amount.trim() : ""} USDC to ${chain.name}`}
      </Button>
      <ErrorNote error={error} />
    </details>
  );
}

import type { AppState } from "../api";
import { explorerContract } from "../api";
import { AddressLink, Badge, Card, CardHeader, RecoveryDownload, TxLink } from "../components/ui";
import { LedgerCheck } from "../components/LedgerCheck";
import { BooksCheck } from "../components/BooksCheck";
import { SignedWebhooksCard } from "../components/SignedWebhooksCard";
import { cpu, xlmFromStroops } from "../format";
import { useMode } from "../mode";

const SCOPE: { feature: string; testnet: string; mainnet: string }[] = [
  { feature: "Contracts", testnet: "All 6 Paidmark contracts deployed and exercised (this page)", mainnet: "Not deployed. Needs an external audit first." },
  { feature: "FX oracles", testnet: "Reflector crypto feed (XLM, USDC) and Reflector fiat feed (real EUR/USD), cross-checked against Chainlink (EUR) and RedStone (XLM, USDC); OracleDivergence #33 beyond 200 bps", mainnet: "Same SEP-40, Chainlink and RedStone interfaces; Mainnet oracle ids would be configured by the admin" },
  { feature: "Settlement assets", testnet: "Circle Testnet USDC and native XLM end to end: live SDEX top-up (Proofs #12, #13 and #16), USDC showcase invoice left Funded. Circle Testnet EURC settles EUR invoices at face value", mainnet: "Circle USDC and EURC SACs would be registered by the admin" },
  { feature: "Rate moves and stray deposits", testnet: "A drafted invoice can be requoted by its creator (Proof #18); a plain transfer to the payer's deposit address funds the invoice or goes back to the payer without any trusted party; a transfer to the shared W... address goes back through the arbiter (Proof #17)", mainnet: "Same contract calls; the arbiter, needed only for transfers to W..., needs an event archive older than 7 days" },
  { feature: "Seller identity", testnet: "Invoices issued and cancelled by the studio's own passkey smart account as on-chain creator (Proof #15); quick demos use the relayer", mainnet: "Same contract calls; the relayer path would be removed or rate limited per studio" },
  { feature: "Passkeys", testnet: "WebAuthn ES256 and WebCrypto P-256, verified by secp256r1_verify, RP ID hash pinned per account", mainnet: "Identical contract code; production needs a hosted relying party domain" },
  { feature: "Gas sponsor", testnet: "Friendbot-funded sponsor and relayer, per-IP rate limits", mainnet: "Needs a funded sponsor, abuse controls and fee budgets" },
  { feature: "Demo payer", testnet: "Server-held Testnet passkey so visitors can pay without a wallet", mainnet: "Removed. Payers always sign with their own passkey" },
];

/** Extra transactions of a multi-step proof (for example Proof #15: create, fund, cancel). */
function relatedTxs(p: AppState["deployment"]["proofs"][number]): { label: string; txHash: string }[] {
  const r = p.relatedTxs;
  return Array.isArray(r) ? r.filter((x): x is { label: string; txHash: string } => !!x && typeof x.label === "string" && /^[0-9a-f]{64}$/.test(String(x.txHash))) : [];
}

export function ProofsTab({ state }: { state: AppState | null }) {
  const { copy } = useMode();
  if (!state) return <Card className="p-6 text-[13px] text-ink-faint">Loading deployment from Testnet...</Card>;
  const d = state.deployment;
  const contracts = [
    { name: "paidmark-fx-guard", c: d.contracts.fxGuard },
    { name: "paidmark-account-factory", c: d.contracts.accountFactory },
    { name: "paidmark-escrow", c: d.contracts.escrow },
    ...(d.contracts.income ? [{ name: "paidmark-income", c: d.contracts.income }] : []),
  ];
  return (
    <div className="min-w-0 space-y-6">
      <LedgerCheck state={state} />

      <Card className="min-w-0">
        <CardHeader title={copy.proofsContractsTitle} subtitle={`Stellar Testnet, deployed ${d.deployedAt.slice(0, 10)} by ${d.deployer.slice(0, 6)}...`} />
        <div className="overflow-x-auto">
          <table className="w-full text-[13px]">
            <thead className="bg-paper text-left text-[11px] uppercase tracking-wide text-ink-faint">
              <tr>
                <th className="px-5 py-2 font-semibold">Contract</th>
                <th className="px-3 py-2 font-semibold">Contract id</th>
                <th className="px-3 py-2 font-semibold">Wasm hash</th>
                <th className="px-3 py-2 text-right font-semibold">Wasm size</th>
                <th className="px-5 py-2 font-semibold">Deploy tx</th>
              </tr>
            </thead>
            <tbody>
              {contracts.map(({ name, c }) => (
                <tr key={name} className="border-t border-line">
                  <td className="px-5 py-2.5 font-semibold">{name}</td>
                  <td className="px-3 py-2.5">
                    <a className="mono text-[12px] text-cobalt hover:underline" href={explorerContract(c.contractId)} target="_blank" rel="noreferrer">
                      {c.contractId.slice(0, 10)}...{c.contractId.slice(-6)}
                    </a>
                  </td>
                  <td className="mono px-3 py-2.5 text-[12px] text-ink-soft">{c.wasmHash.slice(0, 12)}...</td>
                  <td className="num px-3 py-2.5 text-right">{c.wasmBytes.toLocaleString("en-US")} B</td>
                  <td className="px-5 py-2.5">{c.deployTx ? <TxLink hash={c.deployTx} /> : "n/a"}</td>
                </tr>
              ))}
              <tr className="border-t border-line">
                <td className="px-5 py-2.5 font-semibold">paidmark-passkey-account</td>
                <td className="px-3 py-2.5 text-[12px] text-ink-faint">one per user, via factory</td>
                <td className="mono px-3 py-2.5 text-[12px] text-ink-soft">{d.contracts.passkeyAccount.wasmHash.slice(0, 12)}...</td>
                <td className="num px-3 py-2.5 text-right">{d.contracts.passkeyAccount.wasmBytes.toLocaleString("en-US")} B</td>
                <td className="px-5 py-2.5">{d.contracts.passkeyAccount.uploadTx ? <TxLink hash={d.contracts.passkeyAccount.uploadTx} label="upload tx" /> : "n/a"}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </Card>

      <Card className="min-w-0">
        <CardHeader title="Live proof transactions" subtitle={`${d.proofs.length} real Testnet transactions recorded by the deploy and proof scripts in deployments/testnet.json`} />
        <div className="overflow-x-auto">
          <table className="block w-full text-[13px] md:table" data-testid="proofs-table">
            {/* On a phone each proof is a small card, because six columns do not fit. */}
            <thead className="hidden bg-paper text-left text-[11px] uppercase tracking-wide text-ink-faint md:table-header-group">
              <tr>
                <th className="px-5 py-2 font-semibold">#</th>
                <th className="px-3 py-2 font-semibold">What it proves</th>
                <th className="px-3 py-2 font-semibold">Tx</th>
                <th className="px-3 py-2 text-right font-semibold">CPU instr.</th>
                <th className="px-3 py-2 text-right font-semibold">Fee (sponsor)</th>
                <th className="px-5 py-2 font-semibold">Auth</th>
              </tr>
            </thead>
            <tbody className="block md:table-row-group">
              {[...d.proofs].sort((a, b) => a.step - b.step).map((p) => (
                <tr key={p.step} className="grid grid-cols-[2.5rem_minmax(0,1fr)] gap-y-1.5 border-t border-line px-5 py-3 align-top md:table-row md:p-0">
                  <td className="num text-ink-faint md:px-5 md:py-2.5">{p.step}</td>
                  <td className="break-anywhere md:max-w-[520px] md:px-3 md:py-2.5">{p.title}</td>
                  <td className="col-start-2 md:px-3 md:py-2.5">
                    <TxLink hash={p.txHash} />
                    {relatedTxs(p).map((r) => (
                      <span key={r.txHash} className="block text-[11px] text-ink-faint">
                        {r.label}: <TxLink hash={r.txHash} />
                      </span>
                    ))}
                  </td>
                  <td className="num col-start-2 text-ink-soft md:px-3 md:py-2.5 md:text-right md:text-ink">
                    {cpu(p.cpuInstructions)}
                    <span className="md:hidden"> CPU instructions</span>
                    {p.checkAuthCpuInstructions > 0 && <span className="block text-[11px] text-cobalt">__check_auth ~{cpu(p.checkAuthCpuInstructions)}</span>}
                  </td>
                  <td className="num col-start-2 text-ink-soft md:px-3 md:py-2.5 md:text-right md:text-ink">
                    {xlmFromStroops(p.feeChargedStroops)}
                    <span className="md:hidden"> fee, paid by the sponsor</span>
                  </td>
                  <td className="col-start-2 empty:hidden md:px-5 md:py-2.5">
                    <span className="flex flex-wrap gap-1">
                      {p.passkeyAuthEntries > 0 && <Badge tone="cobalt">Passkey</Badge>}
                      {p.feeBumped && <Badge tone="forest">Fee bump</Badge>}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <div className="grid min-w-0 gap-6 lg:grid-cols-2">
        <Card className="min-w-0">
          <CardHeader title="RP ID pinning and address binding" subtitle="Both former accepted risks, fixed on-chain" />
          <div className="divide-y divide-line px-5 py-2 text-[13px]" data-testid="rp-pinning">
            {d.rpIdPinning ? (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2 py-1.5">
                  <span className="text-ink-faint">Pinned RP ID</span>
                  <span className="mono break-anywhere text-[12px]">
                    {d.rpIdPinning.rpId} (sha256 {d.rpIdPinning.rpIdHash.slice(0, 10)}...)
                  </span>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 py-1.5">
                  <span className="text-ink-faint">Wrong-origin assertion ({d.rpIdPinning.wrongOriginRpId})</span>
                  <Badge tone="forest">Rejected: {d.rpIdPinning.wrongOriginRejection} #26</Badge>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 py-1.5">
                  <span className="text-ink-faint">Pinned verification tx</span>
                  <TxLink hash={d.rpIdPinning.proofTx} />
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 py-1.5">
                  <span className="text-ink-faint">Factory account salt</span>
                  <span className="mono break-anywhere text-[12px]">{d.rpIdPinning.accountSalt}</span>
                </div>
              </>
            ) : (
              <p className="py-2 text-ink-faint">Not recorded in this deployment.</p>
            )}
          </div>
        </Card>
        <Card className="min-w-0">
          <CardHeader title="Ledger entry TTL" subtitle={d.ttl ? `Extended ${d.ttl.extendedAt.slice(0, 10)} by scripts/extend-ttl.mjs` : "Not extended yet"} />
          <div className="max-h-[220px] divide-y divide-line overflow-y-auto px-5 py-2 text-[12px]" data-testid="ttl-table">
            {d.ttl?.entries.map((e) => (
              <div key={e.label} className="flex items-center justify-between gap-3 py-1.5">
                <span className="min-w-0 truncate text-ink-soft">{e.label}</span>
                <span className="num shrink-0 text-right">
                  ledger {e.liveUntilLedger.toLocaleString("en-US")} <span className="text-ink-faint">(~{e.estimatedExpiry.slice(0, 10)})</span>
                </span>
              </div>
            ))}
          </div>
        </Card>
      </div>

      <Card>
        <CardHeader
          title="Offline refund exit"
          subtitle="Non-custodial even if Paidmark's servers disappear: one HTML file, 0 CDNs, 0 network requests"
          right={
            <div className="flex flex-wrap gap-2">
              <RecoveryDownload withOpen />
            </div>
          }
        />
        <div className="grid gap-4 px-5 py-4 text-[13px] text-ink-soft md:grid-cols-3" data-testid="recovery-card">
          <p>
            <span className="font-semibold text-ink">Opens from disk.</span> Generated by <span className="mono text-[12px]">scripts/build-recovery.mjs</span> into{" "}
            <span className="mono text-[12px]">recovery/paidmark-refund-exit.html</span>, with a <span className="mono text-[12px]">default-src 'none'</span> CSP and no
            external scripts or stylesheets.
          </p>
          <p>
            <span className="font-semibold text-ink">Derives W... offline.</span> An inlined StrKey and CRC16-XModem encoder computes the deposit address of any invoice on{" "}
            <span className="mono text-[12px]">{d.contracts.escrow.contractId.slice(0, 6)}...{d.contracts.escrow.contractId.slice(-4)}</span> and self-checks it against the
            addresses recorded at deploy time.
          </p>
          <p>
            <span className="font-semibold text-ink">Reclaims escrow.</span> It prints the <span className="mono text-[12px]">stellar contract invoke</span> commands for{" "}
            <span className="mono text-[12px]">get_invoice</span> and the permissionless <span className="mono text-[12px]">refund_expired</span>, which returns 100% of
            unreleased funds to the bound payer after expiry, unless a milestone the contractor marked delivered is still in review or disputed. A dispute always ends: by a split both sides sign, by the arbiter the invoice names, or at its deadline by the split written into the invoice.
          </p>
        </div>
      </Card>

      <BooksCheck />

      <SignedWebhooksCard refreshKey={state.fetchedAt} />

      <div className="grid min-w-0 gap-6 lg:grid-cols-2">
        <Card className="min-w-0">
          <CardHeader title="Accounts and references" />
          <div className="divide-y divide-line px-5 py-2 text-[13px]">
            {[
              ["Reflector oracle (Testnet)", d.references.reflectorOracle],
              ["Native XLM SAC", d.references.nativeXlmSac],
              ["Testnet USDC SAC", d.references.usdcSac],
              ["Demo payer passkey account", d.accounts.demoPayerPasskeyAccount],
              ["Contractor passkey account", d.accounts.contractorPasskeyAccount],
              ["Tax vault", d.accounts.taxVault],
              ["Studio ops", d.accounts.studioOps],
              ...(d.accounts.studioSellerPasskeyAccount ? [["Studio seller passkey account (Proof #15)", d.accounts.studioSellerPasskeyAccount]] : []),
              ["Fee-bump sponsor (deploy)", d.accounts.deployerAndFeeSponsor],
              ["Relayer channel", d.accounts.relayer],
            ].map(([k, v]) => (
              <div key={k} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
                <span className="text-ink-faint">{k}</span>
                <AddressLink address={v!} head={8} tail={6} />
              </div>
            ))}
          </div>
        </Card>
        <Card className="min-w-0">
          <CardHeader title="Testnet vs Mainnet scope" subtitle="What runs today, and what a Mainnet launch still needs" />
          <div className="overflow-x-auto">
            <table className="w-full text-[12px]">
              <thead className="bg-paper text-left text-[11px] uppercase tracking-wide text-ink-faint">
                <tr>
                  <th className="px-4 py-2 font-semibold">Area</th>
                  <th className="px-3 py-2 font-semibold">Testnet (live)</th>
                  <th className="px-4 py-2 font-semibold">Mainnet</th>
                </tr>
              </thead>
              <tbody>
                {SCOPE.map((s) => (
                  <tr key={s.feature} className="border-t border-line align-top">
                    <td className="px-4 py-2 font-semibold">{s.feature}</td>
                    <td className="px-3 py-2 text-forest">{s.testnet}</td>
                    <td className="px-4 py-2 text-ink-soft">{s.mainnet}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      </div>
    </div>
  );
}

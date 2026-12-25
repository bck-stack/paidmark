import { encodeMuxedContractLocal } from "@paidmark/sdk/browser";
import type { AppState, InvoiceDetail, InvoiceView } from "../api";
import type { WalletRecord } from "../wallet";

export const ESCROW = "CCF27YO247KCHH3NYWGF6MBRJU46Q7GR2ZEWUFYSRTLJXW4EOOMHONEK";
export const API_CREATOR = "GCTER36CP5OYKPPKI6TIAI34FWVRHMXXVM332JVIIWJJQRH4BDJYNCJO";
export const DEMO_PAYER = "CCGWFF2CXTUDZVD6ZKMB4AIQI2A5MWMQ2SV7W3OXMVTSY57XH7RB5JRF";
export const CONTRACTOR = "CDFJT3FUZTPXXZX4RHYUP7BMZBP45APEVFSF7NCDPOWOWQBQAMVP4JUD";
export const TAX_VAULT = "GDAH7GG2DKEGLNWMJK2C3B6EWBYDKYDTCBZ6GK3EVHQFWBAPBACZJLJI";
export const STUDIO_OPS = "GBK6P4DIMCJWBFPINKK2L7LVIDOLZXGBHNTAETTOUTL5QZQXBPTBEZ5N";
export const USDC_TAX_VAULT = "GBGDKZMBSJR4PGFRJGY5SDROB3PCGNHUZ5VLELFQ4LM2GC4GVIQT7ZZL";
export const USDC_STUDIO_OPS = "GBTXY7VJHOMSQ5M2WEKRUOLIJECCNTQCEVNHG6PVS3Q2XTP5GUKWJ435";
export const MY_PASSKEY = "CDYLUPAZE64P6XYWOUSOKHYFLX7G64XYT3OUGUNL4645I4NT6ECBWTLY";
export const USDC_SAC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
export const XLM_SAC = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
export const DEMO_ARBITER = "GCTER36CP5OYKPPKI6TIAI34FWVRHMXXVM332JVIIWJJQRH4BDJYNCJO";
export const TX = "ab".repeat(32);

export function makeInvoice(over: Partial<InvoiceView> = {}): InvoiceView {
  const id = over.id ?? "1008";
  const pay = over.pay_symbol ?? "USDC";
  return {
    id,
    creator: API_CREATOR,
    payer: DEMO_PAYER,
    reference: "EU Brand Retainer (USDC)",
    invoice_currency: "EUR",
    invoice_amount_e7: "50000000",
    pay_token: pay === "USDC" ? USDC_SAC : XLM_SAC,
    pay_symbol: pay,
    max_slippage_bps: 150,
    expiry_ts: String(Math.floor(Date.now() / 1000) + 30 * 86_400),
    created_at: "1797990000",
    created_ledger: 6400000,
    milestones: [
      { label: "Brand kit", bps: 5000 },
      { label: "Launch assets", bps: 5000 },
    ],
    released: [false, false],
    splits: [
      { recipient: CONTRACTOR, bps: 8000 },
      { recipient: USDC_TAX_VAULT, bps: 1500 },
      { recipient: USDC_STUDIO_OPS, bps: 500 },
    ],
    status: "Funded",
    quoted_pay_amount_stroops: "53421048",
    quoted_fx_rate_e7: "10684209",
    funded_amount: "53421048",
    released_amount: "0",
    refunded_amount: "0",
    locked_pay_usd_e7: "53400000",
    locked_fx_rate_e7: "10684209",
    funded_at: "1797990100",
    funded_ledger: 6400010,
    funding_method: "MuxedDeposit",
    muxedAddress: encodeMuxedContractLocal(ESCROW, Number(id)),
    document: null,
    also_accepts: [],
    arbiter: DEMO_ARBITER,
    decision_secs: "1209600",
    undecided_bps: 5000,
    dates: { early_until: "0", early_bps: 0, due_ts: "0", late_bps: 0 },
    discount_amount: "0",
    late_fee_e7: "0",
    ...over,
  };
}

export function makeDetail(inv: InvoiceView, over: Partial<InvoiceDetail> = {}): InvoiceDetail {
  return {
    invoice: inv,
    receipts: [],
    liveQuote: null,
    liveQuoteError: null,
    txs: { funding: TX, releases: {} },
    milestoneReview: inv.milestones.map((_, i) => ({
      milestone_index: i,
      released: inv.released[i] ?? false,
      delivered_at: "0",
      review_ends_at: "0",
      disputed: false,
      disputed_at: "0",
      dispute_timeout_at: "0",
    })),
    ...over,
  };
}

export function makeState(invoices: InvoiceView[] = [makeInvoice()]): AppState {
  return {
    network: "testnet",
    ledger: { sequence: 6400100, protocolVersion: 30 },
    roles: { roleSeparation: true, feeSponsor: STUDIO_OPS, escrowArbiter: DEMO_ARBITER, recoveryGuardian: TAX_VAULT, relayerChannel: API_CREATOR },
    fx: {
      xlm_usd_e7: "1152103",
      usdc_usd_e7: "9997501",
      eur_usd_e7: "10690000",
      usdc_depeg_healthy: true,
      oldest_timestamp: "1797990000",
      fiat_timestamp: "1797990000",
      stale: false,
      ledger_timestamp: "1797990010",
      ledger_sequence: 6400100,
      max_staleness_secs: "900",
      fiat_max_staleness_secs: "3600",
      depeg_tolerance_bps: 200,
      secondary_xlm_usd_e7: "1151000",
      secondary_usdc_usd_e7: "9998000",
      secondary_timestamp: "1797989900",
      secondary_fresh: true,
      secondary_max_staleness_secs: "86400",
      secondary_eur_usd_e7: "10700000",
      secondary_eur_timestamp: "1797989000",
      secondary_eur_fresh: true,
      secondary_eur_window_secs: "90000",
      xlm_deviation_bps: 9,
      usdc_deviation_bps: 0,
      eur_deviation_bps: 2,
      max_deviation_bps: 200,
      diverged: false,
    },
    stats: {
      total_invoices: invoices.length,
      funded_invoices: invoices.length,
      completed_invoices: 0,
      refunded_invoices: 0,
      milestones_released: 0,
      direct_reconciliations: 0,
      total_funded_usd_e7: "0",
      next_invoice_id: "1010",
    },
    invoices,
    demoEurcStroops: "200000000",
    sponsor: { publicKey: "GDTJ4ZCGNUNZWQKEXQ3FW2QWSWJVWSDMGDBHJZ7WH34W74SDSCOUVD4R", xlmBalance: "9000", active: true },
    demoPayer: { account: DEMO_PAYER, xlmBalanceStroops: "5000000000" },
    externalWallet: { account: "GABZYG5FQDBTFTQNNNKMKGEIBPN2IN3JSZH3JSOJX5ZSENG3HHYPQ5OE" },
    demoStudio: { contractor: CONTRACTOR, taxVault: USDC_TAX_VAULT, studioOps: USDC_STUDIO_OPS },
    apiCreator: API_CREATOR,
    deployment: {
      deployedAt: "2026-12-23T00:15:11.873Z",
      deployer: "GBS4CXNTZZC2IUN64LUMTPNZMUDAQBCA3ETK5NATSYVMV4YZYTUIXA2M",
      contracts: {
        fxGuard: { contractId: "CDDRUCXMVFNF7MLNQOWSFT54JZNQUI4PVHWEMCBXP76DOHWT43SIEYVP", wasmHash: "2c", wasmBytes: 1, uploadTx: null, deployTx: null, explorerUrl: "" },
        passkeyAccount: { wasmHash: "42", wasmBytes: 1, uploadTx: null, note: "" },
        accountFactory: { contractId: "CC7DAPMMEDT63IXJ22QFB5RTDOPM5RRIMUQWDXM3PJJHU5JSR254RVE3", wasmHash: "a6", wasmBytes: 1, uploadTx: null, deployTx: null, explorerUrl: "" },
        escrow: { contractId: ESCROW, wasmHash: "0a", wasmBytes: 1, uploadTx: null, deployTx: null, explorerUrl: "" },
      },
      references: { reflectorOracle: "CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63", reflectorOracleMainnet: "", nativeXlmSac: XLM_SAC, usdcSac: USDC_SAC },
      accounts: {
        deployerAndFeeSponsor: "GBS4CXNTZZC2IUN64LUMTPNZMUDAQBCA3ETK5NATSYVMV4YZYTUIXA2M",
        relayer: API_CREATOR,
        apiSponsor: "GDTJ4ZCGNUNZWQKEXQ3FW2QWSWJVWSDMGDBHJZ7WH34W74SDSCOUVD4R",
        demoPayerPasskeyAccount: DEMO_PAYER,
        contractorPasskeyAccount: CONTRACTOR,
        taxVault: TAX_VAULT,
        studioOps: STUDIO_OPS,
        externalPayer: "GABZYG5FQDBTFTQNNNKMKGEIBPN2IN3JSZH3JSOJX5ZSENG3HHYPQ5OE",
      },
      proofs: [],
      setupTransactions: [],
      config: { maxStalenessSecs: 900, depegToleranceBps: 200, defaultSlippageBps: 150 },
      passkeyPreview: { account: DEMO_PAYER, verified: true, cpuInstructions: 1 },
      invoices: [
        { invoiceId: 1003, reference: "Website Rebuild Phase 2", muxedAddress: encodeMuxedContractLocal(ESCROW, 1003), expectedStatus: "Funded" },
        { invoiceId: 1008, reference: "EU Brand Retainer (USDC)", muxedAddress: encodeMuxedContractLocal(ESCROW, 1008), expectedStatus: "Funded", payAsset: "USDC" },
      ],
    },
    fetchedAt: "2026-12-23T08:00:00.000Z",
  };
}

/** A browser passkey wallet whose account is `account` (signing is mocked in tests). */
export function makeWallet(account = MY_PASSKEY): WalletRecord {
  return {
    meta: {
      kind: "software",
      credentialIdHex: "0102",
      publicKeyHex: "04" + "ab".repeat(64),
      rpId: "localhost",
      accountAddress: account,
      createdAt: "2026-12-23T08:00:00.000Z",
      deployTxHash: null,
      fundingTxHash: null,
      feeSponsoredStroops: null,
    },
  };
}

/** A WebAuthn assertion shaped like `signChallenge`'s output. */
export const fakeSig = () => ({
  signature: new Uint8Array(64).fill(1),
  authenticatorData: new Uint8Array(37).fill(2),
  clientDataJson: new TextEncoder().encode('{"type":"webauthn.get","challenge":"AAAA","origin":"http://localhost"}'),
});

export const quote = (pay = "USDC") => ({
  invoice_currency: "EUR",
  pay_symbol: pay,
  invoice_amount_e7: "100000000",
  invoice_usd_e7: "107047240",
  invoice_price_e7: "10704724",
  pay_usd_e7: pay === "USDC" ? "9997501" : "1152103",
  fx_rate_e7: pay === "USDC" ? "10707400" : "92914643",
  pay_amount_stroops: pay === "USDC" ? "107074000" : pay === "EURC" ? "20000000" : "929146430",
  oracle_timestamp: "1797990000",
  ledger_sequence: 6400100,
  cpuInstructions: 3000000,
});

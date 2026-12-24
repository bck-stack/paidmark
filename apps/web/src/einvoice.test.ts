import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { compareDocument } from "./components/DocumentCheck";
import { endOfDay, expiryDaysFor, parseInvoiceXml, readInvoiceFile, sampleInvoice, xmlInPdf } from "./einvoice";

const FILE = { hash: "ab".repeat(32), fileName: "invoice.xml" };
const NOW = Date.UTC(2027, 0, 4, 10) / 1000;
const bytes = (s: string) => new TextEncoder().encode(s);
/** jsdom's File cannot give its bytes. */
const readable = (body: string | Uint8Array, name = "invoice.xml") => {
  const data = typeof body === "string" ? bytes(body) : body;
  return Object.assign(new File([new Uint8Array(data)], name), { arrayBuffer: async () => new Uint8Array(data).buffer });
};

interface Over {
  type?: string;
  currency?: string;
  amount?: string;
  total?: string;
  due?: string;
  terms?: string;
}
const ubl = ({ type = "380", currency = "EUR", amount = "119.00", total = amount, due = "2027-01-18", terms = "" }: Over = {}) =>
  `<?xml version="1.0"?><u:Invoice xmlns:u="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2" xmlns:a="a" xmlns:b="b"><b:ID>R-17</b:ID><b:IssueDate>2027-01-04</b:IssueDate>${due && `<b:DueDate>${due}</b:DueDate>`}<b:InvoiceTypeCode>${type}</b:InvoiceTypeCode><b:DocumentCurrencyCode>${currency}</b:DocumentCurrencyCode><a:AccountingSupplierParty><a:Party><a:PartyName><b:Name>Trade name</b:Name></a:PartyName><a:PartyLegalEntity><b:RegistrationName>Studio &amp; Co</b:RegistrationName></a:PartyLegalEntity></a:Party></a:AccountingSupplierParty><a:AccountingCustomerParty><a:Party><a:PartyName><b:Name>Client</b:Name></a:PartyName></a:Party></a:AccountingCustomerParty><a:PaymentTerms><b:Note>${terms}</b:Note></a:PaymentTerms><a:LegalMonetaryTotal><b:TaxInclusiveAmount currencyID="EUR">${total}</b:TaxInclusiveAmount><b:PayableAmount currencyID="EUR">${amount}</b:PayableAmount></a:LegalMonetaryTotal><a:InvoiceLine><b:ID>1</b:ID></a:InvoiceLine></u:Invoice>`;
const cii = (discount = "") =>
  `<r:CrossIndustryInvoice xmlns:r="r" xmlns:m="m" xmlns:t="t"><r:ExchangedDocument><m:ID>R-17</m:ID><m:TypeCode>380</m:TypeCode><m:IssueDateTime><t:DateTimeString format="102">20270104</t:DateTimeString></m:IssueDateTime></r:ExchangedDocument><r:SupplyChainTradeTransaction><m:ApplicableHeaderTradeAgreement><m:SellerTradeParty><m:Name>Studio &amp; Co</m:Name></m:SellerTradeParty><m:BuyerTradeParty><m:Name>Client</m:Name></m:BuyerTradeParty></m:ApplicableHeaderTradeAgreement><m:ApplicableHeaderTradeSettlement><m:InvoiceCurrencyCode>EUR</m:InvoiceCurrencyCode><m:SpecifiedTradePaymentTerms><m:DueDateDateTime><t:DateTimeString format="102">20270118</t:DateTimeString></m:DueDateDateTime>${discount}</m:SpecifiedTradePaymentTerms><m:SpecifiedTradeSettlementHeaderMonetarySummation><m:GrandTotalAmount>119.00</m:GrandTotalAmount><m:DuePayableAmount>119.00</m:DuePayableAmount></m:SpecifiedTradeSettlementHeaderMonetarySummation></m:ApplicableHeaderTradeSettlement></r:SupplyChainTradeTransaction></r:CrossIndustryInvoice>`;
const parse = (xml: string) => parseInvoiceXml(xml, FILE, NOW);
const SKONTO = "Please pay soon.\n#SKONTO#TAGE=7#PROZENT=2.25#\n#SKONTO#TAGE=10#PROZENT=1.00#\n";

describe("reading an e-invoice", () => {
  it("reads both syntaxes to the same invoice, with the first discount and the last second of its days", () => {
    const expected = { ...FILE, number: "R-17", currency: "EUR", amount: "119.00", seller: "Studio & Co", buyer: "Client", dueAt: endOfDay("2027-01-18") };
    const early = { until: endOfDay("2027-01-11"), bps: 225 };
    expect(parse(ubl({ terms: SKONTO }))).toEqual({ ...expected, early, notes: ["The file has more than one discount. Only the first one is set here."] });
    const terms = '<m:ApplicableTradePaymentDiscountTerms><m:BasisPeriodMeasure unitCode="DAY">7</m:BasisPeriodMeasure><m:CalculationPercent>2.25</m:CalculationPercent></m:ApplicableTradePaymentDiscountTerms>';
    expect(parse(cii(terms))).toEqual({ ...expected, early, notes: [] });
    expect(parse(cii())).toEqual({ ...expected, early: null, notes: [] });
  });

  it.each([
    [{ due: "2027-01-03" }, /due date in the file has passed/],
    [{ due: "2027-06-30" }, /more than 89 days away/],
    [{ terms: "#SKONTO#TAGE=7#PROZENT=2.00#BASISBETRAG=50.00#\n" }, /not on the whole amount/],
    [{ terms: SKONTO, total: "219.00" }, /not on the whole amount/],
    [{ terms: "#SKONTO#TAGE=7#PROZENT=30.00#\n" }, /above 25%/],
    [{ terms: "#SKONTO#TAGE=20#PROZENT=2.00#\n" }, /longer than the due date/],
  ])("leaves out what it cannot carry over, and says so (%#)", (over, note) => {
    const doc = parse(ubl(over));
    expect(doc.early).toBeNull();
    expect(doc.notes).toHaveLength(1);
    expect(doc.notes[0]).toMatch(note);
  });

  it.each([
    [ubl({ type: "381" }), /credit note/],
    [ubl().replace("u:Invoice ", "u:CreditNote ").replace("/u:Invoice", "/u:CreditNote"), /credit note/],
    [ubl({ amount: "0.00" }), /nothing to collect/],
    [ubl({ amount: "-5.00" }), /nothing to collect/],
    [ubl({ currency: "SEK" }), /in SEK/],
    ["<html/>", /not an invoice/],
    ["<u:Invoice", /damaged/],
    ["<CrossIndustryDocument/>", /ZUGFeRD 1\.0/],
  ])("refuses what must not be collected (%#)", (xml, reason) => expect(() => parse(xml)).toThrow(reason));

  it("finds the invoice inside a PDF, packed or not, and says when there is none", async () => {
    const pdf = (stream: Uint8Array, dict: string) =>
      new Uint8Array(Buffer.concat([Buffer.from(`%PDF-1.7\n1 0 obj\n<</Length 3>>\nstream\nabc\nendstream\nendobj\n2 0 obj\n<<${dict}>>\nstream\r\n`), stream, Buffer.from("\r\nendstream\nendobj\n%%EOF")]));
    const packed = pdf(new Uint8Array(deflateSync(cii())), "/Type/EmbeddedFile/Filter/FlateDecode/Length 9 0 R");
    expect(await xmlInPdf(packed)).toBe(cii());
    expect(await xmlInPdf(pdf(bytes(ubl()), "/Type /EmbeddedFile"))).toBe(ubl());
    expect((await readInvoiceFile(readable(packed, "invoice.pdf"))).number).toBe("R-17");
    await expect(readInvoiceFile(readable("%PDF-1.7\nplain"))).rejects.toThrow("no invoice data inside");
    await expect(readInvoiceFile(readable("just text"))).rejects.toThrow("not an e-invoice");
  });

  it("keeps the invoice payable for two weeks past its due date, within the contract's 90 days", () => {
    expect([null, NOW + 10 * 86_400, NOW + 30 * 86_400, NOW + 88 * 86_400].map((dueAt) => expiryDaysFor({ dueAt }, NOW))).toEqual([30, 30, 44, 90]);
  });

  it("the sample is a complete invoice of today", async () => {
    const body = await new Promise<string>((done) => {
      const r = new FileReader();
      r.onload = () => done(String(r.result));
      r.readAsText(sampleInvoice());
    });
    const doc = await readInvoiceFile(readable(body));
    expect(doc).toMatchObject({ currency: "EUR", amount: "9.52", early: { bps: 200 }, notes: [] });
    expect(doc.dueAt! - doc.early!.until).toBeGreaterThan(6 * 86_400);
  });
});

describe("the client's comparison", () => {
  it("knows the very file, names a different amount, and does not trust the same number alone", async () => {
    const mine = readable(ubl());
    const { hash } = await readInvoiceFile(mine);
    const inv = { reference: "R-17", invoice_amount_e7: "1190000000", invoice_currency: "EURC", document: hash };
    expect(await compareDocument(mine, inv)).toMatchObject({ ok: true });
    expect(await compareDocument(readable(ubl({ amount: "190.00" })), inv)).toMatchObject({ ok: false, text: expect.stringContaining("Yours is R-17 over 190.00 EUR") });
    expect(await compareDocument(readable(ubl({ terms: "Pay to another account" })), inv)).toMatchObject({ ok: false, text: expect.stringContaining("something else in it was changed") });
    expect((await compareDocument(readable("no invoice"), inv)).ok).toBe(false);
  });
});

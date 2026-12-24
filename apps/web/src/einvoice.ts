/**
 * Reads the invoice a seller already has: an XRechnung or another EN 16931
 * file (UBL or CII), or a ZUGFeRD / Factur-X PDF with that file inside.
 * Everything happens on this device. What cannot be carried over is said in
 * `notes`; what would make a wrong payment is refused.
 */
import { sha256HexOf, toE7 } from "@paidmark/sdk/browser";

export const DOCUMENT_MAX_BYTES = 10 * 1024 * 1024;
const MAX_XML_BYTES = 5 * 1024 * 1024;
/** Limits of the escrow: a discount of a quarter, and an invoice that lives for 90 days. */
const MAX_DISCOUNT_BPS = 2_500;
export const MAX_EXPIRY_DAYS = 90;
const DAY = 86_400;

export interface EInvoice {
  /** SHA-256 of the file, the only thing about it that leaves this device. */
  hash: string;
  fileName: string;
  number: string;
  currency: "EUR" | "USD";
  /** What is left to pay, as written in the file. */
  amount: string;
  seller: string;
  buyer: string;
  /** Unix seconds, the end of the last day on this device's clock. */
  dueAt: number | null;
  early: { until: number; bps: number } | null;
  notes: string[];
}

const kids = (e: Element, name: string): Element[] => [...e.children].filter((c) => c.localName === name);

/** Text at a path of element names, whatever the namespace prefix. */
function text(from: Element | undefined, path: string): string {
  let e = from;
  for (const name of path.split("/")) e = e && kids(e, name)[0];
  return e?.textContent?.trim() ?? "";
}

function child(from: Element | undefined, path: string): Element | undefined {
  let e = from;
  for (const name of path.split("/")) e = e && kids(e, name)[0];
  return e;
}

/** `2027-01-14` or `20270114` as the last second of that day here, `plus` days later. */
export function endOfDay(date: string, plus = 0): number | null {
  const m = /^(\d{4})-?(\d{2})-?(\d{2})/.exec(date);
  if (!m) return null;
  const at = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + plus, 23, 59, 59).getTime();
  return Number.isNaN(at) ? null : Math.floor(at / 1000);
}

interface Raw {
  number: string;
  type: string;
  currency: string;
  amount: string;
  total: string;
  seller: string;
  buyer: string;
  issued: string;
  due: string;
  discounts: { days: number; percent: number; partOnly: boolean }[];
}

/** The payment discounts an XRechnung writes into its free text, one per line. */
function skonto(terms: string): Raw["discounts"] {
  return [...terms.matchAll(/^\s*#SKONTO#TAGE=(\d{1,3})#PROZENT=(\d{1,2}\.\d{2})#(BASISBETRAG=[\d.]+#)?\s*$/gm)].map((m) => ({ days: Number(m[1]), percent: Number(m[2]), partOnly: !!m[3] }));
}

function fromUbl(root: Element): Raw {
  const party = (role: string) => {
    const p = child(root, `${role}/Party`);
    return text(p, "PartyLegalEntity/RegistrationName") || text(p, "PartyName/Name");
  };
  return {
    number: text(root, "ID"),
    type: text(root, "InvoiceTypeCode"),
    currency: text(root, "DocumentCurrencyCode"),
    amount: text(root, "LegalMonetaryTotal/PayableAmount"),
    total: text(root, "LegalMonetaryTotal/TaxInclusiveAmount"),
    seller: party("AccountingSupplierParty"),
    buyer: party("AccountingCustomerParty"),
    issued: text(root, "IssueDate"),
    due: text(root, "DueDate"),
    discounts: skonto(kids(root, "PaymentTerms").map((t) => text(t, "Note")).join("\n")),
  };
}

function fromCii(root: Element): Raw {
  const trade = child(root, "SupplyChainTradeTransaction");
  const agreement = child(trade, "ApplicableHeaderTradeAgreement");
  const settlement = child(trade, "ApplicableHeaderTradeSettlement");
  const sums = child(settlement, "SpecifiedTradeSettlementHeaderMonetarySummation");
  const terms = settlement ? kids(settlement, "SpecifiedTradePaymentTerms") : [];
  const structured = terms.flatMap((t) =>
    kids(t, "ApplicableTradePaymentDiscountTerms").map((d) => {
      const period = child(d, "BasisPeriodMeasure");
      return { days: period?.getAttribute("unitCode") === "DAY" ? Number(period.textContent) : NaN, percent: Number(text(d, "CalculationPercent")), partOnly: !!text(d, "BasisAmount") && Number(text(d, "BasisAmount")) !== Number(text(sums, "GrandTotalAmount")) };
    }),
  );
  return {
    number: text(root, "ExchangedDocument/ID"),
    type: text(root, "ExchangedDocument/TypeCode"),
    currency: text(settlement, "InvoiceCurrencyCode"),
    amount: text(sums, "DuePayableAmount"),
    total: text(sums, "GrandTotalAmount"),
    seller: text(agreement, "SellerTradeParty/Name"),
    buyer: text(agreement, "BuyerTradeParty/Name"),
    issued: text(root, "ExchangedDocument/IssueDateTime/DateTimeString"),
    due: terms.map((t) => text(t, "DueDateDateTime/DateTimeString")).find(Boolean) ?? "",
    discounts: [...skonto(terms.map((t) => text(t, "Description")).join("\n")), ...structured],
  };
}

/** The numbers of UNTDID 1001 that mean money back to the buyer. */
const CREDIT = new Set(["81", "83", "261", "262", "296", "308", "381", "396", "420", "458", "532"]);

/** The invoice in an XML text; `hash` and `fileName` describe the file it came in. */
export function parseInvoiceXml(xml: string, file: { hash: string; fileName: string }, now = Math.floor(Date.now() / 1000)): EInvoice {
  const root = new DOMParser().parseFromString(xml.replace(/^\uFEFF/, ""), "application/xml").documentElement;
  if (root.localName === "parsererror" || root.getElementsByTagName("parsererror").length > 0) throw new Error("This file is damaged: its XML cannot be read.");
  if (root.localName === "CreditNote") throw new Error("This is a credit note. It gives money back, so there is nothing to collect.");
  if (root.localName === "CrossIndustryDocument") throw new Error("This is a ZUGFeRD 1.0 file. Save it as ZUGFeRD 2 or XRechnung and drop it again.");
  if (root.localName !== "Invoice" && root.localName !== "CrossIndustryInvoice") throw new Error("This XML file is not an invoice.");
  const raw = root.localName === "Invoice" ? fromUbl(root) : fromCii(root);

  if (CREDIT.has(raw.type)) throw new Error("This is a credit note. It gives money back, so there is nothing to collect.");
  if (!raw.number) throw new Error("This invoice has no number.");
  if (raw.currency !== "EUR" && raw.currency !== "USD") throw new Error(`This invoice is in ${raw.currency || "no currency"}. Only euros and dollars can be collected here.`);
  if (!/^\d{1,7}(\.\d{1,7})?$/.test(raw.amount) || toE7(raw.amount) <= 0n) throw new Error(`This invoice asks for ${raw.amount || "nothing"} ${raw.currency}, so there is nothing to collect.`);

  const notes: string[] = [];
  const last = now + (MAX_EXPIRY_DAYS - 1) * DAY;
  let dueAt = endOfDay(raw.due);
  if (dueAt !== null && dueAt <= now) {
    notes.push("The due date in the file has passed, so the payment page shows none.");
    dueAt = null;
  } else if (dueAt !== null && dueAt > last) {
    notes.push(`The due date is more than ${MAX_EXPIRY_DAYS - 1} days away, so the payment page shows none. The client has ${MAX_EXPIRY_DAYS} days to pay.`);
    dueAt = null;
  }

  let early: EInvoice["early"] = null;
  if (raw.discounts.length > 0) {
    const open = raw.discounts
      .map((d) => ({ ...d, bps: Math.round(d.percent * 100), until: endOfDay(raw.issued, d.days) }))
      .filter((d) => Number.isInteger(d.days) && d.until !== null && d.until > now && d.bps > 0)
      .sort((a, b) => a.until! - b.until!);
    const [first] = open;
    if (!first) notes.push("The discount in the file has run out.");
    else if (first.partOnly || Number(raw.amount) !== Number(raw.total)) notes.push("The discount in the file is not on the whole amount, so it is left out here.");
    else if (first.bps > MAX_DISCOUNT_BPS) notes.push("The discount in the file is above 25%, so it is left out here.");
    else if (dueAt !== null && first.until! > dueAt) notes.push("The discount in the file lasts longer than the due date, so it is left out here.");
    else if (first.until! > last) notes.push("The discount in the file lasts too long to be set here.");
    else {
      early = { until: first.until!, bps: first.bps };
      if (open.length > 1) notes.push("The file has more than one discount. Only the first one is set here.");
    }
  }
  return { ...file, number: raw.number, currency: raw.currency, amount: raw.amount, seller: raw.seller, buyer: raw.buyer, dueAt, early, notes };
}

/** How long the escrow invoice stays payable: two weeks past the due date, a month at least. */
export function expiryDaysFor(doc: Pick<EInvoice, "dueAt">, now = Math.floor(Date.now() / 1000)): number {
  return Math.min(MAX_EXPIRY_DAYS, Math.max(30, Math.ceil(((doc.dueAt ?? now) - now) / DAY) + 14));
}

/** Inflates `data`. Bytes after its end are allowed, a PDF has some there. */
async function inflate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new DecompressionStream("deflate");
  const writer = stream.writable.getWriter();
  writer.write(new Uint8Array(data)).catch(() => undefined);
  writer.close().catch(() => undefined);
  const reader = stream.readable.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_XML_BYTES) break;
      parts.push(value);
    }
  } catch {
    // What came out before the end of the data is complete, or no XML at all.
  }
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) out.set(p, (at += p.length) - p.length);
  return out;
}

/** The invoice XML that a ZUGFeRD or Factur-X PDF carries as an attachment. */
export async function xmlInPdf(bytes: Uint8Array): Promise<string | null> {
  // One character per byte, so a position in the text is a position in the file.
  const pdf = new TextDecoder("windows-1252").decode(bytes);
  for (const m of pdf.matchAll(/stream\r?\n/g)) {
    if (pdf.slice(m.index - 3, m.index) === "end") continue;
    const dict = pdf.slice(Math.max(pdf.lastIndexOf(" obj", m.index), m.index - 2_000), m.index);
    if (!dict.includes("/EmbeddedFile")) continue;
    const from = m.index + m[0].length;
    const to = pdf.indexOf("endstream", from);
    if (to < 0) return null;
    const data = bytes.subarray(from, to);
    const xml = new TextDecoder().decode(dict.includes("/FlateDecode") ? await inflate(data) : data);
    if (/<(\w+:)?(CrossIndustryInvoice|CrossIndustryDocument|Invoice)[\s>]/.test(xml)) return xml.trim();
  }
  return null;
}

/** Reads a dropped file. Throws with a sentence for the seller when it is no invoice that can be collected. */
export async function readInvoiceFile(file: File): Promise<EInvoice> {
  if (file.size > DOCUMENT_MAX_BYTES) throw new Error(`This file has ${(file.size / 1_048_576).toFixed(1)} MB. An invoice can have up to 10 MB.`);
  const bytes = new Uint8Array(await file.arrayBuffer());
  const isPdf = new TextDecoder("windows-1252").decode(bytes.subarray(0, 1_024)).includes("%PDF-");
  const xml = isPdf ? await xmlInPdf(bytes) : new TextDecoder(bytes[0] === 0xff ? "utf-16le" : "utf-8").decode(bytes);
  if (xml === null) throw new Error("This PDF has no invoice data inside. Drop a ZUGFeRD or Factur-X PDF, or an XRechnung file.");
  if (!isPdf && !xml.trimStart().startsWith("<") && !xml.startsWith("\uFEFF")) throw new Error("This is not an e-invoice. Drop a ZUGFeRD or Factur-X PDF, or an XRechnung file.");
  return parseInvoiceXml(xml, { hash: await sha256HexOf(bytes), fileName: file.name });
}

const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** An invoice to try this with: made-up companies, issued today, 2% off within a week. */
export function sampleInvoice(today = new Date()): File {
  const day = (plus: number) => iso(new Date(today.getFullYear(), today.getMonth(), today.getDate() + plus));
  const number = `NQ-${day(0).replace(/-/g, "")}`;
  const party = (role: string, name: string, street: string, city: string, zone: string, country: string, vat: string, mail: string, contact: string) =>
    `<cac:${role}><cac:Party><cbc:EndpointID schemeID="EM">${mail}</cbc:EndpointID><cac:PostalAddress><cbc:StreetName>${street}</cbc:StreetName><cbc:CityName>${city}</cbc:CityName><cbc:PostalZone>${zone}</cbc:PostalZone><cac:Country><cbc:IdentificationCode>${country}</cbc:IdentificationCode></cac:Country></cac:PostalAddress>${vat && `<cac:PartyTaxScheme><cbc:CompanyID>${vat}</cbc:CompanyID><cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme></cac:PartyTaxScheme>`}<cac:PartyLegalEntity><cbc:RegistrationName>${name}</cbc:RegistrationName></cac:PartyLegalEntity>${contact}</cac:Party></cac:${role}>`;
  const eur = (name: string, value: string) => `<cbc:${name} currencyID="EUR">${value}</cbc:${name}>`;
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2" xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">
<cbc:CustomizationID>urn:cen.eu:en16931:2017#compliant#urn:xeinkauf.de:kosit:xrechnung_3.0</cbc:CustomizationID>
<cbc:ProfileID>urn:fdc:peppol.eu:2017:poacc:billing:01:1.0</cbc:ProfileID>
<cbc:ID>${number}</cbc:ID>
<cbc:IssueDate>${day(0)}</cbc:IssueDate>
<cbc:DueDate>${day(14)}</cbc:DueDate>
<cbc:InvoiceTypeCode>380</cbc:InvoiceTypeCode>
<cbc:Note>Sample invoice. Both companies are made up.</cbc:Note>
<cbc:DocumentCurrencyCode>EUR</cbc:DocumentCurrencyCode>
<cbc:BuyerReference>Shop window</cbc:BuyerReference>
<cac:InvoicePeriod><cbc:StartDate>${day(-7)}</cbc:StartDate><cbc:EndDate>${day(0)}</cbc:EndDate></cac:InvoicePeriod>
${party("AccountingSupplierParty", "North Quay Design (sample)", "Hafenstrasse 1", "Hamburg", "20457", "DE", "DE123456789", "studio@example.com", `<cac:Contact><cbc:Name>Studio desk</cbc:Name><cbc:Telephone>+49 40 000000</cbc:Telephone><cbc:ElectronicMail>studio@example.com</cbc:ElectronicMail></cac:Contact>`)}
${party("AccountingCustomerParty", "Lindenhof Books (sample)", "Marktplatz 2", "Leipzig", "04109", "DE", "", "books@example.com", "")}
<cac:PaymentMeans><cbc:PaymentMeansCode>1</cbc:PaymentMeansCode></cac:PaymentMeans>
<cac:PaymentTerms><cbc:Note>#SKONTO#TAGE=7#PROZENT=2.00#
</cbc:Note></cac:PaymentTerms>
<cac:TaxTotal>${eur("TaxAmount", "1.52")}<cac:TaxSubtotal>${eur("TaxableAmount", "8.00")}${eur("TaxAmount", "1.52")}<cac:TaxCategory><cbc:ID>S</cbc:ID><cbc:Percent>19</cbc:Percent><cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme></cac:TaxCategory></cac:TaxSubtotal></cac:TaxTotal>
<cac:LegalMonetaryTotal>${eur("LineExtensionAmount", "8.00")}${eur("TaxExclusiveAmount", "8.00")}${eur("TaxInclusiveAmount", "9.52")}${eur("PayableAmount", "9.52")}</cac:LegalMonetaryTotal>
<cac:InvoiceLine><cbc:ID>1</cbc:ID><cbc:InvoicedQuantity unitCode="H87">1</cbc:InvoicedQuantity>${eur("LineExtensionAmount", "8.00")}<cac:Item><cbc:Name>Shop window lettering</cbc:Name><cac:ClassifiedTaxCategory><cbc:ID>S</cbc:ID><cbc:Percent>19</cbc:Percent><cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme></cac:ClassifiedTaxCategory></cac:Item><cac:Price>${eur("PriceAmount", "8.00")}</cac:Price></cac:InvoiceLine>
</Invoice>
`;
  return new File([xml], `${number}.xml`, { type: "application/xml" });
}

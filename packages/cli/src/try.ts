import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  Address,
  Keypair,
  Operation,
  PAIDMARK_ERRORS,
  PARCEL_PIECE_BYTES,
  PaidmarkStellar,
  SorobanDataBuilder,
  TransactionBuilder,
  bytesEqual,
  bytesToHex,
  confirmSigned,
  contractFailure,
  deriveDepositBoxAddress,
  explorerTx,
  friendbotFund,
  fromE7,
  hexToBytes,
  makeParcel,
  newOfferSalt,
  openParcel,
  parcelHash,
  pieceProof,
  rpc,
  scv,
  sendSigned,
  sha256HexOf,
  slipLedgerProblem,
  toE7,
  withNewEnvelope,
  xdr,
  type BadPiece,
  type Deployment,
  type FxQuoteJson,
  type InvoiceJson,
  type InvokeResult,
} from "@paidmark/sdk";

/**
 * `paidmark try`: sells a file on Stellar Testnet, then tries to cheat from both sides. Everything goes
 * straight to the public Testnet; no server of Paidmark takes part and the file stays on this computer.
 */

const SITE = "https://paidmark.onrender.com";
const PRICE_EUR = "2";
/** What the client sends on top of the price. */
const EXTRA = toE7("3");
const DAY = 86_400;

export interface TryStep {
  title: string;
  /** What happened, one line each. */
  lines: string[];
  /** Set when the contract refused: its error, read from the failed transaction. */
  refused?: { code: number; name: string };
  txHash: string;
  explorerUrl: string;
}

export interface TryResult {
  network: "stellar:testnet";
  escrow: string;
  sale: { invoiceId: number; sellerGotXlm: string; receipt: string };
  cheat: { invoiceId: number; sentXlm: string; returnedXlm: string };
  steps: TryStep[];
  seconds: number;
}

export interface TryOptions {
  /** The work to sell. The example is a brand sheet, a PNG picture. */
  file?: string;
  onStep?: (step: TryStep, index: number) => void;
}

/** The example, next to this program in the npm package or in the repository. */
export function exampleWork(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const found = [join(here, "../assets/brand-sheet.png"), join(here, "../../../apps/api/assets/demo-work/work-1.png")].find((p) => existsSync(p));
  if (!found) throw new Error("the example file was not found; name one of yours: paidmark try <file>");
  return found;
}

/** The first bytes of a file, as a person compares them. */
const head = (bytes: Uint8Array) => bytesToHex(bytes.subarray(0, 8)).replace(/(..)(?=.)/g, "$1 ");
const kb = (bytes: number) => `${Math.max(1, Math.round(bytes / 1024))} kB`;

export async function runTry(d: Deployment, options: TryOptions = {}): Promise<TryResult> {
  const started = Date.now();
  const path = options.file ?? exampleWork();
  const file = new Uint8Array(readFileSync(path));
  const name = options.file ? basename(path) : "brand-sheet.png";
  const escrow = d.contracts.escrow.contractId;
  const xlm = d.references.nativeXlmSac;
  const chain = new PaidmarkStellar({ rpcUrl: d.rpcUrl, readSource: d.deployer });

  const open = async () => {
    const account = Keypair.random();
    await friendbotFund(account.publicKey());
    for (let tries = 20; tries > 0; tries--) {
      if (await chain.server.getAccount(account.publicKey()).then(() => true, () => false)) return account;
      await new Promise((r) => setTimeout(r, 700));
    }
    throw new Error("the Testnet did not show a new account in time; try again in a minute");
  };
  // Somebody else's invoice may take the number this one was simulated with; then it is built again.
  // Of all who ask at once one gets through per ledger, so eight tries are enough for eight of them.
  const call = (source: Keypair, method: string, args: xdr.ScVal[]) => withNewEnvelope(() => chain.invoke({ source, contractId: escrow, method, args }), Array<number>(7).fill(500));
  const review = async (id: number) => (await chain.read<{ file_hash: string; key_hash: string; pieces_root: string; file_key: string | null }[]>(escrow, "get_milestone_review", [scv.u64(id)])).value[0]!;

  /** From the invoice to the open file. `spoil` hides one broken piece in the delivery. */
  const sell = async (reference: string, extra: bigint, broken: boolean, tell: (title: string, lines: string[], r: InvokeResult) => void) => {
    const [seller, client] = await Promise.all([open(), open()]);
    const [me, payer] = [seller.publicKey(), client.publicKey()];
    const created = await call(seller, "create_invoice", [
      scv.address(me),
      scv.option(null),
      scv.string(reference),
      scv.symbol("EUR"),
      scv.i128(toE7(PRICE_EUR)),
      scv.address(xlm),
      scv.symbol("XLM"),
      scv.vec([]),
      scv.u32(300),
      scv.u64(Math.floor(Date.now() / 1000) + 30 * DAY),
      scv.vec([scv.struct({ label: scv.string("Final file"), bps: scv.u32(10_000) })]),
      scv.vec([scv.struct({ recipient: scv.address(me), bps: scv.u32(10_000) })]),
      scv.struct({ arbiter: scv.option(null), decision_secs: scv.u64(14 * DAY), undecided_bps: scv.u32(5_000) }),
      scv.struct({ early_until: scv.u64(0), early_bps: scv.u32(0), due_ts: scv.u64(0), late_bps: scv.u32(0) }),
      scv.option(null),
    ]);
    const id = Number(created.returnValue);
    const at = [scv.u64(id), scv.u32(0)];
    const quote = (await chain.read<FxQuoteJson>(escrow, "quote_invoice", [scv.u64(id), scv.symbol("XLM")])).value;
    tell("The seller writes an invoice", [`#${id}: ${PRICE_EUR}.00 EUR, today ${fromE7(quote.pay_amount_stroops, 2)} XLM by the price feed on the ledger. No arbiter, and nobody between the two sides.`], created);

    const [box, parcel] = await Promise.all([
      deriveDepositBoxAddress({ escrowContractId: escrow, invoiceId: id, payer, networkPassphrase: chain.networkPassphrase }),
      (async () => {
        const pieces = Math.ceil(file.length / PARCEL_PIECE_BYTES);
        return makeParcel({ escrow, invoice: id, milestone: 0, name, type: "application/octet-stream", file, linkSecret: newOfferSalt(), keyAt: "studio", ...(broken ? { spoil: Math.floor(pieces * 0.7) } : {}) });
      })(),
    ]);
    // One percent more than the quote covers a price that moves before the next ledger. It comes back like the rest.
    const sent = (BigInt(quote.pay_amount_stroops) * 101n) / 100n + extra;
    const transfer = await chain.transfer(xlm, client, box, sent);
    tell("The client pays from an ordinary wallet", [`One plain transfer of ${fromE7(sent, 2)} XLM to the deposit address of this invoice${extra ? ", more than it costs" : ""}.`], transfer);

    const funded = await call(seller, "fund_from_box", [scv.u64(id), scv.address(payer), scv.symbol("XLM")]);
    const locked = BigInt((funded.returnValue as InvoiceJson).funded_amount);
    tell("The contract locks the price", [`${fromE7(locked, 2)} XLM are locked. The other ${fromE7(sent - locked, 2)} XLM went back to the client in the same transaction.`], funded);

    const { slip, leaves, sealed, keyHex } = parcel;
    const delivered = await call(seller, "mark_milestone_delivered", [
      ...at,
      scv.bytes(hexToBytes(await parcelHash(slip))),
      scv.struct({ key_hash: scv.bytes(hexToBytes(slip.key)), pieces_root: scv.bytes(hexToBytes(slip.pieces)) }),
    ]);
    const before = await review(id);
    const wrong = await slipLedgerProblem(slip, { fileHash: before.file_hash, keyHash: before.key_hash, piecesRoot: before.pieces_root });
    if (wrong !== null) throw new Error(`the delivery does not match the ledger: ${wrong}`);
    const pieces = leaves.length / 64;
    tell("The seller delivers the finished file, locked", [`${name}, ${kb(file.length)} in ${pieces} sealed ${pieces === 1 ? "piece" : "pieces"}. The client has every byte and can open none: ${head(sealed)} ...`], delivered);

    // The secret stays with the client. With it the client's own device ends the check, not a server.
    const secret = newOfferSalt();
    const approved = await call(client, "release_milestone", [...at, scv.bytes(hexToBytes(await sha256HexOf(hexToBytes(secret))))]);
    tell("The client approves", ["The money is set aside for the seller, who does not have it yet."], approved);

    const key = await call(seller, "open_delivery", [...at, scv.bytes(hexToBytes(keyHex))]);
    const { file_key } = await review(id);
    // From here on the client uses the key on the ledger, not the seller's.
    const opened = await openParcel(slip, leaves, sealed, file_key!);
    if (Boolean(opened.bad) !== broken) throw new Error(`the file of invoice #${id} opened differently than it was made`);
    if (!opened.bad && !bytesEqual(opened.file, file)) throw new Error(`the file of invoice #${id} is not the one that was sold`);
    return { id, at, seller, client, me, locked, sent, secret, parcel, pieces, opened, key };
  };

  /** Puts a call on the ledger that the contract refuses. A simulation would stop it, so it is built without one. */
  const refused = async (source: Keypair, id: number, bad: BadPiece): Promise<Pick<TryStep, "txHash" | "refused">> => {
    const draft = async (fee: string, op: xdr.Operation) =>
      new TransactionBuilder(await chain.server.getAccount(source.publicKey()), { fee, networkPassphrase: chain.networkPassphrase }).addOperation(op).setTimeout(60);
    // Reading the invoice is the one thing this call and an allowed one have in common.
    const sim = await chain.server.simulateTransaction((await draft("100", Operation.invokeContractFunction({ contract: escrow, function: "get_invoice", args: [scv.u64(id)] }))).build());
    if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
    const known = sim.transactionData;
    const stored = (kind: string) =>
      xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({ contract: new Address(escrow).toScAddress(), key: scv.vec([scv.symbol(kind), scv.u64(id), scv.u32(0)]), durability: xdr.ContractDataDurability.persistent }));
    const data = new SorobanDataBuilder(known.build().toXDR("base64"))
      .setReadOnly([...known.getReadOnly(), ...known.getReadWrite(), ...["FileLock", "FileKey", "Award"].map(stored)])
      .setReadWrite([])
      .setResources(20_000_000, 100_000, 0)
      .setResourceFee(20_000_000n)
      .build();
    const tx = (await draft("100000", Operation.invokeContractFunction({ contract: escrow, function: "prove_bad_piece", args: badPieceArgs(id, bad) }))).setSorobanData(data).build();
    tx.sign(source);
    const { hash } = await sendSigned(chain.server, tx);
    const final = await confirmSigned(chain.server, tx);
    const failure = final.status === rpc.Api.GetTransactionStatus.FAILED ? contractFailure(final.diagnosticEventsXdr ?? []) : null;
    if (!failure) throw new Error(`the ledger did not refuse the claim as expected (${final.status}): ${explorerTx(hash)}`);
    return { txHash: hash, refused: { code: failure.code, name: PAIDMARK_ERRORS[failure.code]?.name ?? "" } };
  };

  const steps: TryStep[] = [];
  const done = (step: Omit<TryStep, "explorerUrl">) => {
    const full = { ...step, explorerUrl: explorerTx(step.txHash) };
    steps.push(full);
    options.onStep?.(full, steps.length);
  };

  // Another seller with a broken file, beside the first one but not in a race with it. It is told after the first story.
  let firstInvoice = (): void => undefined;
  const afterFirst = new Promise<void>((go) => (firstInvoice = go));
  const cheating = afterFirst.then(async () => {
    const c = await sell("Try it: a broken delivery", 0n, true, () => undefined);
    const bad = c.opened.bad!;
    const balance = () => chain.tokenBalance(xlm, c.client.publicKey());
    // The cheated client need not even send this itself: anybody may.
    const before = await balance();
    const proven = await call(c.seller, "prove_bad_piece", badPieceArgs(c.id, bad));
    const returned = (await balance()) - before;
    if (returned !== c.locked) throw new Error(`invoice #${c.id}: ${fromE7(returned)} of ${fromE7(c.locked)} XLM came back`);
    return { ...c, bad, proven, returned };
  });
  cheating.catch(() => undefined);

  const s = await sell("Try it: a finished file", EXTRA, false, (title, lines, r) => {
    firstInvoice();
    done({ title, lines, txHash: r.hash });
  });
  if (s.opened.bad) throw new Error("unreachable");
  done({ title: "The key goes on the ledger, and the file opens", lines: [`Same bytes as the original, checked by SHA-256: ${head(s.opened.file)} ...`], txHash: s.key.hash });

  const claim: BadPiece = pieceProof(s.parcel, 0);
  done({ title: "The client claims that the file is broken, to get the money back", lines: ["The contract opens the piece itself and finds it sound."], ...(await refused(s.client, s.id, claim)) });

  const paid = await call(s.client, "settle_delivery", [...s.at, scv.bytes(hexToBytes(s.secret))]);
  done({ title: "The seller is paid", lines: [`${fromE7(s.locked, 2)} XLM. The client's device found every piece sound and ended the check. Without that, anybody could have paid the seller out an hour later.`], txHash: paid.hash });

  const c = await cheating;
  done({
    title: "Another seller hides one broken piece in the file",
    lines: [`Invoice #${c.id}, piece ${c.bad.piece + 1} of ${c.pieces}. The client's device finds it when the file opens, and the contract opens that piece too.`, `All ${fromE7(c.returned, 2)} XLM went back to the client. Nobody had to decide.`],
    txHash: c.proven.hash,
  });

  return {
    network: "stellar:testnet",
    escrow,
    sale: { invoiceId: s.id, sellerGotXlm: fromE7(s.locked), receipt: `${SITE}/?receipt=${s.id}` },
    cheat: { invoiceId: c.id, sentXlm: fromE7(c.locked), returnedXlm: fromE7(c.returned) },
    steps,
    seconds: Math.round((Date.now() - started) / 1000),
  };
}

const badPieceArgs = (id: number, bad: BadPiece): xdr.ScVal[] => [scv.u64(id), scv.u32(0), scv.u32(bad.piece), scv.bytes(bad.sealed), scv.bytes(bad.plainHash), scv.vec(bad.path.map((h) => scv.bytes(h)))];

/** Colours for a terminal, or none. */
export function paint(on: boolean) {
  const wrap = (code: number) => (s: string) => (on ? `\u001b[${code}m${s}\u001b[0m` : s);
  return { bold: wrap(1), dim: wrap(2), red: wrap(31), green: wrap(32) };
}
type Paint = ReturnType<typeof paint>;

/** Breaks a line between words, so that a narrow terminal does not break it inside one. */
const fold = (line: string): string[] => line.match(/.{1,88}(?:\s|$)/g)?.map((l) => l.trimEnd()) ?? [line];

export function stepText(step: TryStep, index: number, c: Paint): string {
  const verdict = step.refused ? [`   ${c.red("REFUSED")} by the contract: #${step.refused.code} ${step.refused.name}`] : [];
  return [c.bold(`${index}. ${step.title}`), ...step.lines.flatMap(fold).map((l) => `   ${l}`), ...verdict, `   ${c.dim(step.explorerUrl)}`, ""].join("\n");
}

export function summaryText(r: TryResult, c: Paint): string {
  return [
    c.green("The seller of the good file has the money. The client of the broken one has it back."),
    `Two sales in ${r.seconds} seconds on the public Testnet, and no server of Paidmark took part.`,
    `   Receipt: ${c.dim(r.sale.receipt)}`,
    "",
    `Sell a file of your own: npx -y ${SITE}/paidmark.tgz try <file>   (it stays on this computer)`,
    `Or in the browser: ${SITE}`,
  ].join("\n");
}

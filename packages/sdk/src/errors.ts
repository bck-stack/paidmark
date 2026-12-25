/** `PaidmarkError` codes, mirrored from `contracts/paidmark-types/src/error.rs`. */
export const PAIDMARK_ERRORS: Record<number, { name: string; message: string }> = {
  1: { name: "NotInitialized", message: "Contract is not initialized." },
  2: { name: "AlreadyInitialized", message: "Contract is already initialized." },
  3: { name: "InvalidPublicKey", message: "Passkey public key or credential id is invalid." },
  4: { name: "InvalidAuthenticatorData", message: "WebAuthn authenticator data is malformed." },
  5: { name: "UserPresenceFlagMissing", message: "WebAuthn assertion is missing the User Present flag." },
  6: { name: "InvalidClientDataType", message: "clientDataJSON is not a webauthn.get assertion." },
  7: { name: "ChallengeMismatch", message: "WebAuthn challenge does not match the authorization payload." },
  8: { name: "Unauthorized", message: "Caller is not authorized for this invoice." },
  9: { name: "InvalidSplitBps", message: "Split shares must be 1 to 5 unique recipients summing to 10,000 bps." },
  10: { name: "InvalidMilestoneBps", message: "Milestones must be 1 to 5 entries summing to 10,000 bps." },
  11: { name: "InvoiceNotFound", message: "Invoice not found." },
  12: { name: "MissingInvoiceId", message: "Deposit address has no invoice id (use the W... address)." },
  13: { name: "WrongContractAddress", message: "Address or token does not belong to this escrow." },
  14: { name: "InvalidInvoiceState", message: "Invoice is not in a state that allows this action." },
  15: { name: "SlippageExceeded", message: "Live FX moved beyond the invoice slippage guard." },
  16: { name: "StaleOraclePrice", message: "Reflector price is older than the staleness window." },
  17: { name: "StablecoinDepegged", message: "Stablecoin price is outside the depeg tolerance band." },
  18: { name: "OracleUnavailable", message: "Reflector oracle has no price for this asset." },
  19: { name: "MilestoneAlreadyReleased", message: "Milestone was already released." },
  20: { name: "InvalidMilestoneIndex", message: "Milestone index is out of range." },
  21: { name: "InvoiceNotExpired", message: "Invoice has not expired yet." },
  22: { name: "AmountTooLow", message: "Payment is below the live settlement amount." },
  23: { name: "MathOverflow", message: "Arithmetic overflow." },
  24: { name: "AccountAlreadyExists", message: "A passkey account already exists for this credential." },
  25: { name: "InvalidExpiry", message: "Expiry or configuration value is out of range." },
  26: { name: "RpIdMismatch", message: "WebAuthn assertion was made for a different relying party (RP ID hash is pinned)." },
  27: { name: "FuturePriceTimestamp", message: "Reflector price is dated more than 60 seconds ahead of the ledger clock." },
  28: { name: "TxAlreadyReconciled", message: "This transfer (tx_ref) was already reconciled into an invoice." },
  29: { name: "MilestonePendingReview", message: "A delivered milestone is in its review window; it cannot be refunded or claimed yet." },
  30: { name: "MilestoneDisputed", message: "The milestone is disputed and waits for a decision: by the arbiter the invoice names, by both sides agreeing on a split, or by the deadline of the invoice." },
  31: { name: "MilestoneNotDelivered", message: "The contractor has not marked this milestone delivered." },
  32: { name: "ReviewWindowClosed", message: "The review window for this delivered milestone has closed." },
  33: { name: "OracleDivergence", message: "Reflector and the second price source (RedStone, or Chainlink for EUR) are both fresh but further apart than the guard allows." },
  34: { name: "InsufficientUnallocated", message: "The escrow holds less unallocated balance than this refund; funded invoices are never touched." },
  35: { name: "MissingDeliveryHash", message: "A delivery needs the SHA-256 of the delivered file, so both sides can prove which file it was." },
  36: { name: "NothingHeld", message: "The escrow holds no unpaid share for this recipient and token." },
  37: { name: "SecondPriceMissing", message: "Only one price source answers right now, and one alone may price at most 1,000 USD. Try again in a few minutes, or pay in EURC." },
  38: { name: "PayTokenNotAccepted", message: "This invoice does not accept that token." },
  39: { name: "NoArbiter", message: "This invoice names no arbiter: the two sides agree on a split, or the deadline of the dispute settles it." },
  40: { name: "InvalidDateTerms", message: "The discount and due dates must lie before the expiry, the discount first, and neither rate may exceed 25%." },
  41: { name: "FileKeyNeeded", message: "The delivered file is locked: its key has to be on the ledger before this milestone is paid." },
  42: { name: "SealedOfferMismatch", message: "A sealed offer opens only after both sides have sealed one, and only with the number and the salt it was made from." },
  // paidmark-income
  43: { name: "AwardPending", message: "This milestone is decided already. It waits for the key of its file, or for the check of the opened file." },
  44: { name: "NothingAwarded", message: "Nothing was decided about this milestone yet." },
  45: { name: "UnknownPiece", message: "This piece is not part of the delivery on the ledger." },
  46: { name: "PieceIsSound", message: "The key opens this piece as promised, so it proves nothing against the studio." },
  47: { name: "UserVerificationMissing", message: "This account asks for a fingerprint, a face or a PIN, and the signature came without one." },
  48: { name: "RecoveryNotReady", message: "No recovery was asked for, or its waiting time is not over yet." },
  61: { name: "NothingToCount", message: "These invoices have no payment to this account that is not counted yet." },
  62: { name: "OwnPayment", message: "This account paid that invoice itself, so it is no income." },
  63: { name: "OtherOwner", message: "This account already counts its income for another secret." },
  64: { name: "TreeFull", message: "The income contract has no room for another earner." },
  65: { name: "UnknownRoot", message: "The proof was made for a list the contract does not know, or no longer knows. Make a new one." },
  66: { name: "InvalidProof", message: "The proof does not show this statement." },
  67: { name: "InvalidStatement", message: "The amount and the number of payers must be more than zero, and the date may not lie in the future." },
  68: { name: "TooManyInvoices", message: "One transaction counts at most ten invoices." },
  69: { name: "StatementNotFound", message: "There is no such statement." },
  70: { name: "OwnerTaken", message: "This secret already counts the income of another account." },
};

/** Codes of Stellar's own token contract. They overlap with Paidmark's, so what matters is which contract raised one. */
export const TOKEN_ERRORS: Record<number, { name: string; message: string }> = {
  6: { name: "TokenAccountMissing", message: "the address is not an open Stellar account yet" },
  10: { name: "TokenBalanceTooLow", message: "the balance is too small" },
  11: { name: "TokenNotAuthorized", message: "the address may not hold this token" },
  13: { name: "TokenTrustlineMissing", message: "the address has not opted in to this token (no trustline)" },
};

/** Extracts a `PaidmarkError` code from a Soroban error string, if present. */
export function parseContractErrorCode(message: string): number | null {
  const m = /Error\(Contract, #(\d+)\)/.exec(message);
  return m ? Number(m[1]) : null;
}

export function describeContractError(message: string): string {
  const code = parseContractErrorCode(message);
  if (code === null) return message;
  const e = PAIDMARK_ERRORS[code];
  return e ? `${e.name} (#${code}): ${e.message}` : `Contract error #${code}`;
}

const GENERIC = /^\[object [A-Za-z]+\]$/;
const MESSAGE_KEYS = ["message", "error", "detail", "title", "reason", "statusText"] as const;

function jsonOf(v: unknown): string | null {
  try {
    const s = JSON.stringify(v, (_k, x: unknown) =>
      typeof x === "bigint" ? x.toString() : typeof x === "string" && GENERIC.test(x.trim()) ? undefined : x,
    );
    return s && s !== "{}" && s !== "[]" ? s : null;
  } catch {
    return null;
  }
}

function extractMessage(e: unknown, depth: number): string | null {
  if (e === null || e === undefined) return null;
  if (typeof e === "string") return e.trim() && !GENERIC.test(e.trim()) ? e : null;
  if (typeof e === "number" || typeof e === "boolean" || typeof e === "bigint") return String(e);
  if (typeof e !== "object" || depth > 4) return null;
  if (e instanceof Error) {
    const own = extractMessage(e.message, depth + 1);
    if (own) return own;
    return extractMessage((e as { cause?: unknown }).cause, depth + 1) ?? `${e.name || "Error"} (no message)`;
  }
  const o = e as Record<string, unknown>;
  for (const key of MESSAGE_KEYS) {
    const v = o[key];
    if (typeof v === "string") {
      const text = extractMessage(v, depth + 1);
      if (!text) continue;
      // JSON-RPC errors: { code, message, data }.
      const data = typeof o.data === "string" && o.data.trim() ? `: ${o.data}` : "";
      const code = key === "message" && (typeof o.code === "number" || typeof o.code === "string") ? ` (code ${o.code})` : "";
      return `${text}${data}${code}`;
    }
    if (v && typeof v === "object") {
      const inner = extractMessage(v, depth + 1);
      if (inner) return inner;
    }
  }
  // HTTP client errors, for example Horizon: { response: { data: { title, extras } } }.
  const response = o.response as { data?: unknown } | undefined;
  if (response && typeof response === "object") {
    const inner = extractMessage(response.data ?? response, depth + 1);
    if (inner) return inner;
  }
  return jsonOf(o);
}

/**
 * Readable message for any thrown value. Never returns `"[object Object]"`:
 * it reads `message`, nested `error.message`, JSON-RPC `{ code, message,
 * data }` and Horizon `response.data` shapes, then falls back to JSON,
 * truncated to `maxLength` characters.
 */
export function errorMessage(e: unknown, maxLength = 600): string {
  const text = extractMessage(e, 0) ?? (e && typeof e === "object" ? `unknown ${e.constructor?.name ?? "object"} error` : "unknown error");
  return text.length > maxLength ? `${text.slice(0, Math.max(0, maxLength - 3))}...` : text;
}

/** Wraps any thrown value into an `Error` with a readable message. */
export function toError(e: unknown): Error {
  if (e instanceof Error && extractMessage(e.message, 0)) return e;
  const err = new Error(errorMessage(e));
  (err as { cause?: unknown }).cause = e;
  return err;
}

export class PaidmarkContractError extends Error {
  readonly code: number | null;
  readonly errorName: string | null;
  /** `raisedBy` is "token" when the coin's contract refused, not one of Paidmark's. */
  constructor(
    raw: string,
    readonly raisedBy: "paidmark" | "token" = "paidmark",
  ) {
    const code = parseContractErrorCode(raw);
    const fromToken = raisedBy === "token" && code !== null;
    super(fromToken ? `The coin's own contract refused the payment: ${TOKEN_ERRORS[code]?.message ?? `error #${code}`}.` : describeContractError(raw));
    this.code = code;
    this.errorName = code === null ? null : fromToken ? (TOKEN_ERRORS[code]?.name ?? "TokenRefused") : (PAIDMARK_ERRORS[code]?.name ?? null);
  }
}

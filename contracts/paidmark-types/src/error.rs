use soroban_sdk::contracterror;

/// Every error a Paidmark contract can return. Codes are stable and are
/// mirrored in `@paidmark/sdk` so clients can show readable messages.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum PaidmarkError {
    NotInitialized = 1,
    AlreadyInitialized = 2,
    InvalidPublicKey = 3,
    InvalidAuthenticatorData = 4,
    UserPresenceFlagMissing = 5,
    InvalidClientDataType = 6,
    ChallengeMismatch = 7,
    Unauthorized = 8,
    InvalidSplitBps = 9,
    InvalidMilestoneBps = 10,
    InvoiceNotFound = 11,
    MissingInvoiceId = 12,
    WrongContractAddress = 13,
    InvalidInvoiceState = 14,
    SlippageExceeded = 15,
    StaleOraclePrice = 16,
    StablecoinDepegged = 17,
    OracleUnavailable = 18,
    MilestoneAlreadyReleased = 19,
    InvalidMilestoneIndex = 20,
    InvoiceNotExpired = 21,
    AmountTooLow = 22,
    MathOverflow = 23,
    AccountAlreadyExists = 24,
    InvalidExpiry = 25,
    RpIdMismatch = 26,
    FuturePriceTimestamp = 27,
    TxAlreadyReconciled = 28,
    MilestonePendingReview = 29,
    MilestoneDisputed = 30,
    MilestoneNotDelivered = 31,
    ReviewWindowClosed = 32,
    /// The primary (Reflector) and secondary (RedStone, or Chainlink for
    /// EUR) oracle prices are both fresh but further apart than
    /// `max_deviation_bps`.
    OracleDivergence = 33,
    /// `refund_unallocated_deposit` asked for more than the escrow holds
    /// outside every invoice (`balance - tracked_balance`).
    InsufficientUnallocated = 34,
    /// `mark_milestone_delivered` without the SHA-256 of the delivered work.
    MissingDeliveryHash = 35,
    /// The escrow holds no unpaid share for this recipient and token.
    NothingHeld = 36,
    /// Only one price source answers, and the amount is above what one source may decide.
    SecondPriceMissing = 37,
    /// The invoice cannot be paid in this token.
    PayTokenNotAccepted = 38,
    /// The invoice names no arbiter: only both sides together, or the deadline, end a dispute.
    NoArbiter = 39,
    /// Discount or due dates outside the life of the invoice, in the wrong order, or a rate above 25%.
    InvalidDateTerms = 40,
    /// The contractor locked the delivered file: the milestone pays only together with the key that opens it.
    FileKeyNeeded = 41,
    /// A sealed offer opens only after both sides have sealed one, and only
    /// with the number and the salt it was made from.
    SealedOfferMismatch = 42,
    /// The milestone is decided and waits for the key of its file, or for the check of the opened file.
    AwardPending = 43,
    /// Nothing was decided about this milestone yet.
    NothingAwarded = 44,
    /// The piece is not part of the delivery on the ledger.
    UnknownPiece = 45,
    /// The key opens this piece as promised.
    PieceIsSound = 46,
    /// The account asks for a fingerprint, face or PIN, and this assertion had none.
    UserVerificationMissing = 47,
    /// There is no recovery to finish, or its waiting time is not over.
    RecoveryNotReady = 48,
}

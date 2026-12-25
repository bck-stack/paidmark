//! What the escrow stores and returns.

use paidmark_types::{MilestoneSpec, SplitRule};
use soroban_sdk::{
    contractclient, contracttype, Address, BytesN, Env, MuxedAddress, String, Symbol, Vec,
};

#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum InvoiceStatus {
    Draft,
    Funded,
    PartiallyReleased,
    Completed,
    Refunded,
}

#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum FundingMethod {
    None,
    MuxedDeposit,
    DirectReconcile,
    DepositBox,
}

/// What the day of the payment does to the amount. Set when the invoice is
/// created and never changed, so the payer sees both cases before paying.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DateTerms {
    /// Paid until this moment, `early_bps` of the payment goes back to the payer. 0: no discount.
    pub early_until: u64,
    pub early_bps: u32,
    /// Due date. After it the amount grows once by `late_bps`. 0: no due date.
    pub due_ts: u64,
    pub late_bps: u32,
}

/// How a dispute ends, fixed when the invoice is created and visible before
/// it is paid. A dispute always ends: by the arbiter, by both sides agreeing
/// on a split at any time (`offer_split`), or by the deadline.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DisputeTerms {
    /// Who may decide a dispute. `None`: nobody but the two sides together.
    pub arbiter: Option<Address>,
    /// A dispute older than this is settled by `undecided_bps`.
    pub decision_secs: u64,
    /// The contractor's part of the disputed milestone when nobody decided in
    /// time; the payer gets the rest back.
    pub undecided_bps: u32,
}

/// One more token an invoice can be paid in, with its creation quote.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PayOption {
    pub symbol: Symbol,
    pub token: Address,
    pub quoted_pay_amount_stroops: i128,
    pub quoted_fx_rate_e7: i128,
}

/// `pay_token`, `pay_symbol` and the quote belong to the first token the
/// invoice accepts, and to the token it was paid in once it is funded.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Invoice {
    pub id: u64,
    pub creator: Address,
    pub payer: Option<Address>,
    pub reference: String,
    /// SHA-256 of the invoice document this one asks to be paid, if there is one.
    pub document: Option<BytesN<32>>,
    pub invoice_currency: Symbol,
    pub invoice_amount_e7: i128,
    pub pay_token: Address,
    pub pay_symbol: Symbol,
    pub also_accepts: Vec<PayOption>,
    pub max_slippage_bps: u32,
    pub expiry_ts: u64,
    pub created_at: u64,
    pub created_ledger: u32,
    pub milestones: Vec<MilestoneSpec>,
    pub released: Vec<bool>,
    pub splits: Vec<SplitRule>,
    pub arbiter: Option<Address>,
    pub decision_secs: u64,
    pub undecided_bps: u32,
    pub dates: DateTerms,
    pub status: InvoiceStatus,
    pub quoted_pay_amount_stroops: i128,
    pub quoted_fx_rate_e7: i128,
    pub funded_amount: i128,
    pub released_amount: i128,
    pub refunded_amount: i128,
    /// Early payment discount that went back to the payer, not part of `funded_amount`.
    pub discount_amount: i128,
    /// Late fee the payment included, in the invoice currency.
    pub late_fee_e7: i128,
    pub locked_pay_usd_e7: i128,
    pub locked_fx_rate_e7: i128,
    pub funded_at: u64,
    pub funded_ledger: u32,
    pub funding_method: FundingMethod,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SplitPayout {
    pub recipient: Address,
    pub bps: u32,
    pub amount: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MilestoneReceipt {
    pub invoice_id: u64,
    pub milestone_index: u32,
    pub label: String,
    pub payout_amount: i128,
    pub payout_usd_e7: i128,
    pub locked_fx_rate_e7: i128,
    pub payouts: Vec<SplitPayout>,
    pub released_at: u64,
    pub released_ledger: u32,
}

/// How a delivered file is locked. The file is cut into pieces of
/// `PIECE_BYTES`; `pieces_root` commits to every sealed piece together with the
/// hash of what must come out of it, so that `prove_bad_piece` can show a
/// single wrong one. `key_hash` is the SHA-256 of the key that opens them all.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FileLock {
    pub key_hash: BytesN<32>,
    pub pieces_root: BytesN<32>,
}

/// A decision that pays for a locked file. The money is set aside for it and
/// moves once the key is on the ledger and the opened file was checked.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Award {
    pub contractor_bps: u32,
    /// `None`: the whole milestone. Otherwise a split, `true` when both sides
    /// agreed on it and `false` when the deadline of a dispute decided.
    pub agreed: Option<bool>,
    pub awarded_at: u64,
    /// SHA-256 of a secret the payer's device gives out when every piece of
    /// the opened file is right.
    pub confirm: Option<BytesN<32>>,
    /// 0 until the key is on the ledger.
    pub opened_at: u64,
}

/// Review state of one milestone. `delivered_at == 0` means the contractor
/// has not marked it delivered; `review_ends_at` is then 0 too.
/// `disputed_at` and `dispute_timeout_at` are 0 unless the milestone is
/// disputed; then `dispute_timeout_at == disputed_at + decision_secs`.
/// `payer_offer` and `contractor_offer` are the splits each side would accept
/// (the contractor's part in bps, see `offer_split`). `payer_sealed` and
/// `contractor_sealed` are the hashes of offers nobody can read yet, see
/// `seal_offer`.
/// `file_hash` is the SHA-256 the contractor committed to at delivery; it
/// stays readable after the milestone is paid or refunded.
/// `key_hash` and `pieces_root` are set when the delivered file is locked (see
/// `FileLock`); `file_key` is the key that opens it, published by
/// `open_delivery`. `award_bps` and the four fields after it say what was
/// decided about a locked file, until its money moves (see `Award`);
/// `award_ends_at` is when the time for the key is over or, once the file is
/// open, the time for the check.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MilestoneReview {
    pub milestone_index: u32,
    pub released: bool,
    pub delivered_at: u64,
    pub review_ends_at: u64,
    pub disputed: bool,
    pub disputed_at: u64,
    pub dispute_timeout_at: u64,
    pub file_hash: Option<BytesN<32>>,
    pub key_hash: Option<BytesN<32>>,
    pub pieces_root: Option<BytesN<32>>,
    pub file_key: Option<BytesN<32>>,
    pub award_bps: Option<u32>,
    pub award_confirm: Option<BytesN<32>>,
    pub awarded_at: u64,
    pub opened_at: u64,
    pub award_ends_at: u64,
    pub payer_offer: Option<u32>,
    pub contractor_offer: Option<u32>,
    pub payer_sealed: Option<BytesN<32>>,
    pub contractor_sealed: Option<BytesN<32>>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EscrowStats {
    pub total_invoices: u32,
    pub funded_invoices: u32,
    pub completed_invoices: u32,
    pub refunded_invoices: u32,
    pub milestones_released: u32,
    pub direct_reconciliations: u32,
    pub total_funded_usd_e7: i128,
    pub next_invoice_id: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EscrowConfig {
    pub admin: Address,
    pub fx_guard: Address,
    /// Trusted reconciler of plain transfers to a `W...` address. Decides a
    /// dispute only on an invoice that names it.
    pub arbiter: Address,
    /// Wasm of `paidmark-deposit-box`. Fixed at deployment: nobody can change
    /// what gets deployed at an address that already holds a payer's money.
    pub deposit_box_wasm: BytesN<32>,
}

/// A share the escrow keeps because its recipient could not be paid.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HeldShare {
    pub recipient: Address,
    pub amount: i128,
}

/// The entry point of `paidmark-deposit-box` the escrow calls.
#[contractclient(name = "DepositBoxClient")]
pub trait DepositBoxInterface {
    fn pay(env: Env, token: Address, to: MuxedAddress, amount: i128);
}

#[contracttype]
pub(crate) enum DataKey {
    Config,
    Stats,
    PayToken(Symbol),
    Tracked(Address),
    Invoice(u64),
    Receipts(u64),
    /// Transaction hash of a reconciled direct transfer -> invoice id, or
    /// `REFUNDED_TX_MARKER` once it was refunded as unallocated.
    ReconciledTx(BytesN<32>),
    /// `(invoice id, milestone index)` -> ledger timestamp of delivery.
    MilestoneDeliveredAt(u64, u32),
    /// `(invoice id, milestone index)` -> `true` while disputed.
    MilestoneDisputed(u64, u32),
    /// `(invoice id, milestone index)` -> ledger timestamp of the dispute.
    MilestoneDisputedAt(u64, u32),
    /// `(invoice id, milestone index)` -> SHA-256 of the delivered work.
    MilestoneFile(u64, u32),
    /// `(invoice id, milestone index)` -> `FileLock`; absent when the
    /// delivered file is not locked.
    FileLock(u64, u32),
    /// `(invoice id, milestone index)` -> the key, once it was given out.
    FileKey(u64, u32),
    /// `(invoice id, milestone index)` -> `Award`, until its money moves.
    Award(u64, u32),
    /// `(invoice id, milestone index, by the payer)` -> the contractor's part
    /// in bps this side would accept.
    SplitOffer(u64, u32, bool),
    /// Same key -> hash of the split this side would accept, see `seal_offer`.
    SealedOffer(u64, u32, bool),
    /// `(recipient, token)` -> shares the recipient could not receive when
    /// they were paid out. They stay part of `Tracked(token)`.
    HeldShare(Address, Address),
    /// Token -> sum of every held share.
    HeldTotal(Address),
}

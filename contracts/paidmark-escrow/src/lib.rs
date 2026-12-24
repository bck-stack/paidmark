//! `paidmark-escrow`: CAP-84 muxed invoice registry with FX-locked funding,
//! milestone release, automatic split payouts, a contractor review window
//! and expiry refunds.
//!
//! Every invoice has a unique muxed contract deposit address
//! `W... = (escrow contract, invoice id)`. Payments to that address carry the
//! invoice id in the address itself, so no memo is ever needed.
//!
//! An invoice can also be paid with a plain token transfer to its deposit
//! box: an address derived per invoice and payer (`deposit_box`). The address
//! itself commits to both, so anyone can lock the money into the invoice
//! (`fund_from_box`) and it can only ever go to that invoice or back to that
//! payer (`refund_box`). No trusted party is involved.
//!
//! Storage rule: the host rejects `MuxedAddress` as a storage key, so the
//! invoice id is extracted with `MuxedAddress::id()` and every key uses the
//! plain `u64` id.
//!
//! A dispute always ends, and no key of this contract's operator is needed
//! for it: both sides agree on a split (`offer_split`), the arbiter the
//! invoice names decides (`resolve_dispute`), or the deadline passes and
//! anyone applies the split the invoice has named since its creation
//! (`settle_lapsed_dispute`). An arbiter can never send escrow anywhere
//! except to the invoice's own split recipients or back to its payer.
//!
//! An invoice can accept several tokens (`also_accepts`). The payer picks one
//! of them, and from the payment on the invoice is an invoice in that token.
//!
//! Roles: `admin` registers settlement tokens and rotates `arbiter`, the
//! trusted reconciler: the only party that can lock a plain SAC transfer to
//! the shared `W...` address into an invoice
//! (`reconcile_direct_muxed_deposit`, after checking the transfer event off
//! chain). It has no say in a dispute unless the invoice names it.
//! It can also return a deposit that never became part of any invoice
//! (`refund_unallocated_deposit`), but only up to
//! `balance - tracked_balance`, so it can never touch a stroop of a funded
//! invoice.
//!
//! A direct `W...` transfer that is slightly below the
//! live quote because of an FX tick is still reconciled inside the
//! invoice's `max_slippage_bps`; a transfer that cannot be reconciled
//! (larger FX move, late or partial payment) or the excess of an overpaying
//! transfer stays unallocated and the arbiter can refund it to the verified
//! sender. A creator can refresh a drifted `Draft` quote with
//! `requote_invoice`.
#![no_std]

use paidmark_types::{
    bps_share, checked_add, checked_sub, usd_value_e7, validate_milestones, validate_splits,
    within_slippage, FxGuardClient, FxQuote, MilestoneSpec, PaidmarkError, SplitRule,
    MAX_SLIPPAGE_BPS,
};
use soroban_sdk::{
    contract, contractclient, contractevent, contractimpl, contracttype, token, xdr::ToXdr,
    Address, Bytes, BytesN, ContractExecutable, Env, IntoVal, MuxedAddress, String, Symbol, Vec,
};

#[cfg(test)]
mod test;

/// All of a milestone.
const TOTAL_BPS: u32 = 10_000;
/// First invoice id. Ids are sequential from here.
pub const FIRST_INVOICE_ID: u64 = 1001;
/// Longest allowed invoice lifetime (366 days).
pub const MAX_INVOICE_LIFETIME_SECS: u64 = 366 * 86_400;
/// Maximum invoice reference length in bytes.
pub const MAX_REFERENCE_LEN: u32 = 64;
/// Maximum page size for `list_invoice_ids`.
pub const MAX_PAGE: u32 = 50;
/// Review window after the contractor marks a milestone delivered (7 days).
/// The payer can dispute inside it; once it passes without a dispute anyone
/// can release the milestone with `claim_milestone_after_review`.
pub const REVIEW_WINDOW_SECS: u64 = 7 * 86_400;
/// Bounds of `DisputeTerms::decision_secs`.
pub const MIN_DECISION_SECS: u64 = 3_600;
pub const MAX_DECISION_SECS: u64 = 30 * 86_400;
/// How many tokens an invoice may accept besides its first one.
pub const MAX_OTHER_PAY_TOKENS: u32 = 3;
/// Largest early payment discount and largest late fee (25%).
pub const MAX_DATE_BPS: u32 = 2_500;
/// `get_reconciled_tx` value of a `tx_ref` spent by
/// `refund_unallocated_deposit` (invoice ids start at 1001, so 0 is free).
pub const REFUNDED_TX_MARKER: u64 = 0;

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
/// `key_hash` is set when the delivered file is locked; `file_key` is the key
/// that opened it, published by the transaction that paid the milestone.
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
    pub file_key: Option<BytesN<32>>,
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
enum DataKey {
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
    /// `(invoice id, milestone index)` -> SHA-256 of the key that opens the
    /// delivered file; absent when the file is not locked.
    FileKeyHash(u64, u32),
    /// `(invoice id, milestone index)` -> the key, once the milestone was paid.
    FileKey(u64, u32),
    /// `(invoice id, milestone index, by the payer)` -> the contractor's part
    /// in bps this side would accept.
    SplitOffer(u64, u32, bool),
    /// Same key -> hash of the split this side would accept, see `seal_offer`.
    SealedOffer(u64, u32, bool),
    /// Same key -> the split a sealed offer of this round turned out to be.
    OpenedOffer(u64, u32, bool),
    /// `(recipient, token)` -> shares the recipient could not receive when
    /// they were paid out. They stay part of `Tracked(token)`.
    HeldShare(Address, Address),
    /// Token -> sum of every held share.
    HeldTotal(Address),
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct InvoiceCreated {
    #[topic]
    pub invoice_id: u64,
    #[topic]
    pub creator: Address,
    pub invoice_currency: Symbol,
    pub invoice_amount_e7: i128,
    pub pay_symbol: Symbol,
    pub quoted_pay_amount_stroops: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct InvoiceFunded {
    #[topic]
    pub invoice_id: u64,
    #[topic]
    pub payer: Address,
    pub amount: i128,
    pub locked_pay_usd_e7: i128,
}

#[contractevent(topics = ["direct_deposit_reconciled"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct InvoiceDirectDepositReconciled {
    #[topic]
    pub invoice_id: u64,
    #[topic]
    pub payer: Address,
    pub amount: i128,
    pub locked_pay_usd_e7: i128,
    pub tx_ref: BytesN<32>,
}

/// The invoice was paid early, so this part of the payment went back.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EarlyDiscountReturned {
    #[topic]
    pub invoice_id: u64,
    #[topic]
    pub payer: Address,
    pub amount: i128,
}

/// A recipient could not receive its share, so the escrow keeps it for them.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ShareHeld {
    #[topic]
    pub invoice_id: u64,
    #[topic]
    pub recipient: Address,
    pub token: Address,
    pub amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HeldShareClaimed {
    #[topic]
    pub recipient: Address,
    #[topic]
    pub token: Address,
    pub amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DepositBoxFunded {
    #[topic]
    pub invoice_id: u64,
    #[topic]
    pub payer: Address,
    pub deposit_box: Address,
    pub amount: i128,
    pub locked_pay_usd_e7: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DepositBoxRefunded {
    #[topic]
    pub invoice_id: u64,
    #[topic]
    pub payer: Address,
    pub token: Address,
    pub amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MilestoneReleased {
    #[topic]
    pub invoice_id: u64,
    pub milestone_index: u32,
    pub payout_amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MilestoneDelivered {
    #[topic]
    pub invoice_id: u64,
    pub milestone_index: u32,
    pub delivered_at: u64,
    pub review_ends_at: u64,
    pub file_hash: BytesN<32>,
    pub key_hash: Option<BytesN<32>>,
}

/// The key of a locked file, in the transaction that paid for it.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DeliveryOpened {
    #[topic]
    pub invoice_id: u64,
    pub milestone_index: u32,
    pub file_key: BytesN<32>,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MilestoneDisputeOpened {
    #[topic]
    pub invoice_id: u64,
    pub milestone_index: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MilestoneDisputeResolved {
    #[topic]
    pub invoice_id: u64,
    pub milestone_index: u32,
    pub released_to_contractor: bool,
}

/// One side fixed a split it would accept without showing it, or withdrew it.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OfferSealed {
    #[topic]
    pub invoice_id: u64,
    #[topic]
    pub from: Address,
    pub milestone_index: u32,
    pub seal: Option<BytesN<32>>,
}

/// A sealed offer was opened. It settles, or becomes an open offer, when the
/// other one is open too.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OfferOpened {
    #[topic]
    pub invoice_id: u64,
    pub milestone_index: u32,
    pub by_payer: bool,
    pub contractor_bps: u32,
}

/// One side said which split it would accept, or took its offer back.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SplitOffered {
    #[topic]
    pub invoice_id: u64,
    #[topic]
    pub from: Address,
    pub milestone_index: u32,
    pub contractor_bps: Option<u32>,
}

/// A milestone ended with a split instead of a full release or refund.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MilestoneSplit {
    #[topic]
    pub invoice_id: u64,
    pub milestone_index: u32,
    pub to_contractor: i128,
    pub to_payer: i128,
    /// Both sides agreed; otherwise the deadline of the dispute passed.
    pub agreed: bool,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct InvoiceRefunded {
    #[topic]
    pub invoice_id: u64,
    pub payer: Option<Address>,
    pub amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UnallocatedDepositRefunded {
    #[topic]
    pub token: Address,
    #[topic]
    pub recipient: Address,
    pub amount: i128,
    pub tx_ref: BytesN<32>,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct InvoiceRequoted {
    #[topic]
    pub invoice_id: u64,
    pub previous_pay_amount_stroops: i128,
    pub quoted_pay_amount_stroops: i128,
    pub quoted_fx_rate_e7: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PayTokenRegistered {
    #[topic]
    pub symbol: Symbol,
    pub token: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ArbiterUpdated {
    #[topic]
    pub arbiter: Address,
}

#[contract]
pub struct Escrow;

fn bump_instance(env: &Env) {
    paidmark_types::ttl::bump_instance(env);
}

fn load_config(env: &Env) -> Result<EscrowConfig, PaidmarkError> {
    env.storage()
        .instance()
        .get(&DataKey::Config)
        .ok_or(PaidmarkError::NotInitialized)
}

fn load_stats(env: &Env) -> EscrowStats {
    env.storage()
        .instance()
        .get(&DataKey::Stats)
        .unwrap_or(EscrowStats {
            total_invoices: 0,
            funded_invoices: 0,
            completed_invoices: 0,
            refunded_invoices: 0,
            milestones_released: 0,
            direct_reconciliations: 0,
            total_funded_usd_e7: 0,
            next_invoice_id: FIRST_INVOICE_ID,
        })
}

fn save_stats(env: &Env, stats: &EscrowStats) {
    env.storage().instance().set(&DataKey::Stats, stats);
    bump_instance(env);
}

fn load_invoice(env: &Env, id: u64) -> Result<Invoice, PaidmarkError> {
    env.storage()
        .persistent()
        .get(&DataKey::Invoice(id))
        .ok_or(PaidmarkError::InvoiceNotFound)
}

fn save_invoice(env: &Env, invoice: &Invoice) {
    let key = DataKey::Invoice(invoice.id);
    env.storage().persistent().set(&key, invoice);
    paidmark_types::ttl::bump_persistent(env, &key);
}

fn tracked(env: &Env, token: &Address) -> i128 {
    env.storage()
        .persistent()
        .get(&DataKey::Tracked(token.clone()))
        .unwrap_or(0)
}

fn set_tracked(env: &Env, token: &Address, value: i128) {
    let key = DataKey::Tracked(token.clone());
    env.storage().persistent().set(&key, &value);
    paidmark_types::ttl::bump_persistent(env, &key);
}

fn add_tracked(env: &Env, token: &Address, delta: i128) -> Result<(), PaidmarkError> {
    let v = checked_add(tracked(env, token), delta)?;
    set_tracked(env, token, v);
    Ok(())
}

fn sub_tracked(env: &Env, token: &Address, delta: i128) -> Result<(), PaidmarkError> {
    let v = checked_sub(tracked(env, token), delta)?;
    if v < 0 {
        return Err(PaidmarkError::MathOverflow);
    }
    set_tracked(env, token, v);
    Ok(())
}

fn held_share(env: &Env, recipient: &Address, token: &Address) -> i128 {
    env.storage()
        .persistent()
        .get(&DataKey::HeldShare(recipient.clone(), token.clone()))
        .unwrap_or(0)
}

fn held_total(env: &Env, token: &Address) -> i128 {
    env.storage()
        .persistent()
        .get(&DataKey::HeldTotal(token.clone()))
        .unwrap_or(0)
}

/// Adds `delta` to what the escrow keeps for `recipient` and to the token's total.
fn change_held_share(
    env: &Env,
    recipient: &Address,
    token: &Address,
    delta: i128,
) -> Result<(), PaidmarkError> {
    let share_key = DataKey::HeldShare(recipient.clone(), token.clone());
    let share = checked_add(held_share(env, recipient, token), delta)?;
    if share == 0 {
        env.storage().persistent().remove(&share_key);
    } else {
        env.storage().persistent().set(&share_key, &share);
        paidmark_types::ttl::bump_persistent(env, &share_key);
    }
    let total_key = DataKey::HeldTotal(token.clone());
    let total = checked_add(held_total(env, token), delta)?;
    env.storage().persistent().set(&total_key, &total);
    paidmark_types::ttl::bump_persistent(env, &total_key);
    Ok(())
}

/// Escrow balance of `token` that no invoice has locked.
fn unallocated_balance(env: &Env, token: &Address) -> Result<i128, PaidmarkError> {
    let balance = token::Client::new(env, token).balance(&env.current_contract_address());
    checked_sub(balance, tracked(env, token))
}

/// `amount * (10_000 - max_slippage_bps) / 10_000`, floored: the smallest
/// direct deposit accepted for a quote of `amount`.
fn slippage_floor(amount: i128, max_slippage_bps: u32) -> Result<i128, PaidmarkError> {
    let keep = 10_000u32
        .checked_sub(max_slippage_bps)
        .ok_or(PaidmarkError::MathOverflow)?;
    bps_share(amount, keep)
}

/// How much of a plain transfer of `available` to lock into `invoice`.
///
/// A payer who sent exactly the quote they were shown can fall a few stroops
/// short of the live quote after an FX tick. Such a deposit is still locked
/// when it is at least the slippage floor of both the live and the creation
/// quote. A deposit of at least `live` locks up to `max(live, quoted)`; the
/// rest is not locked and stays refundable. `keep_bps` is what an early
/// payment discount leaves of the amount.
fn direct_lock_amount(
    due: &Due,
    max_slippage_bps: u32,
    available: i128,
    keep_bps: u32,
) -> Result<i128, PaidmarkError> {
    let live = due.live.pay_amount_stroops;
    // The tolerance is for a rate that moved. Euros owed and paid in euros have none.
    let floor = if live == due.quoted {
        live
    } else {
        slippage_floor(live, max_slippage_bps)?.max(slippage_floor(due.quoted, max_slippage_bps)?)
    };
    if available <= 0 || available < bps_share(floor, keep_bps)? {
        return Err(PaidmarkError::AmountTooLow);
    }
    Ok(available.min(bps_share(live.max(due.quoted), keep_bps)?))
}

/// What a payment made now has to bring.
struct Due {
    /// Live quote of the amount due, late fee included.
    live: FxQuote,
    /// The creation quote with the same late fee.
    quoted: i128,
    /// What stays in the invoice of a payment made now: all of it, or the
    /// part an early payment discount leaves.
    keep_bps: u32,
}

/// Late fee of `invoice` at this moment, in the invoice currency.
fn late_bps(env: &Env, invoice: &Invoice) -> u32 {
    if invoice.dates.due_ts > 0 && env.ledger().timestamp() > invoice.dates.due_ts {
        invoice.dates.late_bps
    } else {
        0
    }
}

/// `amount` with the late fee, rounded down.
fn with_late_fee(amount: i128, late_bps: u32) -> Result<i128, PaidmarkError> {
    checked_add(amount, bps_share(amount, late_bps)?)
}

fn amount_due(env: &Env, invoice: &Invoice) -> Result<Due, PaidmarkError> {
    let late = late_bps(env, invoice);
    let early = env.ledger().timestamp() <= invoice.dates.early_until;
    Ok(Due {
        live: live_quote(
            env,
            invoice,
            with_late_fee(invoice.invoice_amount_e7, late)?,
        )?,
        quoted: with_late_fee(invoice.quoted_pay_amount_stroops, late)?,
        keep_bps: if early {
            TOTAL_BPS - invoice.dates.early_bps
        } else {
            TOTAL_BPS
        },
    })
}

fn validate_dates(dates: &DateTerms, now: u64, expiry_ts: u64) -> Result<(), PaidmarkError> {
    let inside = |ts: u64| ts > now && ts < expiry_ts;
    let early = if dates.early_until == 0 {
        dates.early_bps == 0
    } else {
        inside(dates.early_until)
            && (1..=MAX_DATE_BPS).contains(&dates.early_bps)
            && (dates.due_ts == 0 || dates.early_until <= dates.due_ts)
    };
    let late = if dates.due_ts == 0 {
        dates.late_bps == 0
    } else {
        inside(dates.due_ts) && dates.late_bps <= MAX_DATE_BPS
    };
    if early && late {
        Ok(())
    } else {
        Err(PaidmarkError::InvalidDateTerms)
    }
}

/// Sends the early payment discount back to the payer from the escrow.
fn return_discount(env: &Env, invoice: &Invoice, payer: &Address) {
    if invoice.discount_amount > 0 {
        token::Client::new(env, &invoice.pay_token).transfer(
            &env.current_contract_address(),
            MuxedAddress::from(payer),
            &invoice.discount_amount,
        );
        publish_discount(env, invoice, payer);
    }
}

fn publish_discount(env: &Env, invoice: &Invoice, payer: &Address) {
    EarlyDiscountReturned {
        invoice_id: invoice.id,
        payer: payer.clone(),
        amount: invoice.discount_amount,
    }
    .publish(env);
}

/// `sha256(invoice id as 8 big-endian bytes || XDR of the payer ScVal)`.
fn deposit_box_salt(env: &Env, invoice_id: u64, payer: &Address) -> BytesN<32> {
    let mut preimage = Bytes::from_array(env, &invoice_id.to_be_bytes());
    preimage.append(&payer.to_xdr(env));
    env.crypto().sha256(&preimage).to_bytes()
}

fn deposit_box_address(env: &Env, invoice_id: u64, payer: &Address) -> Address {
    env.deployer()
        .with_current_contract(deposit_box_salt(env, invoice_id, payer))
        .deployed_address()
}

/// Client of the deposit box, deploying the box first if this is the first
/// time its money moves.
fn open_deposit_box<'a>(
    env: &Env,
    invoice_id: u64,
    payer: &Address,
) -> Result<DepositBoxClient<'a>, PaidmarkError> {
    let address = deposit_box_address(env, invoice_id, payer);
    if !address.exists() {
        env.deployer()
            .with_current_contract(deposit_box_salt(env, invoice_id, payer))
            .deploy_contract(
                ContractExecutable::Wasm(load_config(env)?.deposit_box_wasm),
                (env.current_contract_address(),),
            );
    }
    Ok(DepositBoxClient::new(env, &address))
}

fn delivered_at(env: &Env, invoice_id: u64, index: u32) -> Option<u64> {
    env.storage()
        .persistent()
        .get(&DataKey::MilestoneDeliveredAt(invoice_id, index))
}

fn is_disputed(env: &Env, invoice_id: u64, index: u32) -> bool {
    env.storage()
        .persistent()
        .get(&DataKey::MilestoneDisputed(invoice_id, index))
        .unwrap_or(false)
}

/// Ledger timestamp of the dispute. A dispute without a recorded timestamp
/// falls back to the delivery time, so the timeout always applies.
fn disputed_at(env: &Env, invoice_id: u64, index: u32) -> u64 {
    env.storage()
        .persistent()
        .get(&DataKey::MilestoneDisputedAt(invoice_id, index))
        .or_else(|| delivered_at(env, invoice_id, index))
        .unwrap_or(0)
}

fn clear_review(env: &Env, invoice_id: u64, index: u32) {
    let store = env.storage().persistent();
    store.remove(&DataKey::MilestoneDeliveredAt(invoice_id, index));
    store.remove(&DataKey::MilestoneDisputed(invoice_id, index));
    store.remove(&DataKey::MilestoneDisputedAt(invoice_id, index));
    for by_payer in [true, false] {
        store.remove(&DataKey::SplitOffer(invoice_id, index, by_payer));
        store.remove(&DataKey::SealedOffer(invoice_id, index, by_payer));
        store.remove(&DataKey::OpenedOffer(invoice_id, index, by_payer));
    }
}

fn sealed_offer(env: &Env, invoice_id: u64, index: u32, by_payer: bool) -> Option<BytesN<32>> {
    env.storage()
        .persistent()
        .get(&DataKey::SealedOffer(invoice_id, index, by_payer))
}

/// SHA-256 over invoice id (8 bytes), milestone index (4), side (1 for the
/// payer, 0 for the contractor), split in bps (4) and salt (32), big endian.
fn seal_of(
    env: &Env,
    invoice_id: u64,
    index: u32,
    by_payer: bool,
    contractor_bps: u32,
    salt: &BytesN<32>,
) -> BytesN<32> {
    let mut b = Bytes::from_array(env, &invoice_id.to_be_bytes());
    b.extend_from_array(&index.to_be_bytes());
    b.push_back(u8::from(by_payer));
    b.extend_from_array(&contractor_bps.to_be_bytes());
    b.append(&salt.clone().into());
    env.crypto().sha256(&b).to_bytes()
}

fn dispute_timeout_at(invoice: &Invoice, disputed: u64) -> Result<u64, PaidmarkError> {
    disputed
        .checked_add(invoice.decision_secs)
        .ok_or(PaidmarkError::MathOverflow)
}

/// `true` for the payer, `false` for the lead contractor.
fn side_of(invoice: &Invoice, who: &Address) -> Result<bool, PaidmarkError> {
    if invoice.payer.as_ref() == Some(who) {
        return Ok(true);
    }
    match invoice.splits.get(0) {
        Some(s) if s.recipient == *who => Ok(false),
        _ => Err(PaidmarkError::Unauthorized),
    }
}

fn split_offer(env: &Env, invoice_id: u64, index: u32, by_payer: bool) -> Option<u32> {
    env.storage()
        .persistent()
        .get(&DataKey::SplitOffer(invoice_id, index, by_payer))
}

fn review_ends_at(delivered: u64) -> Result<u64, PaidmarkError> {
    delivered
        .checked_add(REVIEW_WINDOW_SECS)
        .ok_or(PaidmarkError::MathOverflow)
}

/// The invoice is funded and `index` names an unreleased milestone.
fn check_open_milestone(invoice: &Invoice, index: u32) -> Result<(), PaidmarkError> {
    match invoice.status {
        InvoiceStatus::Funded | InvoiceStatus::PartiallyReleased => {}
        _ => return Err(PaidmarkError::InvalidInvoiceState),
    }
    if index >= invoice.milestones.len() {
        return Err(PaidmarkError::InvalidMilestoneIndex);
    }
    if invoice.released.get_unchecked(index) {
        return Err(PaidmarkError::MilestoneAlreadyReleased);
    }
    Ok(())
}

/// A locked file and its price change hands in one transaction: the contractor
/// is paid only when `file_key` is the key it committed to at delivery, and the
/// key is on the ledger from then on.
fn open_delivery(
    env: &Env,
    invoice_id: u64,
    index: u32,
    file_key: Option<BytesN<32>>,
) -> Result<(), PaidmarkError> {
    let store = env.storage().persistent();
    let Some(key_hash) = store.get::<_, BytesN<32>>(&DataKey::FileKeyHash(invoice_id, index))
    else {
        return Ok(());
    };
    let file_key = file_key
        .filter(|k| env.crypto().sha256(&k.clone().into()).to_bytes() == key_hash)
        .ok_or(PaidmarkError::FileKeyNeeded)?;
    let slot = DataKey::FileKey(invoice_id, index);
    store.set(&slot, &file_key);
    paidmark_types::ttl::bump_persistent(env, &slot);
    DeliveryOpened {
        invoice_id,
        milestone_index: index,
        file_key,
    }
    .publish(env);
    Ok(())
}

/// Refunds may never take funds of a milestone the contractor has marked
/// delivered: during review (`MilestonePendingReview`) or while disputed
/// (`MilestoneDisputed`), that has to end first. A dispute past its deadline
/// is settled before this check (`settle_lapsed_dispute`). A contractor that
/// never opens a locked file can hold the money for one more review window,
/// not forever.
fn check_no_pending_review(env: &Env, invoice: &Invoice) -> Result<(), PaidmarkError> {
    for i in 0..invoice.milestones.len() {
        if invoice.released.get_unchecked(i) {
            continue;
        }
        if is_disputed(env, invoice.id, i) {
            return Err(PaidmarkError::MilestoneDisputed);
        }
        if let Some(at) = delivered_at(env, invoice.id, i) {
            let locked = env
                .storage()
                .persistent()
                .has(&DataKey::FileKeyHash(invoice.id, i));
            // The time to claim runs from the later of the review and the expiry.
            let last = review_ends_at(at)?.max(invoice.expiry_ts);
            if !locked || env.ledger().timestamp() < review_ends_at(last)? {
                return Err(PaidmarkError::MilestonePendingReview);
            }
        }
    }
    Ok(())
}

/// Makes `symbol` the token of this invoice, if the invoice accepts it. The
/// token it replaces stays accepted.
fn choose_pay_token(
    env: &Env,
    invoice: &mut Invoice,
    symbol: &Symbol,
) -> Result<(), PaidmarkError> {
    if invoice.pay_symbol == *symbol {
        return Ok(());
    }
    let mut others = Vec::new(env);
    let mut chosen = None;
    for option in invoice.also_accepts.iter() {
        if option.symbol == *symbol {
            chosen = Some(option);
        } else {
            others.push_back(option);
        }
    }
    let chosen = chosen.ok_or(PaidmarkError::PayTokenNotAccepted)?;
    others.push_back(PayOption {
        symbol: invoice.pay_symbol.clone(),
        token: invoice.pay_token.clone(),
        quoted_pay_amount_stroops: invoice.quoted_pay_amount_stroops,
        quoted_fx_rate_e7: invoice.quoted_fx_rate_e7,
    });
    invoice.pay_symbol = chosen.symbol;
    invoice.pay_token = chosen.token;
    invoice.quoted_pay_amount_stroops = chosen.quoted_pay_amount_stroops;
    invoice.quoted_fx_rate_e7 = chosen.quoted_fx_rate_e7;
    invoice.also_accepts = others;
    Ok(())
}

fn registered_token(env: &Env, symbol: &Symbol) -> Option<Address> {
    env.storage()
        .instance()
        .get(&DataKey::PayToken(symbol.clone()))
}

/// Live quote from `paidmark-fx-guard`, with the guard's own error codes
/// propagated (for example `StaleOraclePrice`).
fn live_quote(env: &Env, invoice: &Invoice, amount_e7: i128) -> Result<FxQuote, PaidmarkError> {
    let cfg = load_config(env)?;
    quote(
        env,
        &cfg.fx_guard,
        &invoice.invoice_currency,
        amount_e7,
        &invoice.pay_symbol,
    )
}

fn quote(
    env: &Env,
    fx_guard: &Address,
    invoice_currency: &Symbol,
    amount_e7: i128,
    pay_symbol: &Symbol,
) -> Result<FxQuote, PaidmarkError> {
    match FxGuardClient::new(env, fx_guard).try_quote_settlement(
        invoice_currency,
        &amount_e7,
        pay_symbol,
    ) {
        Ok(Ok(q)) => Ok(q),
        Err(Ok(e)) => Err(e),
        _ => Err(PaidmarkError::OracleUnavailable),
    }
}

/// Shared checks before an invoice may be funded: `Draft`, not expired,
/// payer binding, accepted token, live slippage guard.
fn prepare_funding(
    env: &Env,
    invoice: &mut Invoice,
    payer: &Address,
    pay_symbol: &Symbol,
) -> Result<Due, PaidmarkError> {
    if invoice.status != InvoiceStatus::Draft {
        return Err(PaidmarkError::InvalidInvoiceState);
    }
    if env.ledger().timestamp() > invoice.expiry_ts {
        return Err(PaidmarkError::InvalidInvoiceState);
    }
    if invoice.arbiter.as_ref() == Some(payer) {
        return Err(PaidmarkError::Unauthorized);
    }
    match &invoice.payer {
        Some(bound) if bound != payer => return Err(PaidmarkError::Unauthorized),
        Some(_) => {}
        None => invoice.payer = Some(payer.clone()),
    }
    choose_pay_token(env, invoice, pay_symbol)?;
    let due = amount_due(env, invoice)?;
    if !within_slippage(
        due.quoted,
        due.live.pay_amount_stroops,
        invoice.max_slippage_bps,
    )? {
        return Err(PaidmarkError::SlippageExceeded);
    }
    Ok(due)
}

/// Locks `amount`; `discount` is what the payer gets back of the payment.
fn lock_funding(
    env: &Env,
    invoice: &mut Invoice,
    amount: i128,
    discount: i128,
    live: &FxQuote,
    method: FundingMethod,
) -> Result<(), PaidmarkError> {
    invoice.status = InvoiceStatus::Funded;
    invoice.funded_amount = amount;
    invoice.discount_amount = discount;
    invoice.late_fee_e7 = bps_share(invoice.invoice_amount_e7, late_bps(env, invoice))?;
    invoice.locked_pay_usd_e7 = usd_value_e7(amount, live.pay_usd_e7)?;
    invoice.locked_fx_rate_e7 = live.fx_rate_e7;
    invoice.funded_at = env.ledger().timestamp();
    invoice.funded_ledger = env.ledger().sequence();
    invoice.funding_method = method;
    add_tracked(env, &invoice.pay_token, amount)?;
    save_invoice(env, invoice);
    let mut stats = load_stats(env);
    stats.funded_invoices = stats.funded_invoices.saturating_add(1);
    stats.total_funded_usd_e7 = checked_add(stats.total_funded_usd_e7, invoice.locked_pay_usd_e7)?;
    if method == FundingMethod::DirectReconcile {
        stats.direct_reconciliations = stats.direct_reconciliations.saturating_add(1);
    }
    save_stats(env, &stats);
    Ok(())
}

/// Pays `recipient`, or keeps the share for them when they cannot be paid (no
/// trustline, or frozen by the issuer): one of them must not stop the others.
/// Returns what the escrow keeps.
fn pay_or_hold(
    env: &Env,
    invoice: &Invoice,
    recipient: &Address,
    share: i128,
) -> Result<i128, PaidmarkError> {
    let paid = token::Client::new(env, &invoice.pay_token).try_transfer(
        &env.current_contract_address(),
        MuxedAddress::from(recipient),
        &share,
    );
    if matches!(paid, Ok(Ok(()))) {
        return Ok(0);
    }
    change_held_share(env, recipient, &invoice.pay_token, share)?;
    ShareHeld {
        invoice_id: invoice.id,
        recipient: recipient.clone(),
        token: invoice.pay_token.clone(),
        amount: share,
    }
    .publish(env);
    Ok(share)
}

/// Ends one milestone: `contractor_bps` of it goes to the splits, the rest
/// back to the payer. The last open milestone takes the exact remaining
/// balance and the last recipient takes the rounding remainder, so no stroop
/// is ever stranded. Callers do the authorization.
fn settle_milestone(
    env: &Env,
    invoice: &mut Invoice,
    milestone_index: u32,
    contractor_bps: u32,
) -> Result<MilestoneReceipt, PaidmarkError> {
    check_open_milestone(invoice, milestone_index)?;
    let invoice_id = invoice.id;
    let unreleased = invoice.released.iter().filter(|r| !*r).count();
    let milestone = invoice.milestones.get_unchecked(milestone_index);
    let whole = if unreleased == 1 {
        checked_sub(
            checked_sub(invoice.funded_amount, invoice.released_amount)?,
            invoice.refunded_amount,
        )?
    } else {
        bps_share(invoice.funded_amount, milestone.bps)?
    };
    let payout = if contractor_bps == TOTAL_BPS {
        whole
    } else {
        bps_share(whole, contractor_bps)?
    };
    let to_payer = checked_sub(whole, payout)?;

    let mut payouts = Vec::new(env);
    let mut distributed: i128 = 0;
    let mut held: i128 = 0;
    let n = invoice.splits.len();
    for i in 0..n {
        let split = invoice.splits.get_unchecked(i);
        let share = if i + 1 == n {
            checked_sub(payout, distributed)?
        } else {
            bps_share(payout, split.bps)?
        };
        distributed = checked_add(distributed, share)?;
        if share > 0 {
            held = checked_add(held, pay_or_hold(env, invoice, &split.recipient, share)?)?;
        }
        payouts.push_back(SplitPayout {
            recipient: split.recipient.clone(),
            bps: split.bps,
            amount: share,
        });
    }

    if to_payer > 0 {
        let payer = invoice
            .payer
            .clone()
            .ok_or(PaidmarkError::InvalidInvoiceState)?;
        held = checked_add(held, pay_or_hold(env, invoice, &payer, to_payer)?)?;
    }

    invoice.released.set(milestone_index, true);
    invoice.released_amount = checked_add(invoice.released_amount, payout)?;
    invoice.refunded_amount = checked_add(invoice.refunded_amount, to_payer)?;
    sub_tracked(env, &invoice.pay_token, checked_sub(whole, held)?)?;
    let all_released = invoice.released.iter().all(|r| r);
    invoice.status = if all_released && invoice.released_amount == 0 {
        InvoiceStatus::Refunded
    } else if all_released {
        InvoiceStatus::Completed
    } else {
        InvoiceStatus::PartiallyReleased
    };
    save_invoice(env, invoice);
    clear_review(env, invoice_id, milestone_index);

    let payout_usd_e7 = if invoice.funded_amount > 0 {
        paidmark_types::checked_div(
            paidmark_types::checked_mul(invoice.locked_pay_usd_e7, payout)?,
            invoice.funded_amount,
        )?
    } else {
        0
    };
    let receipt = MilestoneReceipt {
        invoice_id,
        milestone_index,
        label: milestone.label.clone(),
        payout_amount: payout,
        payout_usd_e7,
        locked_fx_rate_e7: invoice.locked_fx_rate_e7,
        payouts,
        released_at: env.ledger().timestamp(),
        released_ledger: env.ledger().sequence(),
    };
    let rkey = DataKey::Receipts(invoice_id);
    let mut receipts: Vec<MilestoneReceipt> = env
        .storage()
        .persistent()
        .get(&rkey)
        .unwrap_or(Vec::new(env));
    receipts.push_back(receipt.clone());
    env.storage().persistent().set(&rkey, &receipts);
    paidmark_types::ttl::bump_persistent(env, &rkey);

    let mut stats = load_stats(env);
    stats.milestones_released = stats.milestones_released.saturating_add(1);
    match invoice.status {
        InvoiceStatus::Completed => {
            stats.completed_invoices = stats.completed_invoices.saturating_add(1)
        }
        InvoiceStatus::Refunded => {
            stats.refunded_invoices = stats.refunded_invoices.saturating_add(1)
        }
        _ => {}
    }
    save_stats(env, &stats);

    MilestoneReleased {
        invoice_id,
        milestone_index,
        payout_amount: payout,
    }
    .publish(env);
    Ok(receipt)
}

/// `settle_milestone` with a split, and the event that says how it came about.
fn settle_split(
    env: &Env,
    invoice: &mut Invoice,
    milestone_index: u32,
    contractor_bps: u32,
    agreed: bool,
) -> Result<MilestoneReceipt, PaidmarkError> {
    let refunded = invoice.refunded_amount;
    let receipt = settle_milestone(env, invoice, milestone_index, contractor_bps)?;
    MilestoneSplit {
        invoice_id: invoice.id,
        milestone_index,
        to_contractor: receipt.payout_amount,
        to_payer: checked_sub(invoice.refunded_amount, refunded)?,
        agreed,
    }
    .publish(env);
    Ok(receipt)
}

/// Settles a dispute whose deadline has passed by the split the invoice
/// names. At most one milestone is under review, so there is at most one.
fn settle_lapsed_dispute(
    env: &Env,
    invoice: &mut Invoice,
) -> Result<Option<MilestoneReceipt>, PaidmarkError> {
    let now = env.ledger().timestamp();
    for i in 0..invoice.milestones.len() {
        if is_disputed(env, invoice.id, i)
            && now >= dispute_timeout_at(invoice, disputed_at(env, invoice.id, i))?
        {
            let bps = invoice.undecided_bps;
            return settle_split(env, invoice, i, bps, false).map(Some);
        }
    }
    Ok(None)
}

/// Settles a lapsed dispute, then returns what is left to the payer. The
/// result is everything the payer got.
fn settle_and_refund(env: &Env, invoice: &mut Invoice) -> Result<i128, PaidmarkError> {
    let before = invoice.refunded_amount;
    let settled = settle_lapsed_dispute(env, invoice)?;
    if settled.is_none() || invoice.released.iter().any(|r| !r) {
        refund_remaining(env, invoice)?;
    }
    checked_sub(invoice.refunded_amount, before)
}

fn refund_remaining(env: &Env, invoice: &mut Invoice) -> Result<i128, PaidmarkError> {
    match invoice.status {
        InvoiceStatus::Draft | InvoiceStatus::Funded | InvoiceStatus::PartiallyReleased => {}
        _ => return Err(PaidmarkError::InvalidInvoiceState),
    }
    check_no_pending_review(env, invoice)?;
    let remaining = checked_sub(
        checked_sub(invoice.funded_amount, invoice.released_amount)?,
        invoice.refunded_amount,
    )?;
    if remaining > 0 {
        let payer = invoice
            .payer
            .clone()
            .ok_or(PaidmarkError::InvalidInvoiceState)?;
        token::Client::new(env, &invoice.pay_token).transfer(
            &env.current_contract_address(),
            MuxedAddress::from(payer),
            &remaining,
        );
        sub_tracked(env, &invoice.pay_token, remaining)?;
    }
    invoice.refunded_amount = checked_add(invoice.refunded_amount, remaining)?;
    invoice.status = InvoiceStatus::Refunded;
    save_invoice(env, invoice);
    let mut stats = load_stats(env);
    stats.refunded_invoices = stats.refunded_invoices.saturating_add(1);
    save_stats(env, &stats);
    InvoiceRefunded {
        invoice_id: invoice.id,
        payer: invoice.payer.clone(),
        amount: remaining,
    }
    .publish(env);
    Ok(remaining)
}

#[contractimpl]
impl Escrow {
    pub fn __constructor(
        env: Env,
        admin: Address,
        fx_guard: Address,
        arbiter: Address,
        deposit_box_wasm: BytesN<32>,
    ) -> Result<(), PaidmarkError> {
        if env.storage().instance().has(&DataKey::Config) {
            return Err(PaidmarkError::AlreadyInitialized);
        }
        env.storage().instance().set(
            &DataKey::Config,
            &EscrowConfig {
                admin,
                fx_guard,
                arbiter,
                deposit_box_wasm,
            },
        );
        save_stats(&env, &load_stats(&env));
        Ok(())
    }

    /// Admin-only: registers the token contract accepted for `symbol`, so an
    /// invoice can never pair the `XLM` price with an unrelated token.
    pub fn set_pay_token(env: Env, symbol: Symbol, token: Address) -> Result<(), PaidmarkError> {
        let cfg = load_config(&env)?;
        cfg.admin.require_auth();
        env.storage()
            .instance()
            .set(&DataKey::PayToken(symbol.clone()), &token);
        bump_instance(&env);
        PayTokenRegistered { symbol, token }.publish(&env);
        Ok(())
    }

    /// Admin-only: replaces the arbiter (reconciler and dispute resolver),
    /// for example when its key is rotated.
    pub fn set_arbiter(env: Env, arbiter: Address) -> Result<(), PaidmarkError> {
        let mut cfg = load_config(&env)?;
        cfg.admin.require_auth();
        cfg.arbiter = arbiter.clone();
        env.storage().instance().set(&DataKey::Config, &cfg);
        bump_instance(&env);
        ArbiterUpdated { arbiter }.publish(&env);
        Ok(())
    }

    pub fn get_pay_token(env: Env, symbol: Symbol) -> Option<Address> {
        env.storage().instance().get(&DataKey::PayToken(symbol))
    }

    pub fn get_config(env: Env) -> Result<EscrowConfig, PaidmarkError> {
        load_config(&env)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn create_invoice(
        env: Env,
        creator: Address,
        payer: Option<Address>,
        reference: String,
        invoice_currency: Symbol,
        invoice_amount_e7: i128,
        pay_token: Address,
        pay_symbol: Symbol,
        also_accepts: Vec<Symbol>,
        max_slippage_bps: u32,
        expiry_ts: u64,
        milestones: Vec<MilestoneSpec>,
        splits: Vec<SplitRule>,
        terms: DisputeTerms,
        dates: DateTerms,
        document: Option<BytesN<32>>,
    ) -> Result<u64, PaidmarkError> {
        creator.require_auth();
        let cfg = load_config(&env)?;
        if invoice_amount_e7 <= 0 {
            return Err(PaidmarkError::AmountTooLow);
        }
        if max_slippage_bps > MAX_SLIPPAGE_BPS {
            return Err(PaidmarkError::SlippageExceeded);
        }
        let now = env.ledger().timestamp();
        if expiry_ts <= now || expiry_ts - now > MAX_INVOICE_LIFETIME_SECS {
            return Err(PaidmarkError::InvalidExpiry);
        }
        let ref_len = reference.len();
        if ref_len == 0 || ref_len > MAX_REFERENCE_LEN {
            return Err(PaidmarkError::InvalidInvoiceState);
        }
        if registered_token(&env, &pay_symbol) != Some(pay_token.clone()) {
            return Err(PaidmarkError::WrongContractAddress);
        }
        validate_milestones(&milestones)?;
        validate_splits(&splits)?;
        if terms.decision_secs < MIN_DECISION_SECS || terms.decision_secs > MAX_DECISION_SECS {
            return Err(PaidmarkError::InvalidExpiry);
        }
        if terms.undecided_bps > TOTAL_BPS {
            return Err(PaidmarkError::InvalidSplitBps);
        }
        validate_dates(&dates, now, expiry_ts)?;
        // Nobody judges a dispute they gain from.
        if let Some(a) = &terms.arbiter {
            if *a == creator
                || payer.as_ref() == Some(a)
                || splits.iter().any(|s| s.recipient == *a)
            {
                return Err(PaidmarkError::Unauthorized);
            }
        }

        let q = quote(
            &env,
            &cfg.fx_guard,
            &invoice_currency,
            invoice_amount_e7,
            &pay_symbol,
        )?;
        if also_accepts.len() > MAX_OTHER_PAY_TOKENS {
            return Err(PaidmarkError::PayTokenNotAccepted);
        }
        let mut options: Vec<PayOption> = Vec::new(&env);
        for symbol in also_accepts.iter() {
            if symbol == pay_symbol || options.iter().any(|o| o.symbol == symbol) {
                return Err(PaidmarkError::PayTokenNotAccepted);
            }
            let token =
                registered_token(&env, &symbol).ok_or(PaidmarkError::WrongContractAddress)?;
            let other = quote(
                &env,
                &cfg.fx_guard,
                &invoice_currency,
                invoice_amount_e7,
                &symbol,
            )?;
            options.push_back(PayOption {
                symbol,
                token,
                quoted_pay_amount_stroops: other.pay_amount_stroops,
                quoted_fx_rate_e7: other.fx_rate_e7,
            });
        }

        let mut stats = load_stats(&env);
        let id = stats.next_invoice_id;
        stats.next_invoice_id = id.checked_add(1).ok_or(PaidmarkError::MathOverflow)?;
        stats.total_invoices = stats.total_invoices.saturating_add(1);

        let mut released = Vec::new(&env);
        for _ in 0..milestones.len() {
            released.push_back(false);
        }
        let invoice = Invoice {
            id,
            creator: creator.clone(),
            payer,
            reference,
            document,
            invoice_currency: invoice_currency.clone(),
            invoice_amount_e7,
            pay_token,
            pay_symbol: pay_symbol.clone(),
            also_accepts: options,
            max_slippage_bps,
            expiry_ts,
            created_at: now,
            created_ledger: env.ledger().sequence(),
            milestones,
            released,
            splits,
            arbiter: terms.arbiter,
            decision_secs: terms.decision_secs,
            undecided_bps: terms.undecided_bps,
            dates,
            status: InvoiceStatus::Draft,
            quoted_pay_amount_stroops: q.pay_amount_stroops,
            quoted_fx_rate_e7: q.fx_rate_e7,
            funded_amount: 0,
            released_amount: 0,
            refunded_amount: 0,
            discount_amount: 0,
            late_fee_e7: 0,
            locked_pay_usd_e7: 0,
            locked_fx_rate_e7: 0,
            funded_at: 0,
            funded_ledger: 0,
            funding_method: FundingMethod::None,
        };
        save_invoice(&env, &invoice);
        save_stats(&env, &stats);

        InvoiceCreated {
            invoice_id: id,
            creator,
            invoice_currency,
            invoice_amount_e7,
            pay_symbol,
            quoted_pay_amount_stroops: q.pay_amount_stroops,
        }
        .publish(&env);
        Ok(id)
    }

    /// Funds an invoice by paying its CAP-84 muxed address `W...`. The
    /// invoice id comes from the address itself, so no memo is needed.
    /// `pay_symbol` is any token the invoice accepts.
    ///
    /// An early payment discount goes back to `payer` in the same call.
    pub fn deposit_for_invoice(
        env: Env,
        payer: Address,
        to_muxed: MuxedAddress,
        amount: i128,
        pay_symbol: Symbol,
    ) -> Result<Invoice, PaidmarkError> {
        payer.require_auth();
        if to_muxed.address() != env.current_contract_address() {
            return Err(PaidmarkError::WrongContractAddress);
        }
        let invoice_id = to_muxed.id().ok_or(PaidmarkError::MissingInvoiceId)?;
        let mut invoice = load_invoice(&env, invoice_id)?;
        let due = prepare_funding(&env, &mut invoice, &payer, &pay_symbol)?;
        let full = due.live.pay_amount_stroops;
        if amount < bps_share(full, due.keep_bps)? {
            return Err(PaidmarkError::AmountTooLow);
        }
        let lock = amount.min(bps_share(amount.max(full), due.keep_bps)?);
        token::Client::new(&env, &invoice.pay_token).transfer(&payer, &to_muxed, &amount);
        lock_funding(
            &env,
            &mut invoice,
            lock,
            checked_sub(amount, lock)?,
            &due.live,
            FundingMethod::MuxedDeposit,
        )?;
        return_discount(&env, &invoice, &payer);
        InvoiceFunded {
            invoice_id,
            payer,
            amount: lock,
            locked_pay_usd_e7: invoice.locked_pay_usd_e7,
        }
        .publish(&env);
        Ok(invoice)
    }

    /// Locks a plain token transfer that was sent straight to the invoice's
    /// `W...` address (for example from an exchange or an external wallet)
    /// into the invoice.
    ///
    /// Arbiter-only. A contract cannot read the muxed id or the sender of a
    /// past SAC transfer; it only sees the pooled escrow balance. Any
    /// permissionless path therefore lets someone point another invoice
    /// (for example one bound to themselves) at a victim's deposit and then
    /// cancel it to receive the "refund". The arbiter checks the CAP-67
    /// `transfer` event off chain (`from == payer`, `to == escrow`,
    /// `to_muxed_id == invoice_id`, `amount >= live quote`) and passes that
    /// transaction's 32-byte hash as `tx_ref`. Each `tx_ref` can be
    /// reconciled once (`TxAlreadyReconciled`).
    ///
    /// The locked amount follows `direct_lock_amount`; any excess stays
    /// unallocated for `refund_unallocated_deposit`. `fund_from_box` does the
    /// same job without a trusted party.
    pub fn reconcile_direct_muxed_deposit(
        env: Env,
        invoice_id: u64,
        payer: Address,
        pay_symbol: Symbol,
        tx_ref: BytesN<32>,
    ) -> Result<Invoice, PaidmarkError> {
        let cfg = load_config(&env)?;
        cfg.arbiter.require_auth();
        let tx_key = DataKey::ReconciledTx(tx_ref.clone());
        if env.storage().persistent().has(&tx_key) {
            return Err(PaidmarkError::TxAlreadyReconciled);
        }
        let mut invoice = load_invoice(&env, invoice_id)?;
        let due = prepare_funding(&env, &mut invoice, &payer, &pay_symbol)?;
        // The balance is shared by every plain transfer, so the discount comes
        // only out of a payment that covers the whole amount.
        let unallocated = unallocated_balance(&env, &invoice.pay_token)?;
        let paid = direct_lock_amount(&due, invoice.max_slippage_bps, unallocated, TOTAL_BPS)?;
        let lock = bps_share(paid, due.keep_bps)?;
        lock_funding(
            &env,
            &mut invoice,
            lock,
            checked_sub(paid, lock)?,
            &due.live,
            FundingMethod::DirectReconcile,
        )?;
        return_discount(&env, &invoice, &payer);
        env.storage().persistent().set(&tx_key, &invoice_id);
        paidmark_types::ttl::bump_persistent(&env, &tx_key);
        InvoiceDirectDepositReconciled {
            invoice_id,
            payer,
            amount: lock,
            locked_pay_usd_e7: invoice.locked_pay_usd_e7,
            tx_ref,
        }
        .publish(&env);
        Ok(invoice)
    }

    /// The deposit address of `invoice_id` for `payer`. A plain transfer of
    /// any accepted token to it, from any wallet, pays this invoice on
    /// behalf of `payer`: the address is derived from both, so no memo, no
    /// muxed id and no trusted reconciler is needed. The address can receive
    /// tokens before anything is deployed there.
    ///
    /// Fails for an unknown invoice and for a payer the invoice is not bound
    /// to, so nobody is shown an address that could not fund it.
    pub fn deposit_box(
        env: Env,
        invoice_id: u64,
        payer: Address,
    ) -> Result<Address, PaidmarkError> {
        let invoice = load_invoice(&env, invoice_id)?;
        match &invoice.payer {
            Some(bound) if *bound != payer => Err(PaidmarkError::Unauthorized),
            _ => Ok(deposit_box_address(&env, invoice_id, &payer)),
        }
    }

    /// Permissionless: locks what `payer`'s deposit box for this invoice
    /// holds into the invoice, with the same state, expiry, payer binding,
    /// oracle and slippage checks as every other payment.
    ///
    /// Nobody can redirect the money by calling this: the box is derived
    /// from the invoice and the payer, so its balance can only fund that
    /// invoice, and every refund of the invoice goes to that payer. The
    /// amount follows `direct_lock_amount`. What is left, an early payment
    /// discount or an overpayment, goes back to `payer` in the same call; if
    /// they cannot receive it, it stays in the box for `refund_box`.
    pub fn fund_from_box(
        env: Env,
        invoice_id: u64,
        payer: Address,
        pay_symbol: Symbol,
    ) -> Result<Invoice, PaidmarkError> {
        let mut invoice = load_invoice(&env, invoice_id)?;
        let due = prepare_funding(&env, &mut invoice, &payer, &pay_symbol)?;
        let deposit_box = deposit_box_address(&env, invoice_id, &payer);
        let held = token::Client::new(&env, &invoice.pay_token).balance(&deposit_box);
        let lock = direct_lock_amount(&due, invoice.max_slippage_bps, held, due.keep_bps)?;
        let rest = checked_sub(held, lock)?;
        let full = due.live.pay_amount_stroops.max(due.quoted);
        let discount = checked_sub(held.min(full), lock)?;
        let opened = open_deposit_box(&env, invoice_id, &payer)?;
        opened.pay(
            &invoice.pay_token,
            MuxedAddress::from(env.current_contract_address()),
            &lock,
        );
        lock_funding(
            &env,
            &mut invoice,
            lock,
            discount,
            &due.live,
            FundingMethod::DepositBox,
        )?;
        if rest > 0 {
            let returned = opened.try_pay(&invoice.pay_token, MuxedAddress::from(&payer), &rest);
            if matches!(returned, Ok(Ok(()))) {
                if discount > 0 {
                    publish_discount(&env, &invoice, &payer);
                }
                if rest > discount {
                    DepositBoxRefunded {
                        invoice_id,
                        payer: payer.clone(),
                        token: invoice.pay_token.clone(),
                        amount: rest - discount,
                    }
                    .publish(&env);
                }
            }
        }
        DepositBoxFunded {
            invoice_id,
            payer,
            deposit_box,
            amount: lock,
            locked_pay_usd_e7: invoice.locked_pay_usd_e7,
        }
        .publish(&env);
        Ok(invoice)
    }

    /// Returns everything `payer`'s deposit box holds of `token` to `payer`.
    ///
    /// Permissionless when the money cannot fund the invoice any more: the
    /// invoice is no longer a payable `Draft`, or does not accept `token`. While the invoice is still payable only `payer` can
    /// take the money back, so nobody can stop a payment that is under way.
    pub fn refund_box(
        env: Env,
        invoice_id: u64,
        payer: Address,
        token: Address,
    ) -> Result<i128, PaidmarkError> {
        let invoice = load_invoice(&env, invoice_id)?;
        let payable = invoice.status == InvoiceStatus::Draft
            && env.ledger().timestamp() <= invoice.expiry_ts
            && (token == invoice.pay_token
                || invoice.also_accepts.iter().any(|o| o.token == token));
        if payable {
            payer.require_auth();
        }
        let deposit_box = deposit_box_address(&env, invoice_id, &payer);
        let amount = token::Client::new(&env, &token).balance(&deposit_box);
        if amount <= 0 {
            return Err(PaidmarkError::AmountTooLow);
        }
        open_deposit_box(&env, invoice_id, &payer)?.pay(
            &token,
            MuxedAddress::from(&payer),
            &amount,
        );
        DepositBoxRefunded {
            invoice_id,
            payer,
            token,
            amount,
        }
        .publish(&env);
        Ok(amount)
    }

    /// Arbiter-only: returns a deposit that is not part of any invoice to the
    /// sender the arbiter verified off chain (for example a direct `W...`
    /// transfer that could not be reconciled after a large FX move or after
    /// expiry, or the excess of an overpayment).
    ///
    /// `amount` must be positive and at most the unallocated balance
    /// `balance(token) - tracked_balance(token)`, so funded invoices are
    /// never touched (`InsufficientUnallocated`). `tx_ref` is the 32-byte
    /// hash of the transfer being refunded; it is single use and shares the
    /// `ReconciledTx` registry with `reconcile_direct_muxed_deposit`, so a
    /// refunded transfer can never fund an invoice and the other way round
    /// (`TxAlreadyReconciled`).
    pub fn refund_unallocated_deposit(
        env: Env,
        token: Address,
        recipient: Address,
        amount: i128,
        tx_ref: BytesN<32>,
    ) -> Result<i128, PaidmarkError> {
        let cfg = load_config(&env)?;
        cfg.arbiter.require_auth();
        if amount <= 0 {
            return Err(PaidmarkError::AmountTooLow);
        }
        let tx_key = DataKey::ReconciledTx(tx_ref.clone());
        if env.storage().persistent().has(&tx_key) {
            return Err(PaidmarkError::TxAlreadyReconciled);
        }
        if amount > unallocated_balance(&env, &token)? {
            return Err(PaidmarkError::InsufficientUnallocated);
        }
        env.storage().persistent().set(&tx_key, &REFUNDED_TX_MARKER);
        paidmark_types::ttl::bump_persistent(&env, &tx_key);
        token::Client::new(&env, &token).transfer(
            &env.current_contract_address(),
            MuxedAddress::from(&recipient),
            &amount,
        );
        UnallocatedDepositRefunded {
            token,
            recipient,
            amount,
            tx_ref,
        }
        .publish(&env);
        Ok(amount)
    }

    /// Creator-only, for a `Draft` invoice that has not expired: replaces
    /// the creation quote of every accepted token with the live quote, so a
    /// long-lived invoice stays payable after a token moved beyond
    /// `max_slippage_bps`. Returns the quote of the first token.
    pub fn requote_invoice(env: Env, invoice_id: u64) -> Result<FxQuote, PaidmarkError> {
        let mut invoice = load_invoice(&env, invoice_id)?;
        invoice.creator.require_auth();
        if invoice.status != InvoiceStatus::Draft {
            return Err(PaidmarkError::InvalidInvoiceState);
        }
        if env.ledger().timestamp() > invoice.expiry_ts {
            return Err(PaidmarkError::InvalidInvoiceState);
        }
        let live = live_quote(&env, &invoice, invoice.invoice_amount_e7)?;
        let previous = invoice.quoted_pay_amount_stroops;
        invoice.quoted_pay_amount_stroops = live.pay_amount_stroops;
        invoice.quoted_fx_rate_e7 = live.fx_rate_e7;
        let fx_guard = load_config(&env)?.fx_guard;
        for i in 0..invoice.also_accepts.len() {
            let mut option = invoice.also_accepts.get_unchecked(i);
            let q = quote(
                &env,
                &fx_guard,
                &invoice.invoice_currency,
                invoice.invoice_amount_e7,
                &option.symbol,
            )?;
            option.quoted_pay_amount_stroops = q.pay_amount_stroops;
            option.quoted_fx_rate_e7 = q.fx_rate_e7;
            invoice.also_accepts.set(i, option);
        }
        save_invoice(&env, &invoice);
        InvoiceRequoted {
            invoice_id,
            previous_pay_amount_stroops: previous,
            quoted_pay_amount_stroops: live.pay_amount_stroops,
            quoted_fx_rate_e7: live.fx_rate_e7,
        }
        .publish(&env);
        Ok(live)
    }

    /// Escrow balance of `token` that belongs to no invoice
    /// (`balance - tracked_balance`).
    pub fn unallocated_balance(env: Env, token: Address) -> Result<i128, PaidmarkError> {
        unallocated_balance(&env, &token)
    }

    /// The invoice a direct-transfer `tx_ref` was reconciled into, if any.
    /// `Some(REFUNDED_TX_MARKER)` (0) marks a transfer refunded by
    /// `refund_unallocated_deposit`.
    pub fn get_reconciled_tx(env: Env, tx_ref: BytesN<32>) -> Option<u64> {
        env.storage()
            .persistent()
            .get(&DataKey::ReconciledTx(tx_ref))
    }

    /// Payer-approved release of one milestone, split atomically across all
    /// recipients with 0 stroops of dust.
    pub fn release_milestone(
        env: Env,
        invoice_id: u64,
        milestone_index: u32,
        file_key: Option<BytesN<32>>,
    ) -> Result<MilestoneReceipt, PaidmarkError> {
        let mut invoice = load_invoice(&env, invoice_id)?;
        let payer = invoice
            .payer
            .clone()
            .ok_or(PaidmarkError::InvalidInvoiceState)?;
        payer.require_auth_for_args((invoice_id, milestone_index).into_val(&env));
        check_open_milestone(&invoice, milestone_index)?;
        open_delivery(&env, invoice_id, milestone_index, file_key)?;
        settle_milestone(&env, &mut invoice, milestone_index, TOTAL_BPS)
    }

    /// Lead contractor (first split recipient): marks a milestone delivered
    /// and starts its `REVIEW_WINDOW_SECS` review window. From now on
    /// `refund_expired` and `cancel_invoice` cannot take this milestone's
    /// funds. Only before expiry, so a contractor cannot block a refund that
    /// is already due.
    ///
    /// `file_hash` is the SHA-256 of the delivered work, so the contractor is
    /// bound to one exact file before the payer decides. Only one milestone
    /// can be under review at a time: a contractor cannot start the clock on
    /// every milestone of a fresh invoice at once.
    ///
    /// With `key_hash`, the SHA-256 of the key the file is locked with, the
    /// contractor can only be paid in full by a transaction that carries that
    /// key (`FileKeyNeeded` otherwise).
    pub fn mark_milestone_delivered(
        env: Env,
        invoice_id: u64,
        milestone_index: u32,
        file_hash: BytesN<32>,
        key_hash: Option<BytesN<32>>,
    ) -> Result<u64, PaidmarkError> {
        let invoice = load_invoice(&env, invoice_id)?;
        let lead = invoice
            .splits
            .get(0)
            .ok_or(PaidmarkError::InvalidInvoiceState)?;
        lead.recipient.require_auth();
        check_open_milestone(&invoice, milestone_index)?;
        let now = env.ledger().timestamp();
        if now > invoice.expiry_ts {
            return Err(PaidmarkError::InvalidInvoiceState);
        }
        if is_disputed(&env, invoice_id, milestone_index) {
            return Err(PaidmarkError::MilestoneDisputed);
        }
        if (0..invoice.milestones.len()).any(|i| delivered_at(&env, invoice_id, i).is_some()) {
            return Err(PaidmarkError::MilestonePendingReview);
        }
        if file_hash == BytesN::from_array(&env, &[0; 32]) {
            return Err(PaidmarkError::MissingDeliveryHash);
        }
        let key = DataKey::MilestoneDeliveredAt(invoice_id, milestone_index);
        env.storage().persistent().set(&key, &now);
        paidmark_types::ttl::bump_persistent(&env, &key);
        let file_key = DataKey::MilestoneFile(invoice_id, milestone_index);
        env.storage().persistent().set(&file_key, &file_hash);
        paidmark_types::ttl::bump_persistent(&env, &file_key);
        if let Some(hash) = &key_hash {
            let slot = DataKey::FileKeyHash(invoice_id, milestone_index);
            env.storage().persistent().set(&slot, hash);
            paidmark_types::ttl::bump_persistent(&env, &slot);
        }
        let ends = review_ends_at(now)?;
        MilestoneDelivered {
            invoice_id,
            milestone_index,
            delivered_at: now,
            review_ends_at: ends,
            file_hash,
            key_hash,
        }
        .publish(&env);
        Ok(ends)
    }

    /// Payer-only, inside the review window of a delivered milestone: stops
    /// the automatic claim and every refund until the dispute has ended, at
    /// the latest `decision_secs` from now.
    pub fn dispute_milestone(
        env: Env,
        invoice_id: u64,
        milestone_index: u32,
    ) -> Result<(), PaidmarkError> {
        let invoice = load_invoice(&env, invoice_id)?;
        let payer = invoice
            .payer
            .clone()
            .ok_or(PaidmarkError::InvalidInvoiceState)?;
        payer.require_auth();
        check_open_milestone(&invoice, milestone_index)?;
        let delivered = delivered_at(&env, invoice_id, milestone_index)
            .ok_or(PaidmarkError::MilestoneNotDelivered)?;
        if is_disputed(&env, invoice_id, milestone_index) {
            return Err(PaidmarkError::MilestoneDisputed);
        }
        if env.ledger().timestamp() >= review_ends_at(delivered)? {
            return Err(PaidmarkError::ReviewWindowClosed);
        }
        let key = DataKey::MilestoneDisputed(invoice_id, milestone_index);
        env.storage().persistent().set(&key, &true);
        paidmark_types::ttl::bump_persistent(&env, &key);
        let at_key = DataKey::MilestoneDisputedAt(invoice_id, milestone_index);
        env.storage()
            .persistent()
            .set(&at_key, &env.ledger().timestamp());
        paidmark_types::ttl::bump_persistent(&env, &at_key);
        MilestoneDisputeOpened {
            invoice_id,
            milestone_index,
        }
        .publish(&env);
        Ok(())
    }

    /// Permissionless once a delivered milestone's review window has passed
    /// without a dispute: releases it with the same 0-dust split as
    /// `release_milestone`.
    pub fn claim_milestone_after_review(
        env: Env,
        invoice_id: u64,
        milestone_index: u32,
        file_key: Option<BytesN<32>>,
    ) -> Result<MilestoneReceipt, PaidmarkError> {
        let mut invoice = load_invoice(&env, invoice_id)?;
        check_open_milestone(&invoice, milestone_index)?;
        let delivered = delivered_at(&env, invoice_id, milestone_index)
            .ok_or(PaidmarkError::MilestoneNotDelivered)?;
        if is_disputed(&env, invoice_id, milestone_index) {
            return Err(PaidmarkError::MilestoneDisputed);
        }
        if env.ledger().timestamp() < review_ends_at(delivered)? {
            return Err(PaidmarkError::MilestonePendingReview);
        }
        open_delivery(&env, invoice_id, milestone_index, file_key)?;
        settle_milestone(&env, &mut invoice, milestone_index, TOTAL_BPS)
    }

    /// The payer or the lead contractor says which split of a milestone it
    /// would accept: `contractor_bps` for the contractor, the rest back to
    /// the payer. When the other side has offered the same number, the
    /// milestone is settled at once and the receipt is returned. `None` takes
    /// an offer back. Works at any time while the milestone is open, with or
    /// without a dispute or an arbiter.
    pub fn offer_split(
        env: Env,
        invoice_id: u64,
        milestone_index: u32,
        from: Address,
        contractor_bps: Option<u32>,
    ) -> Result<Option<MilestoneReceipt>, PaidmarkError> {
        from.require_auth();
        let mut invoice = load_invoice(&env, invoice_id)?;
        let by_payer = side_of(&invoice, &from)?;
        check_open_milestone(&invoice, milestone_index)?;
        if contractor_bps.is_some_and(|b| b > TOTAL_BPS) {
            return Err(PaidmarkError::InvalidSplitBps);
        }
        SplitOffered {
            invoice_id,
            from,
            milestone_index,
            contractor_bps,
        }
        .publish(&env);
        if let Some(bps) = contractor_bps {
            if split_offer(&env, invoice_id, milestone_index, !by_payer) == Some(bps) {
                return settle_split(&env, &mut invoice, milestone_index, bps, true).map(Some);
            }
        }
        let key = DataKey::SplitOffer(invoice_id, milestone_index, by_payer);
        match contractor_bps {
            Some(bps) => {
                env.storage().persistent().set(&key, &bps);
                paidmark_types::ttl::bump_persistent(&env, &key);
            }
            None => env.storage().persistent().remove(&key),
        }
        bump_instance(&env);
        Ok(None)
    }

    /// The payer or the lead contractor fixes the furthest it would go,
    /// without showing it: the payer the most the contractor may get, the
    /// contractor the least it would take. `seal` is the hash described at
    /// `seal_of`. `None` withdraws it. A new or withdrawn seal ends the round:
    /// an opened number is void then and never meets one chosen after it.
    pub fn seal_offer(
        env: Env,
        invoice_id: u64,
        milestone_index: u32,
        from: Address,
        seal: Option<BytesN<32>>,
    ) -> Result<(), PaidmarkError> {
        from.require_auth();
        let invoice = load_invoice(&env, invoice_id)?;
        let by_payer = side_of(&invoice, &from)?;
        check_open_milestone(&invoice, milestone_index)?;
        let store = env.storage().persistent();
        for side in [true, false] {
            // An opened number is public, so its seal would open again for anyone.
            let opened = DataKey::OpenedOffer(invoice_id, milestone_index, side);
            if store.has(&opened) {
                store.remove(&opened);
                store.remove(&DataKey::SealedOffer(invoice_id, milestone_index, side));
            }
        }
        let key = DataKey::SealedOffer(invoice_id, milestone_index, by_payer);
        match &seal {
            Some(hash) => {
                store.set(&key, hash);
                paidmark_types::ttl::bump_persistent(&env, &key);
            }
            None => store.remove(&key),
        }
        OfferSealed {
            invoice_id,
            from,
            milestone_index,
            seal,
        }
        .publish(&env);
        bump_instance(&env);
        Ok(())
    }

    /// Opens a sealed offer once both sides have sealed one. Anyone who knows
    /// the number and the salt may send it, the seal carries the signature.
    /// With both open, a payer who would give at least what the contractor
    /// would take settles the milestone halfway between the two, and the
    /// receipt is returned. Otherwise both numbers become ordinary offers that
    /// the other side can accept with `offer_split`. A number that is open
    /// alone is no offer yet: the other side has to open its own first.
    pub fn open_offer(
        env: Env,
        invoice_id: u64,
        milestone_index: u32,
        by_payer: bool,
        contractor_bps: u32,
        salt: BytesN<32>,
    ) -> Result<Option<MilestoneReceipt>, PaidmarkError> {
        let mut invoice = load_invoice(&env, invoice_id)?;
        check_open_milestone(&invoice, milestone_index)?;
        let store = env.storage().persistent();
        let opened = |side: bool| DataKey::OpenedOffer(invoice_id, milestone_index, side);
        let sealed = |side: bool| sealed_offer(&env, invoice_id, milestone_index, side);
        let seal = seal_of(
            &env,
            invoice_id,
            milestone_index,
            by_payer,
            contractor_bps,
            &salt,
        );
        if sealed(by_payer) != Some(seal)
            || sealed(!by_payer).is_none()
            || store.has(&opened(by_payer))
            || contractor_bps > TOTAL_BPS
        {
            return Err(PaidmarkError::SealedOfferMismatch);
        }
        OfferOpened {
            invoice_id,
            milestone_index,
            by_payer,
            contractor_bps,
        }
        .publish(&env);
        bump_instance(&env);
        let theirs: Option<u32> = store.get(&opened(!by_payer));
        let Some(theirs) = theirs else {
            store.set(&opened(by_payer), &contractor_bps);
            paidmark_types::ttl::bump_persistent(&env, &opened(by_payer));
            return Ok(None);
        };
        let (gives, takes) = if by_payer {
            (contractor_bps, theirs)
        } else {
            (theirs, contractor_bps)
        };
        if gives >= takes {
            let half = takes + (gives - takes) / 2;
            return settle_split(&env, &mut invoice, milestone_index, half, true).map(Some);
        }
        for (side, bps) in [(true, gives), (false, takes)] {
            store.remove(&opened(side));
            store.remove(&DataKey::SealedOffer(invoice_id, milestone_index, side));
            let key = DataKey::SplitOffer(invoice_id, milestone_index, side);
            store.set(&key, &bps);
            paidmark_types::ttl::bump_persistent(&env, &key);
        }
        Ok(None)
    }

    /// Permissionless once a dispute is older than the invoice's
    /// `decision_secs`: splits the milestone by its `undecided_bps`. Neither
    /// an absent arbiter nor a silent side can keep the money locked.
    pub fn settle_lapsed_dispute(
        env: Env,
        invoice_id: u64,
    ) -> Result<MilestoneReceipt, PaidmarkError> {
        let mut invoice = load_invoice(&env, invoice_id)?;
        settle_lapsed_dispute(&env, &mut invoice)?.ok_or(PaidmarkError::InvalidInvoiceState)
    }

    /// Only the arbiter the invoice names, for a disputed milestone. `release_to_contractor`
    /// releases it to the splits. Otherwise the payer wins: everything the
    /// invoice still holds goes back to the payer in the same call and the
    /// invoice ends as `Refunded`. Milestones paid before stay paid.
    pub fn resolve_dispute(
        env: Env,
        invoice_id: u64,
        milestone_index: u32,
        release_to_contractor: bool,
    ) -> Result<Option<MilestoneReceipt>, PaidmarkError> {
        let mut invoice = load_invoice(&env, invoice_id)?;
        invoice
            .arbiter
            .as_ref()
            .ok_or(PaidmarkError::NoArbiter)?
            .require_auth();
        check_open_milestone(&invoice, milestone_index)?;
        if !is_disputed(&env, invoice_id, milestone_index) {
            return Err(PaidmarkError::InvalidInvoiceState);
        }
        let receipt = if release_to_contractor {
            Some(settle_milestone(
                &env,
                &mut invoice,
                milestone_index,
                TOTAL_BPS,
            )?)
        } else {
            clear_review(&env, invoice_id, milestone_index);
            refund_remaining(&env, &mut invoice)?;
            None
        };
        MilestoneDisputeResolved {
            invoice_id,
            milestone_index,
            released_to_contractor: release_to_contractor,
        }
        .publish(&env);
        Ok(receipt)
    }

    /// Review state of every milestone of an invoice.
    pub fn get_milestone_review(
        env: Env,
        invoice_id: u64,
    ) -> Result<Vec<MilestoneReview>, PaidmarkError> {
        let invoice = load_invoice(&env, invoice_id)?;
        let mut out = Vec::new(&env);
        for i in 0..invoice.milestones.len() {
            let delivered = delivered_at(&env, invoice_id, i).unwrap_or(0);
            let disputed = is_disputed(&env, invoice_id, i);
            let (disputed_ts, timeout_ts) = if disputed {
                let at = disputed_at(&env, invoice_id, i);
                (at, dispute_timeout_at(&invoice, at)?)
            } else {
                (0, 0)
            };
            out.push_back(MilestoneReview {
                milestone_index: i,
                released: invoice.released.get_unchecked(i),
                delivered_at: delivered,
                review_ends_at: if delivered == 0 {
                    0
                } else {
                    review_ends_at(delivered)?
                },
                disputed,
                disputed_at: disputed_ts,
                dispute_timeout_at: timeout_ts,
                file_hash: env
                    .storage()
                    .persistent()
                    .get(&DataKey::MilestoneFile(invoice_id, i)),
                key_hash: env
                    .storage()
                    .persistent()
                    .get(&DataKey::FileKeyHash(invoice_id, i)),
                file_key: env
                    .storage()
                    .persistent()
                    .get(&DataKey::FileKey(invoice_id, i)),
                payer_offer: split_offer(&env, invoice_id, i, true),
                contractor_offer: split_offer(&env, invoice_id, i, false),
                payer_sealed: sealed_offer(&env, invoice_id, i, true),
                contractor_sealed: sealed_offer(&env, invoice_id, i, false),
            });
        }
        Ok(out)
    }

    /// Permissionless after expiry: returns all unreleased escrow to the
    /// payer and marks the invoice `Refunded`. Fails with
    /// `MilestonePendingReview` or `MilestoneDisputed` while a delivered
    /// milestone is unreleased. A dispute past its deadline is settled first,
    /// by the split the invoice names, and the payer gets the rest.
    pub fn refund_expired(env: Env, invoice_id: u64) -> Result<i128, PaidmarkError> {
        let mut invoice = load_invoice(&env, invoice_id)?;
        if env.ledger().timestamp() <= invoice.expiry_ts {
            return Err(PaidmarkError::InvoiceNotExpired);
        }
        settle_and_refund(&env, &mut invoice)
    }

    /// Creator-authorized voluntary cancellation at any time before
    /// completion. Unreleased escrow goes back to the payer. Blocked the same
    /// way as `refund_expired` while a delivered milestone is unreleased.
    pub fn cancel_invoice(env: Env, invoice_id: u64) -> Result<i128, PaidmarkError> {
        let mut invoice = load_invoice(&env, invoice_id)?;
        invoice.creator.require_auth();
        settle_and_refund(&env, &mut invoice)
    }

    pub fn get_invoice(env: Env, invoice_id: u64) -> Result<Invoice, PaidmarkError> {
        load_invoice(&env, invoice_id)
    }

    /// What `invoice_id` costs now in a token it accepts: the live quote,
    /// with the late fee once the due date has passed.
    pub fn quote_invoice(
        env: Env,
        invoice_id: u64,
        pay_symbol: Symbol,
    ) -> Result<FxQuote, PaidmarkError> {
        let mut invoice = load_invoice(&env, invoice_id)?;
        choose_pay_token(&env, &mut invoice, &pay_symbol)?;
        Ok(amount_due(&env, &invoice)?.live)
    }

    /// Invoice ids `FIRST_INVOICE_ID + start ..`, at most `limit` (capped at 50).
    pub fn list_invoice_ids(env: Env, start: u32, limit: u32) -> Vec<u64> {
        let next = load_stats(&env).next_invoice_id;
        let mut out = Vec::new(&env);
        let mut id = FIRST_INVOICE_ID.saturating_add(start as u64);
        let cap = limit.min(MAX_PAGE);
        while id < next && out.len() < cap {
            out.push_back(id);
            id += 1;
        }
        out
    }

    pub fn get_receipts(env: Env, invoice_id: u64) -> Vec<MilestoneReceipt> {
        env.storage()
            .persistent()
            .get(&DataKey::Receipts(invoice_id))
            .unwrap_or(Vec::new(&env))
    }

    pub fn get_stats(env: Env) -> EscrowStats {
        load_stats(&env)
    }

    /// Pays `recipient` the shares it could not receive before. Anyone may
    /// call it: the money can only go to the recipient itself.
    pub fn claim_held_share(
        env: Env,
        recipient: Address,
        token: Address,
    ) -> Result<i128, PaidmarkError> {
        let amount = held_share(&env, &recipient, &token);
        if amount <= 0 {
            return Err(PaidmarkError::NothingHeld);
        }
        change_held_share(&env, &recipient, &token, -amount)?;
        sub_tracked(&env, &token, amount)?;
        token::Client::new(&env, &token).transfer(
            &env.current_contract_address(),
            MuxedAddress::from(&recipient),
            &amount,
        );
        bump_instance(&env);
        HeldShareClaimed {
            recipient,
            token,
            amount,
        }
        .publish(&env);
        Ok(amount)
    }

    /// The recipients and the payer of this invoice the escrow still owes a held share.
    /// The amount covers all their invoices in the same token.
    pub fn get_held_shares(env: Env, invoice_id: u64) -> Result<Vec<HeldShare>, PaidmarkError> {
        let invoice = load_invoice(&env, invoice_id)?;
        let mut out: Vec<HeldShare> = Vec::new(&env);
        let recipients = invoice.splits.iter().map(|s| s.recipient);
        for recipient in recipients.chain(invoice.payer.clone()) {
            let amount = held_share(&env, &recipient, &invoice.pay_token);
            if amount > 0 && !out.iter().any(|h| h.recipient == recipient) {
                out.push_back(HeldShare { recipient, amount });
            }
        }
        Ok(out)
    }

    /// Sum of every held share in `token`.
    pub fn total_held_shares(env: Env, token: Address) -> i128 {
        held_total(&env, &token)
    }

    /// What the escrow keeps for `recipient` because it could not be paid.
    pub fn get_held_share(env: Env, recipient: Address, token: Address) -> i128 {
        held_share(&env, &recipient, &token)
    }

    /// Escrowed amount of `token` allocated to invoices, plus held shares.
    pub fn tracked_balance(env: Env, token: Address) -> i128 {
        tracked(&env, &token)
    }
}

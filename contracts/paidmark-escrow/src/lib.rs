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
//! A delivered file can be locked. Then every decision that pays for it, the
//! payer's approval, an agreed split, the arbiter or the deadline, sets the
//! money aside first (`Award`). The contractor puts the key on the ledger
//! (`open_delivery`), the payer's device opens every piece of the file and
//! confirms, and the money moves (`settle_delivery`). If one piece does not
//! come out as promised, `prove_bad_piece` shows it to this contract, which
//! opens the piece itself and returns the money. A key that never comes
//! returns the money as well (`reclaim_unopened`). Nobody has to trust the
//! server that carried the file.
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
    contract, contractimpl, token, xdr::ToXdr, Address, Bytes, BytesN, ContractExecutable, Env,
    MuxedAddress, String, Symbol, Vec,
};

mod delivery;
mod disputes;
mod events;
mod funding;
mod settle;
mod store;
mod types;

pub use events::*;
pub use types::{
    Award, DateTerms, DepositBoxInterface, DisputeTerms, EscrowConfig, EscrowStats, FileLock,
    FundingMethod, HeldShare, Invoice, InvoiceStatus, MilestoneReceipt, MilestoneReview, PayOption,
    SplitPayout,
};

use funding::*;
use store::*;
use types::*;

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
/// can release the milestone with `claim_milestone_after_review`, or with
/// `open_delivery` when the file is locked.
pub const REVIEW_WINDOW_SECS: u64 = 7 * 86_400;
/// How long the contractor has to put the key of a paid file on the ledger
/// (3 days). After that the payer gets the money back.
pub const KEY_WINDOW_SECS: u64 = 3 * 86_400;
/// How long an opened file can be checked before anyone may finish the
/// payment (1 hour). The payer's device ends it sooner.
pub const CHECK_WINDOW_SECS: u64 = 3_600;
/// Size of one piece of a locked file; only the last one may be shorter.
pub const PIECE_BYTES: u32 = 4_096;
/// Longest Merkle path of a piece: 16,384 pieces, 64 MB.
pub const MAX_PIECE_DEPTH: u32 = 14;
/// Everything about an invoice stays on the ledger this long after its expiry.
pub const KEEP_AFTER_EXPIRY_SECS: u64 = 60 * 86_400;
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

#[contract]
pub struct Escrow;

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

    pub fn get_invoice(env: Env, invoice_id: u64) -> Result<Invoice, PaidmarkError> {
        load_invoice(&env, invoice_id)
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

    pub fn get_stats(env: Env) -> EscrowStats {
        load_stats(&env)
    }
}

//! Where money leaves the escrow: payouts, refunds and held shares.

use crate::delivery::*;
use crate::disputes::*;
use crate::events::*;
use crate::funding::live_quote;
use crate::store::*;
use crate::types::*;
use crate::*;

/// The invoice is funded and `index` names an unreleased milestone.
pub(crate) fn check_open_milestone(invoice: &Invoice, index: u32) -> Result<(), PaidmarkError> {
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

pub(crate) fn clear_review(env: &Env, invoice_id: u64, index: u32) {
    let store = env.storage().persistent();
    store.remove(&DataKey::MilestoneDeliveredAt(invoice_id, index));
    store.remove(&DataKey::Award(invoice_id, index));
    clear_dispute(env, invoice_id, index);
}

/// Drops a dispute and every offer. The delivery stays.
pub(crate) fn clear_dispute(env: &Env, invoice_id: u64, index: u32) {
    let store = env.storage().persistent();
    store.remove(&DataKey::MilestoneDisputed(invoice_id, index));
    store.remove(&DataKey::MilestoneDisputedAt(invoice_id, index));
    for by_payer in [true, false] {
        store.remove(&DataKey::SplitOffer(invoice_id, index, by_payer));
        store.remove(&DataKey::SealedOffer(invoice_id, index, by_payer));
    }
}

/// Refunds may never take funds of a milestone the contractor has marked
/// delivered: during review (`MilestonePendingReview`) or while disputed
/// (`MilestoneDisputed`), that has to end first. A dispute past its deadline
/// is settled before this check (`settle_lapsed_dispute`). A decision that
/// waits for a key keeps its money too (`AwardPending`), for `KEY_WINDOW_SECS`
/// at most. A contractor that never opens a locked file nobody decided about
/// can hold the money for one more review window, not forever.
pub(crate) fn check_no_pending_review(env: &Env, invoice: &Invoice) -> Result<(), PaidmarkError> {
    for i in 0..invoice.milestones.len() {
        if invoice.released.get_unchecked(i) {
            continue;
        }
        if award_of(env, invoice.id, i).is_some() {
            return Err(PaidmarkError::AwardPending);
        }
        if is_disputed(env, invoice.id, i) {
            return Err(PaidmarkError::MilestoneDisputed);
        }
        if let Some(at) = delivered_at(env, invoice.id, i) {
            let locked = lock_of(env, invoice.id, i).is_some();
            // The time to claim runs from the later of the review and the expiry.
            let last = review_ends_at(at)?.max(invoice.expiry_ts);
            if !locked || env.ledger().timestamp() < review_ends_at(last)? {
                return Err(PaidmarkError::MilestonePendingReview);
            }
        }
    }
    Ok(())
}

/// Pays `recipient`, or keeps the share for them when they cannot be paid (no
/// trustline, or frozen by the issuer): one of them must not stop the others.
/// Returns what the escrow keeps.
pub(crate) fn pay_or_hold(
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

/// An invoice paid while no price was to be had has no dollar value yet. It
/// gets one from the first live price after that.
pub(crate) fn value_funding(env: &Env, invoice: &mut Invoice) -> Result<(), PaidmarkError> {
    if invoice.locked_pay_usd_e7 > 0 || invoice.funded_amount <= 0 {
        return Ok(());
    }
    let Ok(live) = live_quote(env, invoice, invoice.invoice_amount_e7) else {
        return Ok(());
    };
    invoice.locked_pay_usd_e7 = usd_value_e7(invoice.funded_amount, live.pay_usd_e7)?;
    let mut stats = load_stats(env);
    stats.total_funded_usd_e7 = checked_add(stats.total_funded_usd_e7, invoice.locked_pay_usd_e7)?;
    save_stats(env, &stats);
    Ok(())
}

/// The dollar value of `payout`, at the rate the invoice was paid.
fn payout_usd_e7(invoice: &Invoice, payout: i128) -> Result<i128, PaidmarkError> {
    if invoice.funded_amount <= 0 {
        return Ok(0);
    }
    paidmark_types::checked_div(
        paidmark_types::checked_mul(invoice.locked_pay_usd_e7, payout)?,
        invoice.funded_amount,
    )
}

/// Ends one milestone: `contractor_bps` of it goes to the splits, the rest
/// back to the payer. The last open milestone takes the exact remaining
/// balance and the last recipient takes the rounding remainder, so no stroop
/// is ever stranded. Callers do the authorization.
pub(crate) fn settle_milestone(
    env: &Env,
    invoice: &mut Invoice,
    milestone_index: u32,
    contractor_bps: u32,
) -> Result<MilestoneReceipt, PaidmarkError> {
    check_open_milestone(invoice, milestone_index)?;
    let invoice_id = invoice.id;
    let unreleased = invoice.released.iter().filter(|r| !*r).count();
    let milestone = invoice.milestones.get_unchecked(milestone_index);
    value_funding(env, invoice)?;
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

    let receipt = MilestoneReceipt {
        invoice_id,
        milestone_index,
        label: milestone.label.clone(),
        payout_amount: payout,
        payout_usd_e7: payout_usd_e7(invoice, payout)?,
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
    keep(env, invoice, &rkey, &receipts);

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

/// Settles a lapsed dispute, then returns what is left to the payer. The
/// result is everything the payer got.
pub(crate) fn settle_and_refund(env: &Env, invoice: &mut Invoice) -> Result<i128, PaidmarkError> {
    let before = invoice.refunded_amount;
    // The rest of the invoice waits until the awarded part is settled.
    let refund = match settle_lapsed_dispute(env, invoice)? {
        Some(Outcome::Awarded) => false,
        Some(Outcome::Paid(_)) => invoice.released.iter().any(|r| !r),
        None => true,
    };
    if refund {
        refund_remaining(env, invoice)?;
    }
    checked_sub(invoice.refunded_amount, before)
}

pub(crate) fn refund_remaining(env: &Env, invoice: &mut Invoice) -> Result<i128, PaidmarkError> {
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
        let held = pay_or_hold(env, invoice, &payer, remaining)?;
        sub_tracked(env, &invoice.pay_token, checked_sub(remaining, held)?)?;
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
    /// Permissionless after expiry: returns all unreleased escrow to the
    /// payer and marks the invoice `Refunded`. Fails with
    /// `MilestonePendingReview`, `MilestoneDisputed` or `AwardPending` while a
    /// delivered milestone is unreleased. A dispute past its deadline is
    /// settled first, by the split the invoice names, and the payer gets the
    /// rest; when that split pays for a locked file, the call returns 0 and
    /// the rest follows once the file is settled.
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

    /// Permissionless: gives receipts that were written while no price was to
    /// be had their dollar value. Returns how many got one.
    pub fn value_receipts(env: Env, invoice_id: u64) -> Result<u32, PaidmarkError> {
        let mut invoice = load_invoice(&env, invoice_id)?;
        value_funding(&env, &mut invoice)?;
        if invoice.locked_pay_usd_e7 == 0 {
            return Err(PaidmarkError::OracleUnavailable);
        }
        save_invoice(&env, &invoice);
        let mut receipts = Self::get_receipts(env.clone(), invoice_id);
        let mut valued = 0;
        for i in 0..receipts.len() {
            let mut r = receipts.get_unchecked(i);
            if r.payout_usd_e7 == 0 && r.payout_amount > 0 {
                r.payout_usd_e7 = payout_usd_e7(&invoice, r.payout_amount)?;
                receipts.set(i, r);
                valued += 1;
            }
        }
        keep(&env, &invoice, &DataKey::Receipts(invoice_id), &receipts);
        Ok(valued)
    }

    pub fn get_receipts(env: Env, invoice_id: u64) -> Vec<MilestoneReceipt> {
        env.storage()
            .persistent()
            .get(&DataKey::Receipts(invoice_id))
            .unwrap_or(Vec::new(&env))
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

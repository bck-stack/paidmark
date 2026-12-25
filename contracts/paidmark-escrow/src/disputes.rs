//! Disputes and the offers that end them.

use crate::delivery::*;
use crate::events::*;
use crate::settle::*;
use crate::store::*;
use crate::types::*;
use crate::*;

pub(crate) fn is_disputed(env: &Env, invoice_id: u64, index: u32) -> bool {
    env.storage()
        .persistent()
        .get(&DataKey::MilestoneDisputed(invoice_id, index))
        .unwrap_or(false)
}

/// Ledger timestamp of the dispute. A dispute without a recorded timestamp
/// falls back to the delivery time, so the timeout always applies.
pub(crate) fn disputed_at(env: &Env, invoice_id: u64, index: u32) -> u64 {
    env.storage()
        .persistent()
        .get(&DataKey::MilestoneDisputedAt(invoice_id, index))
        .or_else(|| delivered_at(env, invoice_id, index))
        .unwrap_or(0)
}

pub(crate) fn dispute_timeout_at(invoice: &Invoice, disputed: u64) -> Result<u64, PaidmarkError> {
    disputed
        .checked_add(invoice.decision_secs)
        .ok_or(PaidmarkError::MathOverflow)
}

/// `true` for the payer, `false` for the lead contractor.
pub(crate) fn side_of(invoice: &Invoice, who: &Address) -> Result<bool, PaidmarkError> {
    if invoice.payer.as_ref() == Some(who) {
        return Ok(true);
    }
    match invoice.splits.get(0) {
        Some(s) if s.recipient == *who => Ok(false),
        _ => Err(PaidmarkError::Unauthorized),
    }
}

pub(crate) fn split_offer(env: &Env, invoice_id: u64, index: u32, by_payer: bool) -> Option<u32> {
    env.storage()
        .persistent()
        .get(&DataKey::SplitOffer(invoice_id, index, by_payer))
}

pub(crate) fn sealed_offer(
    env: &Env,
    invoice_id: u64,
    index: u32,
    by_payer: bool,
) -> Option<BytesN<32>> {
    env.storage()
        .persistent()
        .get(&DataKey::SealedOffer(invoice_id, index, by_payer))
}

/// SHA-256 over invoice id (8 bytes), milestone index (4), side (1 for the
/// payer, 0 for the contractor), split in bps (4) and salt (32), big endian.
pub(crate) fn seal_of(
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

/// `settle_milestone` with a split, and the event that says how it came about.
pub(crate) fn settle_split(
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
pub(crate) fn settle_lapsed_dispute(
    env: &Env,
    invoice: &mut Invoice,
) -> Result<Option<Outcome>, PaidmarkError> {
    let now = env.ledger().timestamp();
    for i in 0..invoice.milestones.len() {
        if is_disputed(env, invoice.id, i)
            && now >= dispute_timeout_at(invoice, disputed_at(env, invoice.id, i))?
        {
            let bps = invoice.undecided_bps;
            return decide(env, invoice, i, bps, Some(false), None).map(Some);
        }
    }
    Ok(None)
}

#[contractimpl]
impl Escrow {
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
        check_undecided(&env, &invoice, milestone_index)?;
        let delivered = delivered_at(&env, invoice_id, milestone_index)
            .ok_or(PaidmarkError::MilestoneNotDelivered)?;
        if is_disputed(&env, invoice_id, milestone_index) {
            return Err(PaidmarkError::MilestoneDisputed);
        }
        if env.ledger().timestamp() >= review_ends_at(delivered)? {
            return Err(PaidmarkError::ReviewWindowClosed);
        }
        let key = DataKey::MilestoneDisputed(invoice_id, milestone_index);
        keep(&env, &invoice, &key, &true);
        let at_key = DataKey::MilestoneDisputedAt(invoice_id, milestone_index);
        keep(&env, &invoice, &at_key, &env.ledger().timestamp());
        MilestoneDisputeOpened {
            invoice_id,
            milestone_index,
        }
        .publish(&env);
        Ok(())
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
        check_undecided(&env, &invoice, milestone_index)?;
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
                return decide(&env, &mut invoice, milestone_index, bps, Some(true), None)
                    .map(Outcome::receipt);
            }
        }
        let key = DataKey::SplitOffer(invoice_id, milestone_index, by_payer);
        match contractor_bps {
            Some(bps) => {
                keep(&env, &invoice, &key, &bps);
            }
            None => env.storage().persistent().remove(&key),
        }
        bump_instance(&env);
        Ok(None)
    }

    /// The payer or the lead contractor fixes the furthest it would go,
    /// without showing it: the payer the most the contractor may get, the
    /// contractor the least it would take. `seal` is the hash described at
    /// `seal_of`. `None` withdraws it. Two sealed offers open only together
    /// (`open_offers`), so nobody sees the other number while it can still
    /// change its own.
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
        check_undecided(&env, &invoice, milestone_index)?;
        let store = env.storage().persistent();
        let key = DataKey::SealedOffer(invoice_id, milestone_index, by_payer);
        match &seal {
            Some(hash) => keep(&env, &invoice, &key, hash),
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

    /// Opens both sealed offers in one transaction. Anyone who knows the two
    /// numbers and their salts may send it, the seals carry the signatures.
    /// A payer who would give at least what the contractor would take ends
    /// the milestone halfway between the two. Otherwise both numbers become
    /// ordinary offers that the other side can accept with `offer_split`.
    pub fn open_offers(
        env: Env,
        invoice_id: u64,
        milestone_index: u32,
        payer_bps: u32,
        payer_salt: BytesN<32>,
        contractor_bps: u32,
        contractor_salt: BytesN<32>,
    ) -> Result<Option<MilestoneReceipt>, PaidmarkError> {
        let mut invoice = load_invoice(&env, invoice_id)?;
        check_undecided(&env, &invoice, milestone_index)?;
        let offers = [
            (true, payer_bps, payer_salt),
            (false, contractor_bps, contractor_salt),
        ];
        for (side, bps, salt) in &offers {
            let seal = seal_of(&env, invoice_id, milestone_index, *side, *bps, salt);
            if *bps > TOTAL_BPS
                || sealed_offer(&env, invoice_id, milestone_index, *side) != Some(seal)
            {
                return Err(PaidmarkError::SealedOfferMismatch);
            }
        }
        OffersOpened {
            invoice_id,
            milestone_index,
            payer_bps,
            contractor_bps,
        }
        .publish(&env);
        bump_instance(&env);
        if payer_bps >= contractor_bps {
            let half = contractor_bps + (payer_bps - contractor_bps) / 2;
            return decide(&env, &mut invoice, milestone_index, half, Some(true), None)
                .map(Outcome::receipt);
        }
        for (side, bps, _) in &offers {
            env.storage().persistent().remove(&DataKey::SealedOffer(
                invoice_id,
                milestone_index,
                *side,
            ));
            let key = DataKey::SplitOffer(invoice_id, milestone_index, *side);
            keep(&env, &invoice, &key, bps);
        }
        Ok(None)
    }

    /// Permissionless once a dispute is older than the invoice's
    /// `decision_secs`: splits the milestone by its `undecided_bps`. Neither
    /// an absent arbiter nor a silent side can keep the money locked. `None`:
    /// the split pays for a locked file and waits for its key.
    pub fn settle_lapsed_dispute(
        env: Env,
        invoice_id: u64,
    ) -> Result<Option<MilestoneReceipt>, PaidmarkError> {
        let mut invoice = load_invoice(&env, invoice_id)?;
        settle_lapsed_dispute(&env, &mut invoice)?
            .map(Outcome::receipt)
            .ok_or(PaidmarkError::InvalidInvoiceState)
    }

    /// Only the arbiter the invoice names, for a disputed milestone. `release_to_contractor`
    /// releases it to the splits, once the key of a locked file is there. Otherwise the payer wins: everything the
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
        check_undecided(&env, &invoice, milestone_index)?;
        if !is_disputed(&env, invoice_id, milestone_index) {
            return Err(PaidmarkError::InvalidInvoiceState);
        }
        let receipt = if release_to_contractor {
            decide(&env, &mut invoice, milestone_index, TOTAL_BPS, None, None)?.receipt()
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
}

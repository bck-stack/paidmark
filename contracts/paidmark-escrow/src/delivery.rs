//! Delivered files, their keys and the approval that pays for them.

use crate::disputes::*;
use crate::events::*;
use crate::settle::*;
use crate::store::*;
use crate::types::*;
use crate::*;

pub(crate) fn delivered_at(env: &Env, invoice_id: u64, index: u32) -> Option<u64> {
    env.storage()
        .persistent()
        .get(&DataKey::MilestoneDeliveredAt(invoice_id, index))
}

pub(crate) fn review_ends_at(delivered: u64) -> Result<u64, PaidmarkError> {
    delivered
        .checked_add(REVIEW_WINDOW_SECS)
        .ok_or(PaidmarkError::MathOverflow)
}

/// The payer had its time to look at the delivery and did not dispute it.
fn check_review_over(env: &Env, invoice_id: u64, index: u32) -> Result<(), PaidmarkError> {
    let delivered =
        delivered_at(env, invoice_id, index).ok_or(PaidmarkError::MilestoneNotDelivered)?;
    if is_disputed(env, invoice_id, index) {
        return Err(PaidmarkError::MilestoneDisputed);
    }
    if env.ledger().timestamp() < review_ends_at(delivered)? {
        return Err(PaidmarkError::MilestonePendingReview);
    }
    Ok(())
}

/// The award of a file whose key is on the ledger.
fn opened_award(env: &Env, invoice: &Invoice, index: u32) -> Result<Award, PaidmarkError> {
    check_open_milestone(invoice, index)?;
    let award = award_of(env, invoice.id, index).ok_or(PaidmarkError::NothingAwarded)?;
    if award.opened_at == 0 {
        return Err(PaidmarkError::FileKeyNeeded);
    }
    Ok(award)
}

pub(crate) fn lock_of(env: &Env, invoice_id: u64, index: u32) -> Option<FileLock> {
    env.storage()
        .persistent()
        .get(&DataKey::FileLock(invoice_id, index))
}

pub(crate) fn award_of(env: &Env, invoice_id: u64, index: u32) -> Option<Award> {
    env.storage()
        .persistent()
        .get(&DataKey::Award(invoice_id, index))
}

/// The milestone is open and nothing was decided about it yet.
pub(crate) fn check_undecided(
    env: &Env,
    invoice: &Invoice,
    index: u32,
) -> Result<(), PaidmarkError> {
    check_open_milestone(invoice, index)?;
    if award_of(env, invoice.id, index).is_some() {
        return Err(PaidmarkError::AwardPending);
    }
    Ok(())
}

/// When the time for the next step of an award is over: the key, or the check
/// of the opened file.
fn award_ends_at(award: &Award) -> Result<u64, PaidmarkError> {
    if award.opened_at > 0 {
        award.opened_at.checked_add(CHECK_WINDOW_SECS)
    } else {
        award.awarded_at.checked_add(KEY_WINDOW_SECS)
    }
    .ok_or(PaidmarkError::MathOverflow)
}

/// What became of a decided milestone.
pub(crate) enum Outcome {
    Paid(MilestoneReceipt),
    /// The money is set aside until the locked file is open and checked.
    Awarded,
}

impl Outcome {
    pub(crate) fn receipt(self) -> Option<MilestoneReceipt> {
        match self {
            Outcome::Paid(r) => Some(r),
            Outcome::Awarded => None,
        }
    }
}

/// Carries out a decision about one milestone. A decision that pays for a
/// locked file waits for its key; every other one pays at once. The key never
/// travels in the transaction that decides, because the arguments of a
/// transaction are public even when it fails.
pub(crate) fn decide(
    env: &Env,
    invoice: &mut Invoice,
    index: u32,
    contractor_bps: u32,
    agreed: Option<bool>,
    confirm: Option<BytesN<32>>,
) -> Result<Outcome, PaidmarkError> {
    check_undecided(env, invoice, index)?;
    if contractor_bps == 0 || lock_of(env, invoice.id, index).is_none() {
        return pay_decision(env, invoice, index, contractor_bps, agreed).map(Outcome::Paid);
    }
    let award = Award {
        contractor_bps,
        agreed,
        awarded_at: env.ledger().timestamp(),
        confirm,
        opened_at: 0,
    };
    clear_dispute(env, invoice.id, index);
    keep(env, invoice, &DataKey::Award(invoice.id, index), &award);
    bump_instance(env);
    MilestoneAwarded {
        invoice_id: invoice.id,
        milestone_index: index,
        contractor_bps,
        key_due_at: award_ends_at(&award)?,
    }
    .publish(env);
    Ok(Outcome::Awarded)
}

fn pay_decision(
    env: &Env,
    invoice: &mut Invoice,
    index: u32,
    contractor_bps: u32,
    agreed: Option<bool>,
) -> Result<MilestoneReceipt, PaidmarkError> {
    match agreed {
        Some(agreed) => settle_split(env, invoice, index, contractor_bps, agreed),
        None => settle_milestone(env, invoice, index, contractor_bps),
    }
}

/// `sha256(0x00 || piece || sha256(sealed piece) || sha256(open piece))`
fn piece_leaf(
    env: &Env,
    piece: u32,
    sealed_hash: &BytesN<32>,
    plain_hash: &BytesN<32>,
) -> BytesN<32> {
    let mut b = Bytes::from_array(env, &[0]);
    b.extend_from_array(&piece.to_be_bytes());
    b.extend_from_array(&sealed_hash.to_array());
    b.extend_from_array(&plain_hash.to_array());
    env.crypto().sha256(&b).to_bytes()
}

/// The root a leaf at position `piece` gives with the hashes beside it, from
/// the bottom up; a node is `sha256(0x01 || left || right)`. `None` when the
/// path is too long or too short for the position.
fn root_from(
    env: &Env,
    piece: u32,
    leaf: BytesN<32>,
    path: &Vec<BytesN<32>>,
) -> Option<BytesN<32>> {
    if path.len() > MAX_PIECE_DEPTH || piece >> path.len() != 0 {
        return None;
    }
    let mut at = piece;
    let mut hash = leaf.to_array();
    for beside in path.iter() {
        let beside = beside.to_array();
        let (left, right) = if at & 1 == 0 {
            (hash, beside)
        } else {
            (beside, hash)
        };
        let mut b = Bytes::from_array(env, &[1]);
        b.extend_from_array(&left);
        b.extend_from_array(&right);
        hash = env.crypto().sha256(&b).to_array();
        at >>= 1;
    }
    Some(BytesN::from_array(env, &hash))
}

fn numbered_hash(env: &Env, key: &[u8; 32], n: u32) -> [u8; 32] {
    let mut b = Bytes::from_array(env, key);
    b.extend_from_array(&n.to_be_bytes());
    env.crypto().sha256(&b).to_array()
}

/// Opens one sealed piece. Its key is `sha256(file key || piece)`, and block
/// `n` of its 32-byte blocks is hidden with `sha256(piece key || n)`: only the
/// host's SHA-256, so the contract can do it itself.
fn open_piece(env: &Env, file_key: &BytesN<32>, piece: u32, sealed: &Bytes) -> Bytes {
    let key = numbered_hash(env, &file_key.to_array(), piece);
    let mut open = [0u8; PIECE_BYTES as usize];
    let open = &mut open[..sealed.len() as usize];
    sealed.copy_into_slice(open);
    for (n, block) in open.chunks_mut(32).enumerate() {
        let mask = numbered_hash(env, &key, n as u32);
        for (byte, m) in block.iter_mut().zip(mask) {
            *byte ^= m;
        }
    }
    Bytes::from_slice(env, open)
}

#[contractimpl]
impl Escrow {
    /// Payer-approved release of one milestone. Without a locked file it is
    /// paid at once, split across all recipients with 0 stroops of dust, and
    /// the receipt is returned. With one the money is set aside for the
    /// contractor: no dispute, refund or offer can take it any more, and it
    /// moves when the file is open and checked (`settle_delivery`).
    ///
    /// `confirm` is the SHA-256 of a secret that stays on the payer's device.
    /// The device gives it out when every piece of the opened file is right,
    /// so one signature is enough for the whole exchange.
    pub fn release_milestone(
        env: Env,
        invoice_id: u64,
        milestone_index: u32,
        confirm: Option<BytesN<32>>,
    ) -> Result<Option<MilestoneReceipt>, PaidmarkError> {
        let mut invoice = load_invoice(&env, invoice_id)?;
        invoice
            .payer
            .as_ref()
            .ok_or(PaidmarkError::InvalidInvoiceState)?
            .require_auth();
        decide(
            &env,
            &mut invoice,
            milestone_index,
            TOTAL_BPS,
            None,
            confirm,
        )
        .map(Outcome::receipt)
    }

    /// Puts the key of a locked file on the ledger, once the money for it is
    /// set aside or the review window passed without a dispute. Whoever has
    /// the key may send it. Returns the time until which the opened file can
    /// be checked.
    pub fn open_delivery(
        env: Env,
        invoice_id: u64,
        milestone_index: u32,
        file_key: BytesN<32>,
    ) -> Result<u64, PaidmarkError> {
        let mut invoice = load_invoice(&env, invoice_id)?;
        check_open_milestone(&invoice, milestone_index)?;
        let lock =
            lock_of(&env, invoice_id, milestone_index).ok_or(PaidmarkError::NothingAwarded)?;
        if env.crypto().sha256(&file_key.clone().into()).to_bytes() != lock.key_hash {
            return Err(PaidmarkError::FileKeyNeeded);
        }
        if award_of(&env, invoice_id, milestone_index).is_none() {
            check_review_over(&env, invoice_id, milestone_index)?;
            decide(&env, &mut invoice, milestone_index, TOTAL_BPS, None, None)?;
        }
        let mut award =
            award_of(&env, invoice_id, milestone_index).ok_or(PaidmarkError::NothingAwarded)?;
        if award.opened_at > 0 {
            return Err(PaidmarkError::AwardPending);
        }
        award.opened_at = env.ledger().timestamp();
        keep(
            &env,
            &invoice,
            &DataKey::Award(invoice_id, milestone_index),
            &award,
        );
        keep(
            &env,
            &invoice,
            &DataKey::FileKey(invoice_id, milestone_index),
            &file_key,
        );
        let check_ends_at = award_ends_at(&award)?;
        DeliveryOpened {
            invoice_id,
            milestone_index,
            file_key,
            check_ends_at,
        }
        .publish(&env);
        Ok(check_ends_at)
    }

    /// Pays for an opened file. With the secret behind `confirm` or the
    /// payer's signature at once; after `CHECK_WINDOW_SECS` anyone can do it,
    /// so a payer who goes away does not keep the contractor waiting.
    pub fn settle_delivery(
        env: Env,
        invoice_id: u64,
        milestone_index: u32,
        secret: Option<BytesN<32>>,
    ) -> Result<MilestoneReceipt, PaidmarkError> {
        let mut invoice = load_invoice(&env, invoice_id)?;
        let award = opened_award(&env, &invoice, milestone_index)?;
        if env.ledger().timestamp() < award_ends_at(&award)? {
            match secret {
                Some(s) => {
                    let hash = env.crypto().sha256(&s.into()).to_bytes();
                    if award.confirm != Some(hash) {
                        return Err(PaidmarkError::AwardPending);
                    }
                }
                None => invoice
                    .payer
                    .as_ref()
                    .ok_or(PaidmarkError::InvalidInvoiceState)?
                    .require_auth(),
            }
        }
        pay_decision(
            &env,
            &mut invoice,
            milestone_index,
            award.contractor_bps,
            award.agreed,
        )
    }

    /// Shows that the key does not open one piece of a paid file as the
    /// contractor promised. This contract opens `sealed` itself. If something
    /// else comes out than `plain_hash`, everything the invoice still holds
    /// goes back to the payer in the same call. Anyone may send it.
    pub fn prove_bad_piece(
        env: Env,
        invoice_id: u64,
        milestone_index: u32,
        piece: u32,
        sealed: Bytes,
        plain_hash: BytesN<32>,
        path: Vec<BytesN<32>>,
    ) -> Result<i128, PaidmarkError> {
        let mut invoice = load_invoice(&env, invoice_id)?;
        opened_award(&env, &invoice, milestone_index)?;
        let store = env.storage().persistent();
        let file_key: BytesN<32> = store
            .get(&DataKey::FileKey(invoice_id, milestone_index))
            .ok_or(PaidmarkError::NothingAwarded)?;
        let lock =
            lock_of(&env, invoice_id, milestone_index).ok_or(PaidmarkError::NothingAwarded)?;
        if sealed.is_empty() || sealed.len() > PIECE_BYTES {
            return Err(PaidmarkError::UnknownPiece);
        }
        let sealed_hash = env.crypto().sha256(&sealed).to_bytes();
        let leaf = piece_leaf(&env, piece, &sealed_hash, &plain_hash);
        if root_from(&env, piece, leaf, &path) != Some(lock.pieces_root) {
            return Err(PaidmarkError::UnknownPiece);
        }
        let open = open_piece(&env, &file_key, piece, &sealed);
        if env.crypto().sha256(&open).to_bytes() == plain_hash {
            return Err(PaidmarkError::PieceIsSound);
        }
        clear_review(&env, invoice_id, milestone_index);
        BadPieceProven {
            invoice_id,
            milestone_index,
            piece,
        }
        .publish(&env);
        refund_remaining(&env, &mut invoice)
    }

    /// Permissionless once the key of a paid file is overdue: the milestone
    /// goes back to the payer.
    pub fn reclaim_unopened(
        env: Env,
        invoice_id: u64,
        milestone_index: u32,
    ) -> Result<MilestoneReceipt, PaidmarkError> {
        let mut invoice = load_invoice(&env, invoice_id)?;
        check_open_milestone(&invoice, milestone_index)?;
        let award =
            award_of(&env, invoice_id, milestone_index).ok_or(PaidmarkError::NothingAwarded)?;
        if award.opened_at > 0 || env.ledger().timestamp() < award_ends_at(&award)? {
            return Err(PaidmarkError::AwardPending);
        }
        UnopenedReclaimed {
            invoice_id,
            milestone_index,
        }
        .publish(&env);
        settle_milestone(&env, &mut invoice, milestone_index, 0)
    }

    /// Permissionless once a delivered milestone's review window has passed
    /// without a dispute: releases it with the same 0-dust split as
    /// `release_milestone`. A locked file is claimed with its key instead
    /// (`open_delivery`).
    pub fn claim_milestone_after_review(
        env: Env,
        invoice_id: u64,
        milestone_index: u32,
    ) -> Result<MilestoneReceipt, PaidmarkError> {
        let mut invoice = load_invoice(&env, invoice_id)?;
        check_undecided(&env, &invoice, milestone_index)?;
        check_review_over(&env, invoice_id, milestone_index)?;
        if lock_of(&env, invoice_id, milestone_index).is_some() {
            return Err(PaidmarkError::FileKeyNeeded);
        }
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
    /// With `lock` the contractor is paid only after the key is on the ledger,
    /// and the payer gets the money back if one piece does not open with it.
    pub fn mark_milestone_delivered(
        env: Env,
        invoice_id: u64,
        milestone_index: u32,
        file_hash: BytesN<32>,
        lock: Option<FileLock>,
    ) -> Result<u64, PaidmarkError> {
        let invoice = load_invoice(&env, invoice_id)?;
        let lead = invoice
            .splits
            .get(0)
            .ok_or(PaidmarkError::InvalidInvoiceState)?;
        lead.recipient.require_auth();
        check_undecided(&env, &invoice, milestone_index)?;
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
        keep(&env, &invoice, &key, &now);
        let file_key = DataKey::MilestoneFile(invoice_id, milestone_index);
        keep(&env, &invoice, &file_key, &file_hash);
        if let Some(lock) = &lock {
            let slot = DataKey::FileLock(invoice_id, milestone_index);
            keep(&env, &invoice, &slot, lock);
        }
        let ends = review_ends_at(now)?;
        MilestoneDelivered {
            invoice_id,
            milestone_index,
            delivered_at: now,
            review_ends_at: ends,
            file_hash,
            key_hash: lock.as_ref().map(|l| l.key_hash.clone()),
            pieces_root: lock.map(|l| l.pieces_root),
        }
        .publish(&env);
        Ok(ends)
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
            let lock = lock_of(&env, invoice_id, i);
            let award = award_of(&env, invoice_id, i);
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
                key_hash: lock.as_ref().map(|l| l.key_hash.clone()),
                pieces_root: lock.map(|l| l.pieces_root),
                file_key: env
                    .storage()
                    .persistent()
                    .get(&DataKey::FileKey(invoice_id, i)),
                award_ends_at: award.as_ref().map_or(Ok(0), award_ends_at)?,
                award_bps: award.as_ref().map(|a| a.contractor_bps),
                awarded_at: award.as_ref().map_or(0, |a| a.awarded_at),
                opened_at: award.as_ref().map_or(0, |a| a.opened_at),
                award_confirm: award.and_then(|a| a.confirm),
                payer_offer: split_offer(&env, invoice_id, i, true),
                contractor_offer: split_offer(&env, invoice_id, i, false),
                payer_sealed: sealed_offer(&env, invoice_id, i, true),
                contractor_sealed: sealed_offer(&env, invoice_id, i, false),
            });
        }
        Ok(out)
    }
}

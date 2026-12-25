//! Locked files: the money is set aside first, then the key, then the check.

use super::*;
use crate::{FileLock, CHECK_WINDOW_SECS, KEY_WINDOW_SECS, PIECE_BYTES};
use soroban_sdk::testutils::storage::Persistent as _;

fn sha(env: &Env, parts: &[&[u8]]) -> [u8; 32] {
    let mut b = Bytes::new(env);
    for p in parts {
        b.extend_from_slice(p);
    }
    env.crypto().sha256(&b).to_array()
}

/// A file cut and sealed the way `packages/sdk/src/parcel.ts` does it.
struct Sealed {
    key: [u8; 32],
    pieces: std::vec::Vec<std::vec::Vec<u8>>,
    plain: std::vec::Vec<[u8; 32]>,
    levels: std::vec::Vec<std::vec::Vec<[u8; 32]>>,
}

impl Sealed {
    /// `spoiled` is a piece that opens to something else than promised.
    fn new(env: &Env, file: &[u8], spoiled: Option<usize>) -> Sealed {
        let key = [77u8; 32];
        let mut pieces = std::vec::Vec::new();
        let mut plain = std::vec::Vec::new();
        let mut leaves = std::vec::Vec::new();
        for (i, open) in file.chunks(PIECE_BYTES as usize).enumerate() {
            let n = (i as u32).to_be_bytes();
            let piece_key = sha(env, &[&key, &n]);
            let mut sealed = open.to_vec();
            for (j, block) in sealed.chunks_mut(32).enumerate() {
                let mask = sha(env, &[&piece_key, &(j as u32).to_be_bytes()]);
                block.iter_mut().zip(mask).for_each(|(b, m)| *b ^= m);
            }
            if spoiled == Some(i) {
                sealed[0] ^= 1;
            }
            let promise = sha(env, &[open]);
            leaves.push(sha(env, &[&[0], &n, &sha(env, &[&sealed]), &promise]));
            pieces.push(sealed);
            plain.push(promise);
        }
        leaves.resize(leaves.len().next_power_of_two(), [0; 32]);
        let mut levels = std::vec![leaves];
        while levels.last().unwrap().len() > 1 {
            let up = levels
                .last()
                .unwrap()
                .chunks(2)
                .map(|p| sha(env, &[&[1], &p[0], &p[1]]))
                .collect();
            levels.push(up);
        }
        Sealed {
            key,
            pieces,
            plain,
            levels,
        }
    }

    fn lock(&self, env: &Env) -> FileLock {
        FileLock {
            key_hash: BytesN::from_array(env, &sha(env, &[&self.key])),
            pieces_root: BytesN::from_array(env, &self.levels.last().unwrap()[0]),
        }
    }

    fn key(&self, env: &Env) -> BytesN<32> {
        BytesN::from_array(env, &self.key)
    }

    fn path(&self, env: &Env, piece: usize) -> Vec<BytesN<32>> {
        let mut path = Vec::new(env);
        for (up, level) in self.levels[..self.levels.len() - 1].iter().enumerate() {
            path.push_back(BytesN::from_array(env, &level[(piece >> up) ^ 1]));
        }
        path
    }

    fn accuse(&self, t: &T, id: u64, piece: usize) -> Result<i128, PaidmarkError> {
        match t.escrow.try_prove_bad_piece(
            &id,
            &0,
            &(piece as u32),
            &Bytes::from_slice(&t.env, &self.pieces[piece]),
            &BytesN::from_array(&t.env, &self.plain[piece]),
            &self.path(&t.env, piece),
        ) {
            Ok(Ok(back)) => Ok(back),
            Err(Ok(e)) => Err(e),
            other => panic!("{other:?}"),
        }
    }
}

fn picture() -> std::vec::Vec<u8> {
    (0..5 * PIECE_BYTES + 100)
        .map(|i| (i % 251) as u8)
        .collect()
}

/// A funded invoice whose first milestone was delivered as a locked file.
fn deliver(t: &T, spoiled: Option<usize>) -> (u64, i128, Sealed) {
    let id = t.create(None);
    let funded = t.fund(id);
    let sealed = Sealed::new(&t.env, &picture(), spoiled);
    t.escrow
        .mark_milestone_delivered(&id, &0, &t.file(9), &Some(sealed.lock(&t.env)));
    (id, funded, sealed)
}

/// The secret on the payer's device and what the approval says about it.
fn confirm(t: &T) -> (BytesN<32>, Option<BytesN<32>>) {
    let secret = t.file(55);
    let hash = t.env.crypto().sha256(&secret.clone().into()).to_bytes();
    (secret, Some(hash))
}

fn review(t: &T, id: u64) -> crate::MilestoneReview {
    t.escrow.get_milestone_review(&id).get_unchecked(0)
}

fn later(t: &T, secs: u64) {
    let now = t.env.ledger().timestamp();
    t.env.ledger().set_timestamp(now + secs);
}

#[test]
fn a_file_is_sealed_the_way_the_sdk_seals_it() {
    // packages/sdk/test/parcel.test.ts checks the same root.
    let env = Env::default();
    let root = Sealed::new(&env, &picture(), None).lock(&env).pieces_root;
    let hex: std::string::String = root
        .to_array()
        .iter()
        .map(|b| std::format!("{b:02x}"))
        .collect();
    assert_eq!(
        hex,
        "be336f9c05b993481dbcf4b418d000df6495caa469785b2db81e81cf3a2f4847"
    );
}

#[test]
fn an_approved_file_is_opened_checked_and_paid_with_one_signature() {
    let t = T::new();
    let (id, funded, sealed) = deliver(&t, None);
    let (secret, hash) = confirm(&t);
    assert_eq!(t.escrow.release_milestone(&id, &0, &hash), None);
    let (who, _) = t.env.auths().first().unwrap().clone();
    assert_eq!(who, t.payer);
    // Approved, but nothing has moved and nothing is readable.
    assert_eq!(t.bal(&t.contractor), 0);
    let waiting = review(&t, id);
    assert_eq!(
        (waiting.award_bps, waiting.award_confirm),
        (Some(10_000), hash)
    );
    assert_eq!((waiting.awarded_at, waiting.opened_at), (NOW, 0));
    assert_eq!(waiting.award_ends_at, NOW + KEY_WINDOW_SECS);
    assert!(waiting.file_key.is_none() && !waiting.released);

    t.env.set_auths(&[]);
    assert_eq!(
        t.escrow.try_open_delivery(&id, &0, &t.file(78)),
        Err(Ok(PaidmarkError::FileKeyNeeded))
    );
    assert_eq!(
        t.escrow.try_settle_delivery(&id, &0, &Some(secret.clone())),
        Err(Ok(PaidmarkError::FileKeyNeeded))
    );
    let ends = t.escrow.open_delivery(&id, &0, &sealed.key(&t.env));
    assert_eq!(ends, NOW + CHECK_WINDOW_SECS);
    assert_eq!(review(&t, id).file_key, Some(sealed.key(&t.env)));
    assert_eq!(t.bal(&t.contractor), 0);

    // Only the device that approved knows the secret.
    assert_eq!(
        t.escrow.try_settle_delivery(&id, &0, &Some(t.file(56))),
        Err(Ok(PaidmarkError::AwardPending))
    );
    let receipt = t.escrow.settle_delivery(&id, &0, &Some(secret));
    assert_eq!(receipt.payout_amount, funded / 2);
    let done = review(&t, id);
    assert!(done.released && done.award_bps.is_none());
    // The key stays readable, so the file opens without any server.
    assert_eq!(done.file_key, Some(sealed.key(&t.env)));
}

#[test]
fn a_single_bad_piece_returns_the_money() {
    let t = T::new();
    for spoiled in [0, 3, 5] {
        let start = t.bal(&t.payer);
        let (id, funded, sealed) = deliver(&t, Some(spoiled));
        // Before the key is out there is nothing to show.
        assert_eq!(
            sealed.accuse(&t, id, spoiled),
            Err(PaidmarkError::NothingAwarded)
        );
        t.escrow.release_milestone(&id, &0, &confirm(&t).1);
        assert_eq!(
            sealed.accuse(&t, id, spoiled),
            Err(PaidmarkError::FileKeyNeeded)
        );
        t.escrow.open_delivery(&id, &0, &sealed.key(&t.env));
        t.env.set_auths(&[]);
        assert_eq!(sealed.accuse(&t, id, spoiled), Ok(funded));
        t.env.mock_all_auths();
        assert_eq!(t.bal(&t.payer), start);
        assert_eq!(t.bal(&t.contractor), 0);
        assert_eq!(t.escrow.get_invoice(&id).status, InvoiceStatus::Refunded);
        assert_eq!(t.escrow.tracked_balance(&t.xlm), 0);
    }
}

#[test]
fn a_right_piece_or_a_made_up_one_accuses_nobody() {
    let t = T::new();
    let (id, _, sealed) = deliver(&t, None);
    t.escrow.release_milestone(&id, &0, &confirm(&t).1);
    t.escrow.open_delivery(&id, &0, &sealed.key(&t.env));
    for piece in 0..sealed.pieces.len() {
        assert_eq!(
            sealed.accuse(&t, id, piece),
            Err(PaidmarkError::PieceIsSound)
        );
    }
    let unknown = |piece: u32, bytes: &[u8], plain: &[u8; 32], path: &Vec<BytesN<32>>| {
        assert_eq!(
            t.escrow.try_prove_bad_piece(
                &id,
                &0,
                &piece,
                &Bytes::from_slice(&t.env, bytes),
                &BytesN::from_array(&t.env, plain),
                path,
            ),
            Err(Ok(PaidmarkError::UnknownPiece))
        );
    };
    let path = sealed.path(&t.env, 1);
    let mut changed = sealed.pieces[1].clone();
    changed[7] ^= 1;
    unknown(1, &changed, &sealed.plain[1], &path);
    unknown(1, &sealed.pieces[1], &[9; 32], &path);
    unknown(2, &sealed.pieces[1], &sealed.plain[1], &path);
    // The same leaf under a number that the short path cannot reach.
    unknown(1 + 8, &sealed.pieces[1], &sealed.plain[1], &path);
    unknown(1, &sealed.pieces[1], &sealed.plain[1], &path.slice(..2));
    unknown(1, &[], &sealed.plain[1], &path);
    unknown(
        1,
        &std::vec![0; PIECE_BYTES as usize + 1],
        &sealed.plain[1],
        &path,
    );
    // Two leaves together are a node, not a leaf.
    let node = sealed.levels[1][0];
    unknown(0, &node, &sealed.plain[0], &path.slice(1..));
}

#[test]
fn a_silent_payer_does_not_keep_the_contractor_waiting() {
    let t = T::new();
    let (id, funded, sealed) = deliver(&t, None);
    t.escrow.release_milestone(&id, &0, &None);
    t.escrow.open_delivery(&id, &0, &sealed.key(&t.env));
    t.env.set_auths(&[]);
    later(&t, CHECK_WINDOW_SECS - 1);
    assert!(t.escrow.try_settle_delivery(&id, &0, &None).is_err());
    later(&t, 1);
    let receipt = t.escrow.settle_delivery(&id, &0, &None);
    assert_eq!(receipt.payout_amount, funded / 2);
}

#[test]
fn the_payer_can_also_finish_with_a_signature() {
    let t = T::new();
    let (id, _, sealed) = deliver(&t, None);
    t.escrow.release_milestone(&id, &0, &None);
    t.escrow.open_delivery(&id, &0, &sealed.key(&t.env));
    t.escrow.settle_delivery(&id, &0, &None);
    assert_eq!(t.env.auths().first().unwrap().0, t.payer);
}

#[test]
fn a_key_that_never_comes_returns_the_milestone() {
    let t = T::new();
    let start = t.bal(&t.payer);
    let (id, funded, sealed) = deliver(&t, None);
    t.escrow.release_milestone(&id, &0, &confirm(&t).1);
    t.env.set_auths(&[]);
    later(&t, KEY_WINDOW_SECS - 1);
    assert_eq!(
        t.escrow.try_reclaim_unopened(&id, &0),
        Err(Ok(PaidmarkError::AwardPending))
    );
    later(&t, 1);
    t.escrow.reclaim_unopened(&id, &0);
    assert_eq!(t.bal(&t.payer), start - funded + funded / 2);
    // The other milestone goes on.
    let invoice = t.escrow.get_invoice(&id);
    assert_eq!(invoice.status, InvoiceStatus::PartiallyReleased);
    assert_eq!(
        t.escrow.try_open_delivery(&id, &0, &sealed.key(&t.env)),
        Err(Ok(PaidmarkError::MilestoneAlreadyReleased))
    );
}

#[test]
fn an_opened_file_cannot_be_reclaimed() {
    let t = T::new();
    let (id, _, sealed) = deliver(&t, None);
    t.escrow.release_milestone(&id, &0, &confirm(&t).1);
    t.escrow.open_delivery(&id, &0, &sealed.key(&t.env));
    later(&t, KEY_WINDOW_SECS);
    assert_eq!(
        t.escrow.try_reclaim_unopened(&id, &0),
        Err(Ok(PaidmarkError::AwardPending))
    );
    assert_eq!(
        t.escrow.try_open_delivery(&id, &0, &sealed.key(&t.env)),
        Err(Ok(PaidmarkError::AwardPending))
    );
}

#[test]
fn a_decided_milestone_takes_no_other_decision() {
    let t = T::new();
    let (id, _, sealed) = deliver(&t, None);
    t.escrow.release_milestone(&id, &0, &confirm(&t).1);
    let pending = Err(Ok(PaidmarkError::AwardPending));
    for opened in [false, true] {
        if opened {
            t.escrow.open_delivery(&id, &0, &sealed.key(&t.env));
        }
        assert_eq!(t.escrow.try_release_milestone(&id, &0, &None), pending);
        assert_eq!(
            t.escrow.try_dispute_milestone(&id, &0),
            Err(Ok(PaidmarkError::AwardPending))
        );
        assert_eq!(
            t.escrow.try_offer_split(&id, &0, &t.payer, &Some(1)),
            pending
        );
        assert_eq!(
            t.escrow.try_seal_offer(&id, &0, &t.payer, &None),
            Err(Ok(PaidmarkError::AwardPending))
        );
        assert_eq!(
            t.escrow.try_cancel_invoice(&id),
            Err(Ok(PaidmarkError::AwardPending))
        );
        assert_eq!(
            t.escrow
                .try_mark_milestone_delivered(&id, &0, &t.file(3), &None),
            Err(Ok(PaidmarkError::AwardPending))
        );
    }
}

/// Every other way to a payment asks for the key as well.
#[test]
fn splits_arbiters_and_deadlines_pay_for_a_locked_file_only_with_its_key() {
    let split = |t: &T, id: u64| {
        t.escrow.offer_split(&id, &0, &t.payer, &Some(6_000));
        t.escrow.offer_split(&id, &0, &t.contractor, &Some(6_000))
    };
    let sealed_offers = |t: &T, id: u64| {
        let (client, a) = seal(t, id, true, 7_000, 1);
        let (studio, b) = seal(t, id, false, 5_000, 2);
        t.escrow.seal_offer(&id, &0, &t.payer, &Some(client));
        t.escrow.seal_offer(&id, &0, &t.contractor, &Some(studio));
        t.escrow.open_offers(&id, &0, &7_000, &a, &5_000, &b)
    };
    let arbiter = |t: &T, id: u64| {
        t.escrow.dispute_milestone(&id, &0);
        t.escrow.resolve_dispute(&id, &0, &true)
    };
    let deadline = |t: &T, id: u64| {
        t.escrow.dispute_milestone(&id, &0);
        later(t, DECISION_SECS);
        t.escrow.settle_lapsed_dispute(&id)
    };
    type Way<'a> = &'a dyn Fn(&T, u64) -> Option<crate::MilestoneReceipt>;
    let ways: [(Way, i128, Option<bool>); 4] = [
        (&split, 6_000, Some(true)),
        (&sealed_offers, 6_000, Some(true)),
        (&arbiter, 10_000, None),
        (&deadline, 5_000, Some(false)),
    ];
    for (way, bps, agreed) in ways {
        let t = T::new();
        let start = t.bal(&t.payer);
        let (id, funded, sealed) = deliver(&t, None);
        assert_eq!(way(&t, id), None);
        let waiting = review(&t, id);
        assert!(!waiting.disputed && waiting.payer_offer.is_none());
        let award = t.env.as_contract(&t.escrow.address, || {
            crate::delivery::award_of(&t.env, id, 0).unwrap()
        });
        assert_eq!(award.agreed, agreed);
        assert_eq!(t.bal(&t.escrow.address), funded);
        t.escrow.open_delivery(&id, &0, &sealed.key(&t.env));
        later(&t, CHECK_WINDOW_SECS);
        let receipt = t.escrow.settle_delivery(&id, &0, &None);
        assert_eq!(receipt.payout_amount, funded / 2 * bps / 10_000);
        assert_eq!(
            t.bal(&t.payer),
            start - funded + funded / 2 - receipt.payout_amount
        );
    }
}

#[test]
fn a_contractor_who_gets_nothing_owes_no_key() {
    let t = T::new();
    let (id, funded, _) = deliver(&t, None);
    let start = t.bal(&t.payer);
    t.escrow.offer_split(&id, &0, &t.payer, &Some(0));
    let receipt = t.escrow.offer_split(&id, &0, &t.contractor, &Some(0));
    assert_eq!(receipt.unwrap().payout_amount, 0);
    assert_eq!(t.bal(&t.payer), start + funded / 2);
}

#[test]
fn an_expired_invoice_waits_for_the_file_of_a_lapsed_dispute() {
    let t = T::new();
    let start = t.bal(&t.payer);
    let (id, funded, sealed) = deliver(&t, None);
    t.escrow.dispute_milestone(&id, &0);
    later(&t, DECISION_SECS);
    assert_eq!(t.escrow.refund_expired(&id), 0);
    assert_eq!(
        t.escrow.try_refund_expired(&id),
        Err(Ok(PaidmarkError::AwardPending))
    );
    t.escrow.open_delivery(&id, &0, &sealed.key(&t.env));
    later(&t, CHECK_WINDOW_SECS);
    t.escrow.settle_delivery(&id, &0, &None);
    assert_eq!(t.escrow.refund_expired(&id), funded / 2);
    assert_eq!(t.bal(&t.payer), start - funded / 4);
    assert_eq!(t.escrow.tracked_balance(&t.xlm), 0);
}

#[test]
fn after_the_review_the_contractor_opens_the_file_and_is_paid() {
    let t = T::new();
    let (id, _, sealed) = deliver(&t, None);
    assert_eq!(
        t.escrow.try_open_delivery(&id, &0, &sealed.key(&t.env)),
        Err(Ok(PaidmarkError::MilestonePendingReview))
    );
    later(&t, REVIEW_WINDOW_SECS);
    assert_eq!(
        t.escrow.try_claim_milestone_after_review(&id, &0),
        Err(Ok(PaidmarkError::FileKeyNeeded))
    );
    t.escrow.open_delivery(&id, &0, &sealed.key(&t.env));
    // The payer can still show a bad piece.
    assert_eq!(sealed.accuse(&t, id, 0), Err(PaidmarkError::PieceIsSound));
    later(&t, CHECK_WINDOW_SECS);
    t.escrow.settle_delivery(&id, &0, &None);
    assert!(review(&t, id).released);
}

#[test]
fn a_dispute_keeps_the_key_from_opening_anything() {
    let t = T::new();
    let (id, _, sealed) = deliver(&t, None);
    t.escrow.dispute_milestone(&id, &0);
    later(&t, REVIEW_WINDOW_SECS);
    assert_eq!(
        t.escrow.try_open_delivery(&id, &0, &sealed.key(&t.env)),
        Err(Ok(PaidmarkError::MilestoneDisputed))
    );
}

#[test]
fn a_file_that_is_never_opened_does_not_lock_the_money_forever() {
    let t = T::new();
    let (id, funded, _) = deliver(&t, None);
    let invoice = t.escrow.get_invoice(&id);
    let last = invoice.expiry_ts.max(NOW + REVIEW_WINDOW_SECS) + REVIEW_WINDOW_SECS;
    t.env.ledger().set_timestamp(last - 1);
    assert_eq!(
        t.escrow.try_refund_expired(&id),
        Err(Ok(PaidmarkError::MilestonePendingReview))
    );
    t.env.ledger().set_timestamp(last);
    assert_eq!(t.escrow.refund_expired(&id), funded);
}

#[test]
fn a_file_without_a_lock_is_paid_at_once() {
    let t = T::new();
    let id = t.create(None);
    let funded = t.fund(id);
    t.escrow
        .mark_milestone_delivered(&id, &0, &t.file(9), &None);
    let receipt = t.escrow.release_milestone(&id, &0, &None).unwrap();
    assert_eq!(receipt.payout_amount, funded / 2);
    assert_eq!(
        t.escrow.try_open_delivery(&id, &0, &t.file(1)),
        Err(Ok(PaidmarkError::MilestoneAlreadyReleased))
    );
    assert_eq!(
        t.escrow.try_open_delivery(&id, &1, &t.file(1)),
        Err(Ok(PaidmarkError::NothingAwarded))
    );
    assert_eq!(
        t.escrow.try_settle_delivery(&id, &1, &None),
        Err(Ok(PaidmarkError::NothingAwarded))
    );
}

/// The whole check of the largest piece in the largest file, as a real
/// transaction would pay for it.
#[test]
fn a_proof_fits_well_inside_one_transaction() {
    let t = T::new();
    let (id, _, sealed) = deliver(&t, Some(3));
    t.escrow.release_milestone(&id, &0, &confirm(&t).1);
    t.escrow.open_delivery(&id, &0, &sealed.key(&t.env));
    t.env.cost_estimate().budget().reset_default();
    sealed.accuse(&t, id, 3).unwrap();
    let cpu = t.env.cost_estimate().budget().cpu_instruction_cost();
    std::println!("prove_bad_piece: {cpu} instructions");
    assert!(cpu < 40_000_000, "{cpu}");
}

#[test]
fn what_belongs_to_an_invoice_outlives_it() {
    let t = T::new();
    let (id, _, _) = deliver(&t, None);
    let invoice = t.escrow.get_invoice(&id);
    let ledgers = ((invoice.expiry_ts - NOW + crate::KEEP_AFTER_EXPIRY_SECS) / 5) as u32;
    t.env.as_contract(&t.escrow.address, || {
        let store = t.env.storage().persistent();
        for key in [
            crate::DataKey::Invoice(id),
            crate::DataKey::MilestoneDeliveredAt(id, 0),
            crate::DataKey::MilestoneFile(id, 0),
            crate::DataKey::FileLock(id, 0),
        ] {
            assert!(store.get_ttl(&key) >= ledgers - 17_280);
        }
    });
}

//! Sealed offers: both numbers open in one transaction or not at all.

use super::*;

/// An open milestone with a seal of each side; the salts are 1 and 2.
fn sealed(t: &T, payer_bps: u32, contractor_bps: u32) -> (u64, i128, BytesN<32>, BytesN<32>) {
    let id = t.create(None);
    let funded = t.fund(id);
    let (client, client_salt) = seal(t, id, true, payer_bps, 1);
    let (studio, studio_salt) = seal(t, id, false, contractor_bps, 2);
    t.escrow.seal_offer(&id, &0, &t.payer, &Some(client));
    t.escrow.seal_offer(&id, &0, &t.contractor, &Some(studio));
    (id, funded, client_salt, studio_salt)
}

#[test]
fn sealed_offers_that_overlap_settle_halfway() {
    let t = T::new();
    let start = t.bal(&t.payer);
    let (id, funded, client_salt, studio_salt) = sealed(&t, 7_000, 5_000);
    let whole = funded / 2;
    let review = t.escrow.get_milestone_review(&id).get_unchecked(0);
    assert!(review.payer_sealed.is_some() && review.contractor_sealed.is_some());
    assert_eq!((review.payer_offer, review.contractor_offer), (None, None));

    // No signature is needed any more, but both numbers must be the sealed ones.
    t.env.set_auths(&[]);
    for (payer_bps, a, contractor_bps, b) in [
        (6_999, &client_salt, 5_000, &studio_salt),
        (7_000, &client_salt, 5_001, &studio_salt),
        (7_000, &studio_salt, 5_000, &client_salt),
        (5_000, &studio_salt, 7_000, &client_salt),
    ] {
        assert_eq!(
            t.escrow
                .try_open_offers(&id, &0, &payer_bps, a, &contractor_bps, b),
            Err(Ok(PaidmarkError::SealedOfferMismatch))
        );
    }
    let receipt = t
        .escrow
        .open_offers(&id, &0, &7_000, &client_salt, &5_000, &studio_salt)
        .unwrap();
    assert_eq!(receipt.payout_amount, whole * 6 / 10);
    assert_eq!(t.bal(&t.payer), start - funded + whole - whole * 6 / 10);
    let review = t.escrow.get_milestone_review(&id).get_unchecked(0);
    assert!(review.released && !review.disputed);
    assert_eq!(
        (review.payer_sealed, review.contractor_sealed),
        (None, None)
    );
}

#[test]
fn sealed_offers_that_miss_become_open_offers() {
    let t = T::new();
    let (id, funded, client_salt, studio_salt) = sealed(&t, 3_000, 8_000);
    let open = || {
        t.escrow
            .try_open_offers(&id, &0, &3_000, &client_salt, &8_000, &studio_salt)
    };
    assert_eq!(open(), Ok(Ok(None)));
    let review = t.escrow.get_milestone_review(&id).get_unchecked(0);
    assert_eq!(
        (review.payer_offer, review.contractor_offer),
        (Some(3_000), Some(8_000))
    );
    assert_eq!(
        (review.payer_sealed, review.contractor_sealed),
        (None, None)
    );
    assert_eq!(t.bal(&t.escrow.address), funded);
    // The round is over, and either side can still take the other's number.
    assert_eq!(open(), Err(Ok(PaidmarkError::SealedOfferMismatch)));
    let receipt = t
        .escrow
        .offer_split(&id, &0, &t.contractor, &Some(3_000))
        .unwrap();
    assert_eq!(receipt.payout_amount, funded / 2 * 3 / 10);
}

#[test]
fn one_seal_alone_never_opens() {
    let t = T::new();
    let (id, funded, client_salt, studio_salt) = sealed(&t, 9_000, 5_000);
    // The contractor changes its mind, so the seal it opens with is gone.
    let (greedy, _) = seal(&t, id, false, 9_000, 3);
    for replaced in [Some(greedy), None] {
        t.escrow.seal_offer(&id, &0, &t.contractor, &replaced);
        assert_eq!(
            t.escrow
                .try_open_offers(&id, &0, &9_000, &client_salt, &5_000, &studio_salt),
            Err(Ok(PaidmarkError::SealedOfferMismatch))
        );
    }
    // Nothing about the payer's number is on the ledger but its seal.
    let review = t.escrow.get_milestone_review(&id).get_unchecked(0);
    assert!(review.payer_sealed.is_some() && review.payer_offer.is_none());
    assert_eq!(t.bal(&t.escrow.address), funded);
    assert_eq!(
        t.escrow
            .try_seal_offer(&id, &0, &Address::generate(&t.env), &None),
        Err(Ok(PaidmarkError::Unauthorized))
    );
}

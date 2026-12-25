//! What a payment leaves in the invoice and what goes back.

use super::*;

#[test]
fn a_payment_above_the_price_goes_back_in_the_same_call() {
    let t = T::new();
    let id = t.create(None);
    let start = t.bal(&t.payer);
    let price = t.quoted(id);
    let invoice = t.escrow.deposit_for_invoice(
        &t.payer,
        &t.muxed(id),
        &(price + 5_000_000),
        &symbol_short!("XLM"),
    );
    assert_eq!(invoice.funded_amount, price);
    assert_eq!(invoice.discount_amount, 0);
    assert_eq!(t.bal(&t.payer), start - price);
    assert_eq!(t.bal(&t.escrow.address), price);
}

#[test]
fn a_payer_who_cannot_receive_a_refund_finds_it_later() {
    let t = T::new();
    let asset = t
        .env
        .register_stellar_asset_contract_v2(Address::generate(&t.env));
    asset
        .issuer()
        .set_flag(soroban_sdk::testutils::IssuerFlags::RevocableFlag);
    t.escrow
        .set_pay_token(&symbol_short!("XLM"), &asset.address());
    let t = T {
        xlm: asset.address(),
        ..t
    };
    let sac = StellarAssetClient::new(&t.env, &t.xlm);
    sac.mint(&t.payer, &1_000_000_000_000);
    let id = t.create(None);
    let funded = t.fund(id);
    let start = t.bal(&t.payer);
    // The issuer blocks the client after the payment.
    sac.set_authorized(&t.payer, &false);
    assert_eq!(t.escrow.cancel_invoice(&id), funded);
    assert_eq!(t.escrow.get_invoice(&id).status, InvoiceStatus::Refunded);
    assert_eq!(t.escrow.get_held_share(&t.payer, &t.xlm), funded);
    assert_eq!(t.escrow.tracked_balance(&t.xlm), funded);
    assert_eq!(t.escrow.unallocated_balance(&t.xlm), 0);
    sac.set_authorized(&t.payer, &true);
    assert_eq!(t.escrow.claim_held_share(&t.payer, &t.xlm), funded);
    assert_eq!(t.bal(&t.payer), start + funded);
    assert_eq!(t.escrow.tracked_balance(&t.xlm), 0);
}

#[test]
fn a_payment_made_without_a_price_gets_its_value_from_the_next_one() {
    let t = T::new();
    let eurc = t
        .env
        .register_stellar_asset_contract_v2(Address::generate(&t.env))
        .address();
    t.escrow.set_pay_token(&symbol_short!("EURC"), &eurc);
    StellarAssetClient::new(&t.env, &eurc).mint(&t.payer, &1_000_000_000);
    let id = t.escrow.create_invoice(
        &t.creator,
        &None,
        &String::from_str(&t.env, "Paid in the dark"),
        &symbol_short!("EUR"),
        &AMOUNT_E7,
        &eurc,
        &symbol_short!("EURC"),
        &Vec::new(&t.env),
        &150,
        &(NOW + 7 * DAY),
        &t.milestones(&[5_000, 5_000]),
        &t.splits(),
        &t.terms(None),
        &no_dates(),
        &None,
    );
    let dark = NOW + 2 * 3_600;
    t.env.ledger().set_timestamp(dark);
    let paid =
        t.escrow
            .deposit_for_invoice(&t.payer, &t.muxed(id), &AMOUNT_E7, &symbol_short!("EURC"));
    assert_eq!(paid.locked_pay_usd_e7, 0);
    let first = t.escrow.release_milestone(&id, &0, &None).unwrap();
    assert_eq!(first.payout_usd_e7, 0);
    assert_eq!(
        t.escrow.try_value_receipts(&id),
        Err(Ok(PaidmarkError::OracleUnavailable))
    );
    // The feed is back.
    t.fiat
        .set_price(&symbol_short!("EUR"), &price14(10_702), &dark);
    let second = t.escrow.release_milestone(&id, &1, &None).unwrap();
    assert_eq!(second.payout_usd_e7, 133_775_000);
    assert_eq!(t.escrow.value_receipts(&id), 1);
    let receipts = t.escrow.get_receipts(&id);
    assert!(receipts.iter().all(|r| r.payout_usd_e7 == 133_775_000));
    assert_eq!(t.escrow.get_stats().total_funded_usd_e7, 267_550_000);
    assert_eq!(t.escrow.value_receipts(&id), 0);
}

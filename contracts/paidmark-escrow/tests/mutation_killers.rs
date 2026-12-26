//! Targeted integration tests covering every surviving mutant from `cargo-mutants`
//! on `paidmark-escrow/src/{delivery,funding,settle}.rs`.

use paidmark_deposit_box::DepositBox;
use paidmark_escrow::{
    DateTerms, DisputeTerms, Escrow, EscrowClient, FileLock, InvoiceStatus, MAX_PIECE_DEPTH,
};
use paidmark_fx_guard::{FxConfig, FxGuard};
use paidmark_types::test_support::{
    price14, price8, MockChainlink, MockChainlinkClient, MockRedStone, MockRedStoneClient,
    MockReflector, MockReflectorClient,
};
use paidmark_types::{MilestoneSpec, PaidmarkError, SplitRule};
use soroban_sdk::{
    symbol_short,
    testutils::{Address as _, EnvTestConfig, Events as _, Ledger, MuxedAddress as _},
    token::{StellarAssetClient, TokenClient},
    vec, Address, Bytes, BytesN, Env, MuxedAddress, String,
};

const NOW: u64 = 1_800_000_000;
const DAY: u64 = 86_400;
const AMOUNT_E7: i128 = 250_000_000;

struct Fixture {
    env: Env,
    oracle: MockReflectorClient<'static>,
    fiat: MockReflectorClient<'static>,
    redstone: MockRedStoneClient<'static>,
    chainlink: MockChainlinkClient<'static>,
    escrow_id: Address,
    escrow: EscrowClient<'static>,
    xlm: Address,
    xlm_token: TokenClient<'static>,
    xlm_admin: StellarAssetClient<'static>,
    arbiter: Address,
    creator: Address,
    payer: Address,
    contractor: Address,
    tax: Address,
}

fn no_dates() -> DateTerms {
    DateTerms {
        early_until: 0,
        early_bps: 0,
        due_ts: 0,
        late_bps: 0,
    }
}

impl Fixture {
    fn new() -> Self {
        let env = Env::new_with_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        env.mock_all_auths();
        env.ledger().set_timestamp(NOW);
        let oracle_id = env.register(MockReflector, ());
        let oracle = MockReflectorClient::new(&env, &oracle_id);
        let fiat_id = env.register(MockReflector, ());
        let fiat = MockReflectorClient::new(&env, &fiat_id);
        let redstone_id = env.register(MockRedStone, ());
        let redstone = MockRedStoneClient::new(&env, &redstone_id);
        let chainlink_id = env.register(MockChainlink, ());
        let chainlink = MockChainlinkClient::new(&env, &chainlink_id);

        oracle.set_price(&symbol_short!("USDC"), &price14(10_000), &NOW);
        oracle.set_price(&symbol_short!("XLM"), &price14(3_000), &NOW);
        fiat.set_price(&symbol_short!("EUR"), &price14(10_700), &NOW);
        redstone.set_price(&String::from_str(&env, "XLM"), &price8(3_000), &NOW);
        redstone.set_price(&String::from_str(&env, "USDC"), &price8(10_000), &NOW);
        chainlink.set_eurc(&(price8(10_700) as i128), &NOW);

        let admin = Address::generate(&env);
        let arbiter = Address::generate(&env);
        let guard = env.register(
            FxGuard,
            (FxConfig {
                admin: admin.clone(),
                crypto_oracle: oracle_id,
                fiat_oracle: fiat_id,
                secondary_oracle: redstone_id,
                eur_secondary_oracle: chainlink_id,
                max_staleness_secs: 900,
                fiat_max_staleness_secs: 3_600,
                secondary_max_staleness_secs: 43_200,
                eur_secondary_window_secs: 90_000,
                depeg_tolerance_bps: 200,
                max_deviation_bps: 200,
            },),
        );
        let box_wasm = env.upload(DepositBox);
        let escrow_id = env.register(Escrow, (admin, guard, arbiter.clone(), box_wasm));
        let escrow = EscrowClient::new(&env, &escrow_id);
        let asset = env.register_stellar_asset_contract_v2(Address::generate(&env));
        asset
            .issuer()
            .set_flag(soroban_sdk::testutils::IssuerFlags::RevocableFlag);
        let xlm = asset.address();
        escrow.set_pay_token(&symbol_short!("XLM"), &xlm);
        let xlm_admin = StellarAssetClient::new(&env, &xlm);
        let xlm_token = TokenClient::new(&env, &xlm);
        let payer = Address::generate(&env);
        xlm_admin.mint(&payer, &1_000_000_000_000);
        let creator = Address::generate(&env);
        let contractor = Address::generate(&env);
        let tax = Address::generate(&env);
        Self {
            env,
            oracle,
            fiat,
            redstone,
            chainlink,
            escrow_id,
            escrow,
            xlm,
            xlm_token,
            xlm_admin,
            arbiter,
            creator,
            payer,
            contractor,
            tax,
        }
    }

    fn set_prices(&self, ts: u64, xlm_cents_x100: u128) {
        self.oracle
            .set_price(&symbol_short!("XLM"), &price14(xlm_cents_x100 as i128), &ts);
        self.oracle
            .set_price(&symbol_short!("USDC"), &price14(10_000), &ts);
        self.fiat
            .set_price(&symbol_short!("EUR"), &price14(10_700), &ts);
        self.redstone.set_price(
            &String::from_str(&self.env, "XLM"),
            &price8(xlm_cents_x100),
            &ts,
        );
        self.redstone
            .set_price(&String::from_str(&self.env, "USDC"), &price8(10_000), &ts);
        self.chainlink.set_eurc(&(price8(10_700) as i128), &ts);
    }

    fn create_single(&self, dates: DateTerms, expiry: u64, undecided_bps: u32) -> u64 {
        self.escrow.create_invoice(
            &self.creator,
            &Some(self.payer.clone()),
            &String::from_str(&self.env, "mut"),
            &symbol_short!("EUR"),
            &AMOUNT_E7,
            &self.xlm,
            &symbol_short!("XLM"),
            &vec![&self.env],
            &200,
            &expiry,
            &vec![
                &self.env,
                MilestoneSpec {
                    label: String::from_str(&self.env, "all"),
                    bps: 10_000,
                },
            ],
            &vec![
                &self.env,
                SplitRule {
                    recipient: self.contractor.clone(),
                    bps: 7_000,
                },
                SplitRule {
                    recipient: self.tax.clone(),
                    bps: 3_000,
                },
            ],
            &DisputeTerms {
                arbiter: Some(self.arbiter.clone()),
                decision_secs: 7 * DAY,
                undecided_bps,
            },
            &dates,
            &None,
        )
    }
}

fn leaf_hash(env: &Env, piece: u32, sealed: &Bytes, plain_hash: &BytesN<32>) -> BytesN<32> {
    let sh = env.crypto().sha256(sealed).to_bytes();
    let mut b = Bytes::from_array(env, &[0]);
    b.extend_from_array(&piece.to_be_bytes());
    b.extend_from_array(&sh.to_array());
    b.extend_from_array(&plain_hash.to_array());
    env.crypto().sha256(&b).to_bytes()
}

fn root_of(env: &Env, piece: u32, leaf: BytesN<32>, path: &[BytesN<32>]) -> BytesN<32> {
    let mut at = piece;
    let mut hash = leaf.to_array();
    for beside in path {
        let beside = beside.to_array();
        let (l, r) = if at & 1 == 0 {
            (hash, beside)
        } else {
            (beside, hash)
        };
        let mut b = Bytes::from_array(env, &[1]);
        b.extend_from_array(&l);
        b.extend_from_array(&r);
        hash = env.crypto().sha256(&b).to_bytes().to_array();
        at >>= 1;
    }
    BytesN::from_array(env, &hash)
}

#[test]
fn delivery_depth_empty_piece_and_expiry_boundary() {
    // 1) mark_milestone_delivered succeeds at exact now == expiry_ts (kills delivery.rs:427)
    let f = Fixture::new();
    let expiry = NOW + 10 * DAY;
    let id = f.create_single(no_dates(), expiry, 5_000);
    let inv = f.escrow.get_invoice(&id);
    f.escrow.deposit_for_invoice(
        &f.payer,
        MuxedAddress::new(f.escrow_id.clone(), id),
        &inv.quoted_pay_amount_stroops,
        &symbol_short!("XLM"),
    );
    f.env.ledger().set_timestamp(expiry);
    f.set_prices(expiry, 3_000);
    let key = BytesN::from_array(&f.env, &[0x11; 32]);
    let key_hash = f
        .env
        .crypto()
        .sha256(&Bytes::from_array(&f.env, &[0x11; 32]))
        .to_bytes();

    // Build a depth == MAX_PIECE_DEPTH (14) valid proof for piece 0 (kills delivery.rs:154 > -> >=)
    let bad_sealed = Bytes::from_array(&f.env, &[0xAA; 16]);
    let wrong_plain_hash = BytesN::from_array(&f.env, &[0xBB; 32]);
    let leaf14 = leaf_hash(&f.env, 0, &bad_sealed, &wrong_plain_hash);
    let sibling = BytesN::from_array(&f.env, &[0x22; 32]);
    let path14_arr: std::vec::Vec<BytesN<32>> =
        (0..MAX_PIECE_DEPTH).map(|_| sibling.clone()).collect();
    let root14 = root_of(&f.env, 0, leaf14, &path14_arr);
    let mut path14 = soroban_sdk::Vec::new(&f.env);
    for s in &path14_arr {
        path14.push_back(s.clone());
    }

    assert!(f
        .escrow
        .try_mark_milestone_delivered(
            &id,
            &0,
            &BytesN::from_array(&f.env, &[0xCC; 32]),
            &Some(FileLock {
                key_hash: key_hash.clone(),
                pieces_root: root14,
            }),
        )
        .is_ok());
    f.escrow.release_milestone(&id, &0, &None);
    f.escrow.open_delivery(&id, &0, &key);

    // Depth == MAX_PIECE_DEPTH + 1 (15) with piece == 0 must fail with UnknownPiece
    // (kills delivery.rs:154 || -> && and > -> ==)
    let mut path15 = path14.clone();
    path15.push_back(sibling.clone());
    assert_eq!(
        f.escrow
            .try_prove_bad_piece(&id, &0, &0, &bad_sealed, &wrong_plain_hash, &path15),
        Err(Ok(PaidmarkError::UnknownPiece))
    );
    // Exact depth == MAX_PIECE_DEPTH (14) succeeds and refunds the invoice!
    assert!(f
        .escrow
        .try_prove_bad_piece(&id, &0, &0, &bad_sealed, &wrong_plain_hash, &path14)
        .is_ok());

    // 2) Empty sealed piece must fail with UnknownPiece even if root commits to empty bytes
    // (kills delivery.rs:337 || -> &&)
    let f2 = Fixture::new();
    let id2 = f2.create_single(no_dates(), NOW + 10 * DAY, 5_000);
    let inv2 = f2.escrow.get_invoice(&id2);
    f2.escrow.deposit_for_invoice(
        &f2.payer,
        MuxedAddress::new(f2.escrow_id.clone(), id2),
        &inv2.quoted_pay_amount_stroops,
        &symbol_short!("XLM"),
    );
    let key2 = BytesN::from_array(&f2.env, &[0x11; 32]);
    let key_hash2 = f2
        .env
        .crypto()
        .sha256(&Bytes::from_array(&f2.env, &[0x11; 32]))
        .to_bytes();
    let empty_sealed = Bytes::new(&f2.env);
    let bad_hash = BytesN::from_array(&f2.env, &[0xDD; 32]);
    let empty_root = leaf_hash(&f2.env, 0, &empty_sealed, &bad_hash);
    f2.escrow.mark_milestone_delivered(
        &id2,
        &0,
        &BytesN::from_array(&f2.env, &[0xEE; 32]),
        &Some(FileLock {
            key_hash: key_hash2,
            pieces_root: empty_root,
        }),
    );
    f2.escrow.release_milestone(&id2, &0, &None);
    f2.escrow.open_delivery(&id2, &0, &key2);
    assert_eq!(
        f2.escrow
            .try_prove_bad_piece(&id2, &0, &0, &empty_sealed, &bad_hash, &vec![&f2.env]),
        Err(Ok(PaidmarkError::UnknownPiece))
    );
}

#[test]
fn funding_slippage_floor_boundaries_and_return_events() {
    // 1) slippage_floor rejects under-floor direct deposit when live != quoted
    // (kills funding.rs:13 Ok(0), Ok(1), Ok(-1))
    let f = Fixture::new();
    let id = f.create_single(no_dates(), NOW + 10 * DAY, 5_000);
    let inv = f.escrow.get_invoice(&id);
    // Tick XLM price by 0.5% so live != quoted while staying inside 200 bps slippage
    f.set_prices(NOW, 3_015);
    let box_addr = f.escrow.deposit_box(&id, &f.payer);
    // Send 50% of quoted amount (well > 1 stroop, well below 98% slippage floor)
    let too_low = inv.quoted_pay_amount_stroops / 2;
    f.xlm_token
        .transfer(&f.payer, MuxedAddress::from(box_addr), &too_low);
    assert_eq!(
        f.escrow
            .try_fund_from_box(&id, &f.payer, &symbol_short!("XLM")),
        Err(Ok(PaidmarkError::AmountTooLow))
    );

    // 2) Exact boundary timestamps: now == due_ts (no late fee, kills funding.rs:59),
    //    now == expiry_ts for requote_invoice (kills funding.rs:615) and prepare_funding (kills funding.rs:266)
    let f2 = Fixture::new();
    let due_ts = NOW + 5 * DAY;
    let expiry = NOW + 10 * DAY;
    let dates = DateTerms {
        early_until: 0,
        early_bps: 0,
        due_ts,
        late_bps: 500,
    };
    let id2 = f2.create_single(dates.clone(), expiry, 5_000);
    f2.env.ledger().set_timestamp(due_ts);
    f2.set_prices(due_ts, 3_000);
    let inv2 = f2.escrow.get_invoice(&id2);
    let funded2 = f2.escrow.deposit_for_invoice(
        &f2.payer,
        MuxedAddress::new(f2.escrow_id.clone(), id2),
        &inv2.quoted_pay_amount_stroops,
        &symbol_short!("XLM"),
    );
    assert_eq!(funded2.late_fee_e7, 0, "no late fee at exact due_ts");

    let id3 = f2.create_single(no_dates(), expiry, 5_000);
    f2.env.ledger().set_timestamp(expiry);
    f2.set_prices(expiry, 3_000);
    assert!(f2.escrow.try_requote_invoice(&id3).is_ok());
    let inv3 = f2.escrow.get_invoice(&id3);
    assert!(f2
        .escrow
        .try_deposit_for_invoice(
            &f2.payer,
            MuxedAddress::new(f2.escrow_id.clone(), id3),
            &inv3.quoted_pay_amount_stroops,
            &symbol_short!("XLM"),
        )
        .is_ok());

    // 3) return_rest events: discount only, discount + overpayment, and exact (no rest)
    // (kills funding.rs:127, 130, 134, 146)
    let f3 = Fixture::new();
    let early_dates = DateTerms {
        early_until: NOW + 3 * DAY,
        early_bps: 500,
        due_ts: 0,
        late_bps: 0,
    };
    // 3a) discount only (no excess overpayment)
    let id_disc = f3.create_single(early_dates.clone(), NOW + 10 * DAY, 5_000);
    let q_disc = f3.escrow.get_invoice(&id_disc).quoted_pay_amount_stroops;
    f3.escrow.deposit_for_invoice(
        &f3.payer,
        MuxedAddress::new(f3.escrow_id.clone(), id_disc),
        &q_disc,
        &symbol_short!("XLM"),
    );
    let ev_disc = std::format!(
        "{:?}",
        f3.env
            .events()
            .all()
            .filter_by_contract(&f3.escrow_id)
            .events()
    );
    assert!(
        ev_disc.contains("early_discount_returned"),
        "missing EarlyDiscountReturned: {}",
        ev_disc
    );
    assert!(
        !ev_disc.contains("overpayment_returned"),
        "unexpected OverpaymentReturned: {}",
        ev_disc
    );

    // 3b) discount + overpayment
    let id_both = f3.create_single(early_dates.clone(), NOW + 10 * DAY, 5_000);
    let q_both = f3.escrow.get_invoice(&id_both).quoted_pay_amount_stroops;
    f3.escrow.deposit_for_invoice(
        &f3.payer,
        MuxedAddress::new(f3.escrow_id.clone(), id_both),
        &(q_both + 5_000),
        &symbol_short!("XLM"),
    );
    let ev_both = std::format!(
        "{:?}",
        f3.env
            .events()
            .all()
            .filter_by_contract(&f3.escrow_id)
            .events()
    );
    assert!(ev_both.contains("early_discount_returned"));
    assert!(ev_both.contains("overpayment_returned"));

    // 3c) no discount, exact amount -> rest == 0, neither event emitted
    let id_exact = f3.create_single(no_dates(), NOW + 10 * DAY, 5_000);
    let q_exact = f3.escrow.get_invoice(&id_exact).quoted_pay_amount_stroops;
    f3.escrow.deposit_for_invoice(
        &f3.payer,
        MuxedAddress::new(f3.escrow_id.clone(), id_exact),
        &q_exact,
        &symbol_short!("XLM"),
    );
    let ev_exact = std::format!(
        "{:?}",
        f3.env
            .events()
            .all()
            .filter_by_contract(&f3.escrow_id)
            .events()
    );
    assert!(!ev_exact.contains("early_discount_returned"));
    assert!(!ev_exact.contains("overpayment_returned"));

    // 3d) no discount + overpayment -> rest > 0, discount == 0: OverpaymentReturned yes, EarlyDiscountReturned no
    // (kills funding.rs:130:32 > -> >=)
    let id_over = f3.create_single(no_dates(), NOW + 10 * DAY, 5_000);
    let q_over = f3.escrow.get_invoice(&id_over).quoted_pay_amount_stroops;
    f3.escrow.deposit_for_invoice(
        &f3.payer,
        MuxedAddress::new(f3.escrow_id.clone(), id_over),
        &(q_over + 10_000),
        &symbol_short!("XLM"),
    );
    let ev_over = std::format!(
        "{:?}",
        f3.env
            .events()
            .all()
            .filter_by_contract(&f3.escrow_id)
            .events()
    );
    assert!(ev_over.contains("overpayment_returned"));
    assert!(!ev_over.contains("early_discount_returned"));

    // 4) fund_from_box events: exact, discount only, and discount + excess
    // (kills funding.rs:476, 495, 498, 503)
    // 4a) exact (rest == 0): no DepositBoxRefunded, no EarlyDiscountReturned, box returns nothing
    let id_b1 = f3.create_single(no_dates(), NOW + 10 * DAY, 5_000);
    let q_b1 = f3.escrow.get_invoice(&id_b1).quoted_pay_amount_stroops;
    let b1 = f3.escrow.deposit_box(&id_b1, &f3.payer);
    f3.xlm_token
        .transfer(&f3.payer, MuxedAddress::from(b1), &q_b1);
    f3.escrow
        .fund_from_box(&id_b1, &f3.payer, &symbol_short!("XLM"));
    let ev_b1 = std::format!(
        "{:?}",
        f3.env
            .events()
            .all()
            .filter_by_contract(&f3.escrow_id)
            .events()
    );
    assert!(!ev_b1.contains("deposit_box_refunded"));
    assert!(!ev_b1.contains("early_discount_returned"));
    // Exactly one transfer event (box -> escrow) and NO second 0-amount transfer back to payer
    let tok_b1 = f3
        .env
        .events()
        .all()
        .filter_by_contract(&f3.xlm)
        .events()
        .len();
    assert_eq!(
        tok_b1, 1,
        "exact fund_from_box must not call 0-amount refund transfer"
    );

    // 4b) discount only (rest == discount): EarlyDiscountReturned yes, DepositBoxRefunded no
    let id_b2 = f3.create_single(early_dates.clone(), NOW + 10 * DAY, 5_000);
    let q_b2 = f3.escrow.get_invoice(&id_b2).quoted_pay_amount_stroops;
    let b2 = f3.escrow.deposit_box(&id_b2, &f3.payer);
    f3.xlm_token
        .transfer(&f3.payer, MuxedAddress::from(b2), &q_b2);
    f3.escrow
        .fund_from_box(&id_b2, &f3.payer, &symbol_short!("XLM"));
    let ev_b2 = std::format!(
        "{:?}",
        f3.env
            .events()
            .all()
            .filter_by_contract(&f3.escrow_id)
            .events()
    );
    assert!(ev_b2.contains("early_discount_returned"));
    assert!(!ev_b2.contains("deposit_box_refunded"));

    // 4c) discount + excess (rest > discount): both events emitted and DepositBoxRefunded carries exact excess (rest - discount)
    let id_b3 = f3.create_single(early_dates, NOW + 10 * DAY, 5_000);
    let q_b3 = f3.escrow.get_invoice(&id_b3).quoted_pay_amount_stroops;
    let excess: i128 = 77_777;
    let b3 = f3.escrow.deposit_box(&id_b3, &f3.payer);
    f3.xlm_token
        .transfer(&f3.payer, MuxedAddress::from(b3), &(q_b3 + excess));
    f3.escrow
        .fund_from_box(&id_b3, &f3.payer, &symbol_short!("XLM"));
    let ev_b3 = std::format!(
        "{:?}",
        f3.env
            .events()
            .all()
            .filter_by_contract(&f3.escrow_id)
            .events()
    );
    assert!(ev_b3.contains("early_discount_returned"));
    assert!(ev_b3.contains("deposit_box_refunded"));
    assert!(
        ev_b3.contains("77777"),
        "DepositBoxRefunded must report exact rest - discount (77777), got: {}",
        ev_b3
    );
}

#[test]
fn settle_lapsed_single_milestone_zero_payout_and_multi_held_shares() {
    // 1) settle_and_refund on 1-milestone invoice after lapsed dispute with undecided_bps > 0
    // (kills settle.rs:253 delete ! in `invoice.released.iter().any(|r| !r)`)
    let f = Fixture::new();
    let expiry = NOW + 10 * DAY;
    let id = f.create_single(no_dates(), expiry, 5_000);
    let q = f.escrow.get_invoice(&id).quoted_pay_amount_stroops;
    f.escrow.deposit_for_invoice(
        &f.payer,
        MuxedAddress::new(f.escrow_id.clone(), id),
        &q,
        &symbol_short!("XLM"),
    );
    f.escrow
        .mark_milestone_delivered(&id, &0, &BytesN::from_array(&f.env, &[0x12; 32]), &None);
    f.escrow.dispute_milestone(&id, &0);
    // Advance past both dispute decision_secs (7d) and invoice expiry (10d)
    f.env.ledger().set_timestamp(expiry + 1);
    f.set_prices(expiry + 1, 3_000);
    let refunded = f.escrow.refund_expired(&id);
    assert!(refunded > 0);
    assert_eq!(f.escrow.get_invoice(&id).status, InvoiceStatus::Completed);

    // 2) Full 100% release emits NO 0-amount transfer to payer (kills settle.rs:181 to_payer > 0)
    //    and 0% contractor split emits NO 0-amount transfers to splits (kills settle.rs:171 share > 0)
    let f2 = Fixture::new();
    let id_full = f2.create_single(no_dates(), NOW + 10 * DAY, 0);
    let q_full = f2.escrow.get_invoice(&id_full).quoted_pay_amount_stroops;
    f2.escrow.deposit_for_invoice(
        &f2.payer,
        MuxedAddress::new(f2.escrow_id.clone(), id_full),
        &q_full,
        &symbol_short!("XLM"),
    );
    f2.escrow.release_milestone(&id_full, &0, &None);
    // 2 recipients (contractor + tax), 0 to payer => exactly 2 token transfer events
    let tok_full = f2
        .env
        .events()
        .all()
        .filter_by_contract(&f2.xlm)
        .events()
        .len();
    assert_eq!(
        tok_full, 2,
        "100% release must emit 2 split transfers and no 0-amount payer transfer"
    );

    let id_zero = f2.create_single(no_dates(), NOW + 10 * DAY, 0);
    let q_zero = f2.escrow.get_invoice(&id_zero).quoted_pay_amount_stroops;
    f2.escrow.deposit_for_invoice(
        &f2.payer,
        MuxedAddress::new(f2.escrow_id.clone(), id_zero),
        &q_zero,
        &symbol_short!("XLM"),
    );
    f2.escrow.offer_split(&id_zero, &0, &f2.payer, &Some(0));
    f2.escrow
        .offer_split(&id_zero, &0, &f2.contractor, &Some(0));
    // 0% to contractor (2 splits skipped), 100% to payer => exactly 1 token transfer event
    let tok_zero = f2
        .env
        .events()
        .all()
        .filter_by_contract(&f2.xlm)
        .events()
        .len();
    assert_eq!(
        tok_zero, 1,
        "0% split must emit 1 payer transfer and no 0-amount split transfers"
    );

    // 3) value_receipts ignores 0-payout receipt (kills settle.rs:362 r.payout_amount > 0)
    let f3 = Fixture::new();
    let id_v = f3.create_single(no_dates(), NOW + 10 * DAY, 0);
    let q_v = f3.escrow.get_invoice(&id_v).quoted_pay_amount_stroops;
    f3.escrow.deposit_for_invoice(
        &f3.payer,
        MuxedAddress::new(f3.escrow_id.clone(), id_v),
        &q_v,
        &symbol_short!("XLM"),
    );
    f3.escrow.offer_split(&id_v, &0, &f3.payer, &Some(0));
    f3.escrow.offer_split(&id_v, &0, &f3.contractor, &Some(0));
    assert_eq!(
        f3.escrow.value_receipts(&id_v),
        0,
        "0-payout receipt must not be counted as valued"
    );

    // 4) get_held_shares returns BOTH distinct recipients when both have held shares
    // (kills settle.rs:387 h.recipient == recipient -> !=)
    let f4 = Fixture::new();
    let id_h = f4.create_single(no_dates(), NOW + 10 * DAY, 5_000);
    let q_h = f4.escrow.get_invoice(&id_h).quoted_pay_amount_stroops;
    f4.escrow.deposit_for_invoice(
        &f4.payer,
        MuxedAddress::new(f4.escrow_id.clone(), id_h),
        &q_h,
        &symbol_short!("XLM"),
    );
    // Deauthorize both contractor and tax so their transfers fail and both become held shares
    f4.xlm_admin.mint(&f4.contractor, &1);
    f4.xlm_admin.mint(&f4.tax, &1);
    f4.xlm_admin.set_authorized(&f4.contractor, &false);
    f4.xlm_admin.set_authorized(&f4.tax, &false);
    f4.escrow.release_milestone(&id_h, &0, &None);
    let held = f4.escrow.get_held_shares(&id_h);
    assert_eq!(
        held.len(),
        2,
        "both contractor and tax held shares must be returned"
    );
}

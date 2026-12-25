extern crate std;

use paidmark_deposit_box::DepositBox;
use paidmark_fx_guard::FxGuard;
use paidmark_passkey_account::{PasskeyAccount, PasskeyAccountClient};
use paidmark_types::test_support::{
    price14, price8, MockChainlink, MockChainlinkClient, MockRedStone, MockRedStoneClient,
    MockReflector, MockReflectorClient, SoftPasskey,
};
use paidmark_types::{MilestoneSpec, PaidmarkError, SplitRule};
use soroban_sdk::{
    symbol_short,
    testutils::{Address as _, Ledger, MockAuth, MockAuthInvoke, MuxedAddress as _},
    token::{StellarAssetClient, TokenClient},
    vec,
    xdr::{
        HashIdPreimage, HashIdPreimageSorobanAuthorization, InvokeContractArgs, Limits, ScAddress,
        ScVal, SorobanAddressCredentials, SorobanAuthorizationEntry, SorobanAuthorizedFunction,
        SorobanAuthorizedInvocation, SorobanCredentials, StringM, VecM, WriteXdr,
    },
    Address, Bytes, BytesN, Env, IntoVal, MuxedAddress, String, Symbol, TryFromVal, Val, Vec,
};

use crate::{
    DateTerms, DisputeTerms, Escrow, EscrowClient, FundingMethod, InvoiceStatus,
    REFUNDED_TX_MARKER, REVIEW_WINDOW_SECS,
};

const NOW: u64 = 1_800_000_000;
const DAY: u64 = 86_400;
const DECISION_SECS: u64 = 14 * DAY;
/// 25 EUR, 7 decimals.
const AMOUNT_E7: i128 = 250_000_000;

struct T {
    env: Env,
    oracle: MockReflectorClient<'static>,
    fiat: MockReflectorClient<'static>,
    redstone: MockRedStoneClient<'static>,
    escrow: EscrowClient<'static>,
    xlm: Address,
    usdc: Address,
    arbiter: Address,
    creator: Address,
    payer: Address,
    contractor: Address,
    tax: Address,
    ops: Address,
}

fn no_dates() -> DateTerms {
    DateTerms {
        early_until: 0,
        early_bps: 0,
        due_ts: 0,
        late_bps: 0,
    }
}

impl T {
    fn new() -> T {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_timestamp(NOW);
        let oracle_id = env.register(MockReflector, ());
        let oracle = MockReflectorClient::new(&env, &oracle_id);
        oracle.set_price(&symbol_short!("USDC"), &price14(9_997), &NOW);
        oracle.set_price(&symbol_short!("XLM"), &price14(3_000), &NOW);
        // Real EUR/USD from the fiat feed, RedStone as the second source.
        let fiat_id = env.register(MockReflector, ());
        let fiat = MockReflectorClient::new(&env, &fiat_id);
        fiat.set_price(&symbol_short!("EUR"), &price14(10_702), &NOW);
        let redstone_id = env.register(MockRedStone, ());
        let redstone = MockRedStoneClient::new(&env, &redstone_id);
        redstone.set_price(&String::from_str(&env, "XLM"), &price8(3_000), &NOW);
        redstone.set_price(&String::from_str(&env, "USDC"), &price8(9_997), &NOW);
        let chainlink_id = env.register(MockChainlink, ());
        MockChainlinkClient::new(&env, &chainlink_id).set_eurc(&(price8(10_710) as i128), &NOW);
        let admin = Address::generate(&env);
        let arbiter = Address::generate(&env);
        let guard = env.register(
            FxGuard,
            (
                admin.clone(),
                oracle_id,
                fiat_id,
                redstone_id,
                chainlink_id,
                900u64,
                3_600u64,
                86_400u64,
                200u32,
                200u32,
            ),
        );
        let box_wasm = env.upload(DepositBox);
        let escrow_id = env.register(Escrow, (admin.clone(), guard, arbiter.clone(), box_wasm));
        let escrow = EscrowClient::new(&env, &escrow_id);
        let xlm = env
            .register_stellar_asset_contract_v2(Address::generate(&env))
            .address();
        let usdc = env
            .register_stellar_asset_contract_v2(Address::generate(&env))
            .address();
        escrow.set_pay_token(&symbol_short!("XLM"), &xlm);
        escrow.set_pay_token(&symbol_short!("USDC"), &usdc);
        let payer = Address::generate(&env);
        StellarAssetClient::new(&env, &xlm).mint(&payer, &1_000_000_000_000);
        StellarAssetClient::new(&env, &usdc).mint(&payer, &1_000_000_000_000);
        T {
            arbiter,
            creator: Address::generate(&env),
            contractor: Address::generate(&env),
            tax: Address::generate(&env),
            ops: Address::generate(&env),
            env,
            oracle,
            fiat,
            redstone,
            escrow,
            xlm,
            usdc,
            payer,
        }
    }

    /// Moves the XLM price on Reflector and RedStone together, so a test
    /// can model an FX move without tripping the divergence guard.
    fn set_xlm(&self, usd_e4: i128, timestamp: u64) {
        self.oracle
            .set_price(&symbol_short!("XLM"), &price14(usd_e4), &timestamp);
        self.redstone.set_price(
            &String::from_str(&self.env, "XLM"),
            &price8(usd_e4 as u128),
            &timestamp,
        );
    }

    /// SHA-256 of a delivered file.
    fn file(&self, seed: u8) -> BytesN<32> {
        BytesN::from_array(&self.env, &[seed; 32])
    }

    fn milestones(&self, bps: &[u32]) -> Vec<MilestoneSpec> {
        let mut v = Vec::new(&self.env);
        for (i, b) in bps.iter().enumerate() {
            let label = if i == 0 { "Delivery" } else { "Sign-off" };
            v.push_back(MilestoneSpec {
                label: String::from_str(&self.env, label),
                bps: *b,
            });
        }
        v
    }

    fn splits(&self) -> Vec<SplitRule> {
        vec![
            &self.env,
            SplitRule {
                recipient: self.contractor.clone(),
                bps: 8_000,
            },
            SplitRule {
                recipient: self.tax.clone(),
                bps: 1_500,
            },
            SplitRule {
                recipient: self.ops.clone(),
                bps: 500,
            },
        ]
    }

    fn create(&self, payer: Option<Address>) -> u64 {
        self.create_with(payer, &[5_000, 5_000], AMOUNT_E7)
    }

    fn create_with(&self, payer: Option<Address>, ms: &[u32], amount: i128) -> u64 {
        self.escrow.create_invoice(
            &self.creator,
            &payer,
            &String::from_str(&self.env, "Q4 Design Retainer"),
            &symbol_short!("EUR"),
            &amount,
            &self.xlm,
            &symbol_short!("XLM"),
            &Vec::new(&self.env),
            &150,
            &(NOW + 7 * DAY),
            &self.milestones(ms),
            &self.splits(),
            &self.terms(Some(self.arbiter.clone())),
            &no_dates(),
            &None,
        )
    }

    fn terms(&self, arbiter: Option<Address>) -> DisputeTerms {
        DisputeTerms {
            arbiter,
            decision_secs: DECISION_SECS,
            undecided_bps: 5_000,
        }
    }

    fn muxed(&self, id: u64) -> MuxedAddress {
        MuxedAddress::new(&self.escrow.address, id)
    }

    fn quoted(&self, id: u64) -> i128 {
        self.escrow.get_invoice(&id).quoted_pay_amount_stroops
    }

    fn fund(&self, id: u64) -> i128 {
        let amount = self.quoted(id);
        self.escrow.deposit_for_invoice(
            &self.payer,
            self.muxed(id),
            &amount,
            &symbol_short!("XLM"),
        );
        amount
    }

    fn bal(&self, who: &Address) -> i128 {
        TokenClient::new(&self.env, &self.xlm).balance(who)
    }

    /// A stand-in for the 32-byte hash of the transfer transaction.
    fn tx_ref(&self, n: u8) -> BytesN<32> {
        BytesN::from_array(&self.env, &[n; 32])
    }

    /// Plain SAC transfer from `from` straight to invoice `id`'s W... address.
    fn send_direct(&self, from: &Address, id: u64, amount: i128) {
        TokenClient::new(&self.env, &self.xlm).transfer(from, self.muxed(id), &amount);
    }
}

#[test]
fn create_invoice_assigns_sequential_ids_and_quotes() {
    let t = T::new();
    let id = t.create(None);
    assert_eq!(id, 1001);
    assert_eq!(t.create(None), 1002);
    let inv = t.escrow.get_invoice(&id);
    assert_eq!(inv.status, InvoiceStatus::Draft);
    // 25 EUR * 1.0702 / 0.30 = 89.1833333 XLM, rounded up.
    assert_eq!(inv.quoted_pay_amount_stroops, 891_833_334);
    assert_eq!(inv.quoted_fx_rate_e7, 35_673_333);
    assert_eq!(inv.released.len(), 2);
    assert_eq!(
        t.escrow.list_invoice_ids(&0, &10),
        vec![&t.env, 1001u64, 1002u64]
    );
    assert_eq!(t.escrow.list_invoice_ids(&1, &10), vec![&t.env, 1002u64]);
    assert_eq!(t.escrow.get_stats().total_invoices, 2);
}

#[test]
fn create_invoice_requires_creator_auth() {
    let t = T::new();
    t.create(None);
    let auths = t.env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, t.creator);
}

#[test]
fn create_invoice_validation_errors() {
    let t = T::new();
    let reference = String::from_str(&t.env, "Ref");
    let ms = t.milestones(&[5_000, 5_000]);
    let sp = t.splits();
    let eur = symbol_short!("EUR");
    let xlm_sym = symbol_short!("XLM");
    let exp = NOW + DAY;
    let none: Option<Address> = None;
    let e = &t.escrow;
    assert_eq!(
        e.try_create_invoice(
            &t.creator,
            &none,
            &reference,
            &eur,
            &0,
            &t.xlm,
            &xlm_sym,
            &Vec::new(&t.env),
            &150,
            &exp,
            &ms,
            &sp,
            &t.terms(Some(t.arbiter.clone())),
            &no_dates(),
            &None,
        ),
        Err(Ok(PaidmarkError::AmountTooLow))
    );
    assert_eq!(
        e.try_create_invoice(
            &t.creator,
            &none,
            &reference,
            &eur,
            &AMOUNT_E7,
            &t.xlm,
            &xlm_sym,
            &Vec::new(&t.env),
            &1_001,
            &exp,
            &ms,
            &sp,
            &t.terms(Some(t.arbiter.clone())),
            &no_dates(),
            &None,
        ),
        Err(Ok(PaidmarkError::SlippageExceeded))
    );
    assert_eq!(
        e.try_create_invoice(
            &t.creator,
            &none,
            &reference,
            &eur,
            &AMOUNT_E7,
            &t.xlm,
            &xlm_sym,
            &Vec::new(&t.env),
            &150,
            &NOW,
            &ms,
            &sp,
            &t.terms(Some(t.arbiter.clone())),
            &no_dates(),
            &None,
        ),
        Err(Ok(PaidmarkError::InvalidExpiry))
    );
    assert_eq!(
        e.try_create_invoice(
            &t.creator,
            &none,
            &reference,
            &eur,
            &AMOUNT_E7,
            &t.xlm,
            &xlm_sym,
            &Vec::new(&t.env),
            &150,
            &(NOW + 400 * DAY),
            &ms,
            &sp,
            &t.terms(Some(t.arbiter.clone())),
            &no_dates(),
            &None,
        ),
        Err(Ok(PaidmarkError::InvalidExpiry))
    );
    assert_eq!(
        e.try_create_invoice(
            &t.creator,
            &none,
            &reference,
            &eur,
            &AMOUNT_E7,
            &t.usdc,
            &xlm_sym,
            &Vec::new(&t.env),
            &150,
            &exp,
            &ms,
            &sp,
            &t.terms(Some(t.arbiter.clone())),
            &no_dates(),
            &None,
        ),
        Err(Ok(PaidmarkError::WrongContractAddress))
    );
    let bad_ms = t.milestones(&[5_000, 4_000]);
    assert_eq!(
        e.try_create_invoice(
            &t.creator,
            &none,
            &reference,
            &eur,
            &AMOUNT_E7,
            &t.xlm,
            &xlm_sym,
            &Vec::new(&t.env),
            &150,
            &exp,
            &bad_ms,
            &sp,
            &t.terms(Some(t.arbiter.clone())),
            &no_dates(),
            &None,
        ),
        Err(Ok(PaidmarkError::InvalidMilestoneBps))
    );
    let bad_sp = vec![
        &t.env,
        SplitRule {
            recipient: t.contractor.clone(),
            bps: 9_999,
        },
    ];
    assert_eq!(
        e.try_create_invoice(
            &t.creator,
            &none,
            &reference,
            &eur,
            &AMOUNT_E7,
            &t.xlm,
            &xlm_sym,
            &Vec::new(&t.env),
            &150,
            &exp,
            &ms,
            &bad_sp,
            &t.terms(Some(t.arbiter.clone())),
            &no_dates(),
            &None,
        ),
        Err(Ok(PaidmarkError::InvalidSplitBps))
    );
    let empty = String::from_str(&t.env, "");
    assert_eq!(
        e.try_create_invoice(
            &t.creator,
            &none,
            &empty,
            &eur,
            &AMOUNT_E7,
            &t.xlm,
            &xlm_sym,
            &Vec::new(&t.env),
            &150,
            &exp,
            &ms,
            &sp,
            &t.terms(Some(t.arbiter.clone())),
            &no_dates(),
            &None,
        ),
        Err(Ok(PaidmarkError::InvalidInvoiceState))
    );
}

#[test]
fn create_invoice_propagates_depeg_from_fx_guard() {
    let t = T::new();
    t.oracle
        .set_price(&symbol_short!("USDC"), &price14(9_500), &NOW);
    let r = t.escrow.try_create_invoice(
        &t.creator,
        &None,
        &String::from_str(&t.env, "USD invoice"),
        &symbol_short!("USDC"),
        &AMOUNT_E7,
        &t.usdc,
        &symbol_short!("USDC"),
        &Vec::new(&t.env),
        &150,
        &(NOW + DAY),
        &t.milestones(&[10_000]),
        &t.splits(),
        &t.terms(Some(t.arbiter.clone())),
        &no_dates(),
        &None,
    );
    assert_eq!(r, Err(Ok(PaidmarkError::StablecoinDepegged)));
}

#[test]
fn muxed_deposit_funds_invoice_and_binds_payer() {
    let t = T::new();
    let id = t.create(None);
    let before = t.bal(&t.payer);
    let amount = t.fund(id);
    let inv = t.escrow.get_invoice(&id);
    assert_eq!(inv.status, InvoiceStatus::Funded);
    assert_eq!(inv.payer, Some(t.payer.clone()));
    assert_eq!(inv.funded_amount, amount);
    assert_eq!(inv.funding_method, FundingMethod::MuxedDeposit);
    // 89.1833334 XLM at 0.30 USD.
    assert_eq!(inv.locked_pay_usd_e7, 267_550_000);
    assert_eq!(t.bal(&t.payer), before - amount);
    assert_eq!(t.bal(&t.escrow.address), amount);
    assert_eq!(t.escrow.tracked_balance(&t.xlm), amount);
    assert_eq!(t.escrow.get_stats().funded_invoices, 1);
}

#[test]
fn muxed_address_strkey_is_w_address() {
    let t = T::new();
    let id = t.create(None);
    let m = t.muxed(id);
    assert_eq!(m.id(), Some(1001));
    assert_eq!(m.address(), t.escrow.address);
    let mut buf = [0u8; 69];
    let s = m.to_strkey();
    s.copy_into_slice(&mut buf[..s.len() as usize]);
    assert_eq!(buf[0], b'W');
}

#[test]
fn deposit_to_other_contract_is_rejected() {
    let t = T::new();
    let id = t.create(None);
    let other = Address::generate(&t.env);
    let wrong = MuxedAddress::new(&other, id);
    assert_eq!(
        t.escrow
            .try_deposit_for_invoice(&t.payer, &wrong, &t.quoted(id), &symbol_short!("XLM")),
        Err(Ok(PaidmarkError::WrongContractAddress))
    );
}

#[test]
fn deposit_without_muxed_id_is_rejected() {
    let t = T::new();
    let id = t.create(None);
    let plain = MuxedAddress::from(&t.escrow.address);
    assert_eq!(
        t.escrow
            .try_deposit_for_invoice(&t.payer, &plain, &t.quoted(id), &symbol_short!("XLM")),
        Err(Ok(PaidmarkError::MissingInvoiceId))
    );
}

#[test]
fn deposit_to_unknown_invoice_is_rejected() {
    let t = T::new();
    t.create(None);
    assert_eq!(
        t.escrow
            .try_deposit_for_invoice(&t.payer, t.muxed(4242), &1_000, &symbol_short!("XLM")),
        Err(Ok(PaidmarkError::InvoiceNotFound))
    );
}

#[test]
fn underpayment_is_rejected() {
    let t = T::new();
    let id = t.create(None);
    assert_eq!(
        t.escrow.try_deposit_for_invoice(
            &t.payer,
            t.muxed(id),
            &(t.quoted(id) - 1),
            &symbol_short!("XLM")
        ),
        Err(Ok(PaidmarkError::AmountTooLow))
    );
}

#[test]
fn slippage_beyond_guard_is_rejected() {
    let t = T::new();
    let id = t.create(None);
    // XLM drops 5%, so the live quote needs far more XLM than quoted.
    t.set_xlm(2_850, NOW);
    assert_eq!(
        t.escrow.try_deposit_for_invoice(
            &t.payer,
            t.muxed(id),
            &2_000_000_000,
            &symbol_short!("XLM")
        ),
        Err(Ok(PaidmarkError::SlippageExceeded))
    );
}

#[test]
fn slippage_within_guard_is_accepted() {
    let t = T::new();
    let id = t.create(None);
    // XLM drops 1%, inside the 150 bps guard.
    t.set_xlm(2_970, NOW);
    let live = t
        .escrow
        .quote_invoice(&id, &symbol_short!("XLM"))
        .pay_amount_stroops;
    assert!(live > t.quoted(id));
    t.escrow
        .deposit_for_invoice(&t.payer, t.muxed(id), &live, &symbol_short!("XLM"));
    assert_eq!(t.escrow.get_invoice(&id).funded_amount, live);
}

#[test]
fn stale_oracle_blocks_deposit() {
    let t = T::new();
    let id = t.create(None);
    t.env.ledger().set_timestamp(NOW + 1_000);
    assert_eq!(
        t.escrow.try_deposit_for_invoice(
            &t.payer,
            t.muxed(id),
            &t.quoted(id),
            &symbol_short!("XLM")
        ),
        Err(Ok(PaidmarkError::StaleOraclePrice))
    );
}

#[test]
fn bound_payer_is_enforced() {
    let t = T::new();
    let someone = Address::generate(&t.env);
    let id = t.create(Some(someone));
    assert_eq!(
        t.escrow.try_deposit_for_invoice(
            &t.payer,
            t.muxed(id),
            &t.quoted(id),
            &symbol_short!("XLM")
        ),
        Err(Ok(PaidmarkError::Unauthorized))
    );
}

#[test]
fn double_funding_is_rejected() {
    let t = T::new();
    let id = t.create(None);
    t.fund(id);
    assert_eq!(
        t.escrow.try_deposit_for_invoice(
            &t.payer,
            t.muxed(id),
            &t.quoted(id),
            &symbol_short!("XLM")
        ),
        Err(Ok(PaidmarkError::InvalidInvoiceState))
    );
}

#[test]
fn deposit_after_expiry_is_rejected() {
    let t = T::new();
    let id = t.create(None);
    t.env.ledger().set_timestamp(NOW + 8 * DAY);
    t.set_xlm(3_000, NOW + 8 * DAY);
    t.fiat
        .set_price(&symbol_short!("EUR"), &price14(10_702), &(NOW + 8 * DAY));
    assert_eq!(
        t.escrow.try_deposit_for_invoice(
            &t.payer,
            t.muxed(id),
            &t.quoted(id),
            &symbol_short!("XLM")
        ),
        Err(Ok(PaidmarkError::InvalidInvoiceState))
    );
}

#[test]
fn deposit_requires_payer_auth_including_token_transfer() {
    let t = T::new();
    let id = t.create(None);
    t.fund(id);
    let auths = t.env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, t.payer);
    // Root is deposit_for_invoice, with the token transfer as sub-invocation.
    assert_eq!(auths[0].1.sub_invocations.len(), 1);
}

#[test]
fn full_release_splits_exactly_with_zero_dust() {
    let t = T::new();
    let id = t.create(None);
    let funded = t.fund(id);
    let r0 = t.escrow.release_milestone(&id, &0, &None);
    assert_eq!(r0.payout_amount, funded / 2);
    assert_eq!(
        t.escrow.get_invoice(&id).status,
        InvoiceStatus::PartiallyReleased
    );
    let r1 = t.escrow.release_milestone(&id, &1, &None);
    assert_eq!(r0.payout_amount + r1.payout_amount, funded);
    for r in [&r0, &r1] {
        let sum: i128 = r.payouts.iter().map(|p| p.amount).sum();
        assert_eq!(sum, r.payout_amount);
    }
    let inv = t.escrow.get_invoice(&id);
    assert_eq!(inv.status, InvoiceStatus::Completed);
    assert_eq!(inv.released_amount, funded);
    assert_eq!(t.bal(&t.escrow.address), 0);
    assert_eq!(t.escrow.tracked_balance(&t.xlm), 0);
    let total = t.bal(&t.contractor) + t.bal(&t.tax) + t.bal(&t.ops);
    assert_eq!(total, funded);
    // Each milestone pays 445_916_667, split 80 / 15 / 5 with floors and the
    // remainder to the last recipient.
    assert_eq!(t.bal(&t.contractor), 713_466_666);
    assert_eq!(t.bal(&t.tax), 133_775_000);
    assert_eq!(t.bal(&t.ops), 44_591_668);
    assert_eq!(t.escrow.get_receipts(&id).len(), 2);
    let stats = t.escrow.get_stats();
    assert_eq!(stats.completed_invoices, 1);
    assert_eq!(stats.milestones_released, 2);
}

#[test]
fn out_of_order_release_still_has_zero_dust() {
    let t = T::new();
    let id = t.create_with(None, &[3_333, 3_333, 3_334], AMOUNT_E7);
    let amount = t.quoted(id) + 7;
    t.escrow
        .deposit_for_invoice(&t.payer, t.muxed(id), &amount, &symbol_short!("XLM"));
    t.escrow.release_milestone(&id, &2, &None);
    t.escrow.release_milestone(&id, &0, &None);
    t.escrow.release_milestone(&id, &1, &None);
    assert_eq!(t.bal(&t.escrow.address), 0);
    assert_eq!(t.bal(&t.contractor) + t.bal(&t.tax) + t.bal(&t.ops), amount);
}

#[test]
fn release_errors() {
    let t = T::new();
    let id = t.create(None);
    assert_eq!(
        t.escrow.try_release_milestone(&id, &0, &None),
        Err(Ok(PaidmarkError::InvalidInvoiceState))
    );
    t.fund(id);
    assert_eq!(
        t.escrow.try_release_milestone(&id, &2, &None),
        Err(Ok(PaidmarkError::InvalidMilestoneIndex))
    );
    t.escrow.release_milestone(&id, &0, &None);
    assert_eq!(
        t.escrow.try_release_milestone(&id, &0, &None),
        Err(Ok(PaidmarkError::MilestoneAlreadyReleased))
    );
    assert_eq!(
        t.escrow.try_release_milestone(&9_999, &0, &None),
        Err(Ok(PaidmarkError::InvoiceNotFound))
    );
}

#[test]
fn release_requires_payer_auth() {
    let t = T::new();
    let id = t.create(None);
    t.fund(id);
    t.escrow.release_milestone(&id, &0, &None);
    let auths = t.env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, t.payer);
}

#[test]
fn release_without_any_auth_fails() {
    let t = T::new();
    let id = t.create(None);
    t.fund(id);
    t.env.set_auths(&[]);
    assert!(t.escrow.try_release_milestone(&id, &0, &None).is_err());
    assert_eq!(t.escrow.get_invoice(&id).status, InvoiceStatus::Funded);
}

#[test]
fn refund_before_expiry_is_rejected() {
    let t = T::new();
    let id = t.create(None);
    t.fund(id);
    assert_eq!(
        t.escrow.try_refund_expired(&id),
        Err(Ok(PaidmarkError::InvoiceNotExpired))
    );
}

#[test]
fn refund_after_expiry_returns_unreleased_balance() {
    let t = T::new();
    let id = t.create(None);
    let start = t.bal(&t.payer);
    let funded = t.fund(id);
    let r0 = t.escrow.release_milestone(&id, &0, &None);
    t.env.ledger().set_timestamp(NOW + 8 * DAY);
    let refunded = t.escrow.refund_expired(&id);
    assert_eq!(refunded, funded - r0.payout_amount);
    assert_eq!(t.bal(&t.payer), start - r0.payout_amount);
    let inv = t.escrow.get_invoice(&id);
    assert_eq!(inv.status, InvoiceStatus::Refunded);
    assert_eq!(inv.refunded_amount, refunded);
    assert_eq!(t.bal(&t.escrow.address), 0);
    assert_eq!(
        t.escrow.try_refund_expired(&id),
        Err(Ok(PaidmarkError::InvalidInvoiceState))
    );
}

#[test]
fn refund_after_expiry_is_permissionless() {
    let t = T::new();
    let id = t.create(None);
    t.fund(id);
    t.env.ledger().set_timestamp(NOW + 8 * DAY);
    t.env.set_auths(&[]);
    assert!(t.escrow.try_refund_expired(&id).is_ok());
}

#[test]
fn completed_invoice_cannot_be_refunded() {
    let t = T::new();
    let id = t.create_with(None, &[10_000], AMOUNT_E7);
    t.fund(id);
    t.escrow.release_milestone(&id, &0, &None);
    t.env.ledger().set_timestamp(NOW + 8 * DAY);
    assert_eq!(
        t.escrow.try_refund_expired(&id),
        Err(Ok(PaidmarkError::InvalidInvoiceState))
    );
}

#[test]
fn creator_can_cancel_and_refund_immediately() {
    let t = T::new();
    let id = t.create(None);
    let start = t.bal(&t.payer);
    t.fund(id);
    let refunded = t.escrow.cancel_invoice(&id);
    let auths = t.env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, t.creator);
    assert_eq!(t.bal(&t.payer), start);
    assert!(refunded > 0);
    assert_eq!(t.escrow.get_stats().refunded_invoices, 1);
}

/// Authorization by `signer` (and nobody else) for
/// `reconcile_direct_muxed_deposit(id, payer, tx_ref)`.
fn reconcile_invoke<'a>(
    t: &'a T,
    id: u64,
    payer: &Address,
    tx_ref: &BytesN<32>,
) -> MockAuthInvoke<'a> {
    MockAuthInvoke {
        contract: &t.escrow.address,
        fn_name: "reconcile_direct_muxed_deposit",
        args: (id, payer.clone(), symbol_short!("XLM"), tx_ref.clone()).into_val(&t.env),
        sub_invokes: &[],
    }
}

/// Authorization by one address for `fn_name(id, milestone_index)`.
fn milestone_invoke<'a>(t: &'a T, fn_name: &'a str, id: u64, index: u32) -> MockAuthInvoke<'a> {
    MockAuthInvoke {
        contract: &t.escrow.address,
        fn_name,
        args: (id, index).into_val(&t.env),
        sub_invokes: &[],
    }
}

#[test]
fn direct_transfer_to_w_address_is_reconciled_by_the_arbiter() {
    let t = T::new();
    let id = t.create(Some(t.payer.clone()));
    let amount = t.quoted(id);
    // A plain SAC transfer straight to the invoice W... address, no memo.
    t.send_direct(&t.payer, id, amount);
    assert_eq!(t.bal(&t.escrow.address), amount);
    let inv =
        t.escrow
            .reconcile_direct_muxed_deposit(&id, &t.payer, &symbol_short!("XLM"), &t.tx_ref(8));
    let auths = t.env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, t.arbiter);
    assert_eq!(inv.status, InvoiceStatus::Funded);
    assert_eq!(inv.funded_amount, amount);
    assert_eq!(inv.funding_method, FundingMethod::DirectReconcile);
    assert_eq!(t.escrow.get_stats().direct_reconciliations, 1);
    assert_eq!(t.escrow.tracked_balance(&t.xlm), amount);
    assert_eq!(t.escrow.get_reconciled_tx(&t.tx_ref(8)), Some(id));
    assert_eq!(t.escrow.get_reconciled_tx(&t.tx_ref(9)), None);
}

#[test]
fn reconcile_cannot_reuse_funds_locked_by_other_invoices() {
    let t = T::new();
    let a = t.create(None);
    t.fund(a);
    let b = t.create(Some(t.payer.clone()));
    assert_eq!(
        t.escrow.try_reconcile_direct_muxed_deposit(
            &b,
            &t.payer,
            &symbol_short!("XLM"),
            &t.tx_ref(1)
        ),
        Err(Ok(PaidmarkError::AmountTooLow))
    );
}

#[test]
fn reconcile_with_wrong_payer_is_rejected() {
    let t = T::new();
    let id = t.create(Some(t.payer.clone()));
    t.send_direct(&t.payer, id, t.quoted(id));
    let thief = Address::generate(&t.env);
    assert_eq!(
        t.escrow.try_reconcile_direct_muxed_deposit(
            &id,
            &thief,
            &symbol_short!("XLM"),
            &t.tx_ref(1)
        ),
        Err(Ok(PaidmarkError::Unauthorized))
    );
}

#[test]
fn reconcile_rejects_duplicate_tx_ref() {
    let t = T::new();
    let a = t.create(Some(t.payer.clone()));
    let b = t.create(Some(t.payer.clone()));
    t.send_direct(&t.payer, a, t.quoted(a));
    // A second, unrelated deposit is also sitting in the pool.
    t.send_direct(&t.payer, b, t.quoted(b));
    let r = t.tx_ref(0xA1);
    t.escrow
        .reconcile_direct_muxed_deposit(&a, &t.payer, &symbol_short!("XLM"), &r);
    // The same transfer can never fund a second invoice.
    assert_eq!(
        t.escrow
            .try_reconcile_direct_muxed_deposit(&b, &t.payer, &symbol_short!("XLM"), &r),
        Err(Ok(PaidmarkError::TxAlreadyReconciled))
    );
    assert_eq!(t.escrow.get_invoice(&b).status, InvoiceStatus::Draft);
    assert_eq!(PaidmarkError::TxAlreadyReconciled as u32, 28);
    // b's own transfer reconciles under its own tx_ref.
    t.escrow
        .reconcile_direct_muxed_deposit(&b, &t.payer, &symbol_short!("XLM"), &t.tx_ref(0xB2));
    assert_eq!(t.escrow.get_reconciled_tx(&r), Some(a));
    assert_eq!(t.escrow.get_reconciled_tx(&t.tx_ref(0xB2)), Some(b));
}

#[test]
fn mallory_cannot_steal_victim_direct_deposit_via_self_bound_invoice() {
    let t = T::new();
    let victim = Address::generate(&t.env);
    StellarAssetClient::new(&t.env, &t.xlm).mint(&victim, &10_000_000_000);
    let victim_invoice = t.create(None);
    let amount = t.quoted(victim_invoice);

    // Mallory creates her own invoice bound to herself as payer, with
    // herself as creator, so she could cancel it and receive the "refund".
    let mallory = Address::generate(&t.env);
    let mallory_invoice = t.escrow.create_invoice(
        &mallory,
        &Some(mallory.clone()),
        &String::from_str(&t.env, "Totally legit"),
        &symbol_short!("EUR"),
        &AMOUNT_E7,
        &t.xlm,
        &symbol_short!("XLM"),
        &Vec::new(&t.env),
        &150,
        &(NOW + 7 * DAY),
        &t.milestones(&[10_000]),
        &t.splits(),
        &t.terms(Some(t.arbiter.clone())),
        &no_dates(),
        &None,
    );

    // The victim pays their own W... address with a plain transfer.
    t.send_direct(&victim, victim_invoice, amount);
    assert_eq!(t.bal(&t.escrow.address), amount);

    // Mallory signs only for herself. Under the old permissionless rule for
    // bound invoices this locked the victim's money into her invoice.
    let fake_ref = t.tx_ref(0x66);
    let invoke = reconcile_invoke(&t, mallory_invoice, &mallory, &fake_ref);
    t.env.mock_auths(&[MockAuth {
        address: &mallory,
        invoke: &invoke,
    }]);
    let r = t.escrow.try_reconcile_direct_muxed_deposit(
        &mallory_invoice,
        &mallory,
        &symbol_short!("XLM"),
        &fake_ref,
    );
    assert!(
        matches!(r, Err(Err(_))),
        "expected a host auth error, got {r:?}"
    );
    // No auth at all fails the same way.
    t.env.set_auths(&[]);
    assert!(matches!(
        t.escrow.try_reconcile_direct_muxed_deposit(
            &mallory_invoice,
            &mallory,
            &symbol_short!("XLM"),
            &fake_ref
        ),
        Err(Err(_))
    ));

    let m = t.escrow.get_invoice(&mallory_invoice);
    assert_eq!(m.status, InvoiceStatus::Draft);
    assert_eq!(m.funded_amount, 0);
    assert_eq!(t.escrow.tracked_balance(&t.xlm), 0);
    assert_eq!(t.bal(&t.escrow.address), amount);
    assert_eq!(t.escrow.get_reconciled_tx(&fake_ref), None);

    // Only the arbiter, with the real transfer's tx hash, can lock the
    // victim's deposit, and only into the victim's invoice.
    let real_ref = t.tx_ref(0x08);
    let invoke = reconcile_invoke(&t, victim_invoice, &victim, &real_ref);
    t.env.mock_auths(&[MockAuth {
        address: &t.arbiter,
        invoke: &invoke,
    }]);
    let inv = t.escrow.reconcile_direct_muxed_deposit(
        &victim_invoice,
        &victim,
        &symbol_short!("XLM"),
        &real_ref,
    );
    assert_eq!(inv.status, InvoiceStatus::Funded);
    assert_eq!(inv.payer, Some(victim.clone()));
    assert_eq!(inv.funded_amount, amount);

    // Even the arbiter cannot reuse that tx for Mallory, and nothing is left
    // in the pool for her invoice.
    t.env.mock_all_auths();
    assert_eq!(
        t.escrow.try_reconcile_direct_muxed_deposit(
            &mallory_invoice,
            &mallory,
            &symbol_short!("XLM"),
            &real_ref
        ),
        Err(Ok(PaidmarkError::TxAlreadyReconciled))
    );
    assert_eq!(
        t.escrow.try_reconcile_direct_muxed_deposit(
            &mallory_invoice,
            &mallory,
            &symbol_short!("XLM"),
            &fake_ref
        ),
        Err(Ok(PaidmarkError::AmountTooLow))
    );
    // Mallory's cancel refunds nothing; the victim's cancel refunds the victim.
    assert_eq!(t.escrow.cancel_invoice(&mallory_invoice), 0);
    assert_eq!(t.bal(&mallory), 0);
    t.escrow.cancel_invoice(&victim_invoice);
    assert_eq!(t.bal(&victim), 10_000_000_000);
}

#[test]
fn reconcile_requires_arbiter_auth_not_creator_or_payer() {
    let t = T::new();
    let id = t.create(None);
    let amount = t.quoted(id);
    t.send_direct(&t.payer, id, amount);
    let r = t.tx_ref(3);
    for who in [&t.creator, &t.payer] {
        let invoke = reconcile_invoke(&t, id, &t.payer, &r);
        t.env.mock_auths(&[MockAuth {
            address: who,
            invoke: &invoke,
        }]);
        assert!(matches!(
            t.escrow
                .try_reconcile_direct_muxed_deposit(&id, &t.payer, &symbol_short!("XLM"), &r),
            Err(Err(_))
        ));
    }
    let inv = t.escrow.get_invoice(&id);
    assert_eq!(inv.status, InvoiceStatus::Draft);
    assert_eq!(inv.payer, None);
    t.env.mock_all_auths();
    t.escrow
        .reconcile_direct_muxed_deposit(&id, &t.payer, &symbol_short!("XLM"), &r);
    let auths = t.env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, t.arbiter);
}

#[test]
fn arbiter_binds_true_payer_on_unbound_reconcile_and_refund_reaches_them() {
    let t = T::new();
    let id = t.create(None);
    let start = t.bal(&t.payer);
    let amount = t.quoted(id);
    t.send_direct(&t.payer, id, amount);
    let inv =
        t.escrow
            .reconcile_direct_muxed_deposit(&id, &t.payer, &symbol_short!("XLM"), &t.tx_ref(4));
    assert_eq!(inv.payer, Some(t.payer.clone()));
    // Locked to the true payer: a second reconcile cannot rebind it.
    let mallory = Address::generate(&t.env);
    assert_eq!(
        t.escrow.try_reconcile_direct_muxed_deposit(
            &id,
            &mallory,
            &symbol_short!("XLM"),
            &t.tx_ref(5)
        ),
        Err(Ok(PaidmarkError::InvalidInvoiceState))
    );
    t.escrow.cancel_invoice(&id);
    assert_eq!(t.bal(&t.payer), start);
    assert_eq!(t.bal(&mallory), 0);
}

#[test]
fn set_arbiter_requires_admin_and_moves_reconcile_rights() {
    let t = T::new();
    let new_arbiter = Address::generate(&t.env);
    t.escrow.set_arbiter(&new_arbiter);
    assert_eq!(t.escrow.get_config().arbiter, new_arbiter);
    t.env.set_auths(&[]);
    assert!(t.escrow.try_set_arbiter(&t.payer).is_err());
    t.env.mock_all_auths();
    let id = t.create(Some(t.payer.clone()));
    t.send_direct(&t.payer, id, t.quoted(id));
    let r = t.tx_ref(7);
    let invoke = reconcile_invoke(&t, id, &t.payer, &r);
    t.env.mock_auths(&[MockAuth {
        address: &t.arbiter,
        invoke: &invoke,
    }]);
    assert!(t
        .escrow
        .try_reconcile_direct_muxed_deposit(&id, &t.payer, &symbol_short!("XLM"), &r)
        .is_err());
    t.env.mock_auths(&[MockAuth {
        address: &new_arbiter,
        invoke: &invoke,
    }]);
    assert!(t
        .escrow
        .try_reconcile_direct_muxed_deposit(&id, &t.payer, &symbol_short!("XLM"), &r)
        .is_ok());
}

/* ---------------- contractor review window and disputes ---------------- */

#[test]
fn delivered_milestone_blocks_refund_and_cancel_then_contractor_claims_after_review() {
    let t = T::new();
    let id = t.create(None);
    let start = t.bal(&t.payer);
    let funded = t.fund(id);

    // Day 1: the lead contractor marks milestone 0 delivered.
    t.env.ledger().set_timestamp(NOW + DAY);
    let ends = t
        .escrow
        .mark_milestone_delivered(&id, &0, &t.file(1), &None);
    assert_eq!(ends, NOW + DAY + REVIEW_WINDOW_SECS);
    let auths = t.env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, t.contractor);

    // The client cannot rug the contractor during review.
    assert_eq!(
        t.escrow.try_cancel_invoice(&id),
        Err(Ok(PaidmarkError::MilestonePendingReview))
    );
    t.env.ledger().set_timestamp(NOW + 7 * DAY + 1);
    assert_eq!(
        t.escrow.try_refund_expired(&id),
        Err(Ok(PaidmarkError::MilestonePendingReview))
    );
    // Nor can anyone claim early.
    assert_eq!(
        t.escrow.try_claim_milestone_after_review(&id, &0, &None),
        Err(Ok(PaidmarkError::MilestonePendingReview))
    );

    // The window passes without a dispute: anyone can claim, no auth needed.
    t.env.ledger().set_timestamp(NOW + DAY + REVIEW_WINDOW_SECS);
    t.env.set_auths(&[]);
    let receipt = t.escrow.claim_milestone_after_review(&id, &0, &None);
    assert!(t.env.auths().is_empty());
    assert_eq!(receipt.payout_amount, funded / 2);
    let paid: i128 = receipt.payouts.iter().map(|p| p.amount).sum();
    assert_eq!(paid, receipt.payout_amount);
    assert_eq!(
        t.bal(&t.contractor) + t.bal(&t.tax) + t.bal(&t.ops),
        receipt.payout_amount
    );
    let review = t.escrow.get_milestone_review(&id);
    assert!(review.get_unchecked(0).released);
    assert_eq!(review.get_unchecked(0).delivered_at, 0);

    // The undelivered milestone 1 still goes back to the payer on expiry,
    // and 0 stroops stay behind.
    let refunded = t.escrow.refund_expired(&id);
    assert_eq!(refunded, funded - receipt.payout_amount);
    assert_eq!(t.bal(&t.payer), start - receipt.payout_amount);
    assert_eq!(t.bal(&t.escrow.address), 0);
    assert_eq!(t.escrow.tracked_balance(&t.xlm), 0);
    assert_eq!(PaidmarkError::MilestonePendingReview as u32, 29);
}

#[test]
fn claim_of_last_milestone_completes_invoice_with_zero_dust() {
    let t = T::new();
    let id = t.create_with(None, &[3_333, 3_333, 3_334], AMOUNT_E7);
    let amount = t.quoted(id) + 7;
    t.escrow
        .deposit_for_invoice(&t.payer, t.muxed(id), &amount, &symbol_short!("XLM"));
    t.escrow.release_milestone(&id, &0, &None);
    t.escrow.release_milestone(&id, &1, &None);
    t.escrow
        .mark_milestone_delivered(&id, &2, &t.file(1), &None);
    t.env.ledger().set_timestamp(NOW + REVIEW_WINDOW_SECS);
    t.escrow.claim_milestone_after_review(&id, &2, &None);
    let inv = t.escrow.get_invoice(&id);
    assert_eq!(inv.status, InvoiceStatus::Completed);
    assert_eq!(inv.released_amount, amount);
    assert_eq!(t.bal(&t.escrow.address), 0);
    assert_eq!(t.bal(&t.contractor) + t.bal(&t.tax) + t.bal(&t.ops), amount);
}

#[test]
fn dispute_blocks_claim_and_refund_until_arbiter_releases_to_contractor() {
    let t = T::new();
    let id = t.create(None);
    let funded = t.fund(id);
    t.escrow
        .mark_milestone_delivered(&id, &0, &t.file(1), &None);
    t.env.ledger().set_timestamp(NOW + DAY);
    t.escrow.dispute_milestone(&id, &0);
    let auths = t.env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, t.payer);
    assert!(t.escrow.get_milestone_review(&id).get_unchecked(0).disputed);

    // Auto-claim is paused, and so is the refund.
    t.env.ledger().set_timestamp(NOW + 10 * DAY);
    assert_eq!(
        t.escrow.try_claim_milestone_after_review(&id, &0, &None),
        Err(Ok(PaidmarkError::MilestoneDisputed))
    );
    assert_eq!(
        t.escrow.try_refund_expired(&id),
        Err(Ok(PaidmarkError::MilestoneDisputed))
    );
    assert_eq!(
        t.escrow.try_dispute_milestone(&id, &0),
        Err(Ok(PaidmarkError::MilestoneDisputed))
    );
    assert_eq!(PaidmarkError::MilestoneDisputed as u32, 30);

    // Only the arbiter resolves.
    let invoke = MockAuthInvoke {
        contract: &t.escrow.address,
        fn_name: "resolve_dispute",
        args: (id, 0u32, true).into_val(&t.env),
        sub_invokes: &[],
    };
    for who in [&t.payer, &t.contractor, &t.creator] {
        t.env.mock_auths(&[MockAuth {
            address: who,
            invoke: &invoke,
        }]);
        assert!(matches!(
            t.escrow.try_resolve_dispute(&id, &0, &true),
            Err(Err(_))
        ));
    }
    t.env.mock_all_auths();
    let receipt = t.escrow.resolve_dispute(&id, &0, &true).unwrap();
    let auths = t.env.auths();
    assert_eq!(auths[0].0, t.arbiter);
    assert_eq!(receipt.payout_amount, funded / 2);
    assert_eq!(
        t.bal(&t.contractor) + t.bal(&t.tax) + t.bal(&t.ops),
        funded / 2
    );
    let review = t.escrow.get_milestone_review(&id).get_unchecked(0);
    assert!(review.released);
    assert!(!review.disputed);
    // Resolving again is not possible.
    assert_eq!(
        t.escrow.try_resolve_dispute(&id, &0, &true),
        Err(Ok(PaidmarkError::MilestoneAlreadyReleased))
    );
}

fn create_with_arbiter(
    t: &T,
    payer: &Option<Address>,
    arbiter: &Address,
) -> Result<u64, PaidmarkError> {
    t.escrow
        .try_create_invoice(
            &t.creator,
            payer,
            &String::from_str(&t.env, "Own arbiter"),
            &symbol_short!("EUR"),
            &AMOUNT_E7,
            &t.xlm,
            &symbol_short!("XLM"),
            &Vec::new(&t.env),
            &150,
            &(NOW + 7 * DAY),
            &t.milestones(&[10_000]),
            &t.splits(),
            &t.terms(Some(arbiter.clone())),
            &no_dates(),
            &None,
        )
        .map(|ok| ok.unwrap())
        .map_err(|e| e.unwrap())
}

#[test]
fn an_invoice_can_name_its_own_arbiter_and_only_that_one_decides() {
    let t = T::new();
    let chosen = Address::generate(&t.env);
    let id = create_with_arbiter(&t, &None, &chosen).unwrap();
    assert_eq!(t.escrow.get_invoice(&id).arbiter, Some(chosen.clone()));
    let funded = t.fund(id);
    t.escrow
        .mark_milestone_delivered(&id, &0, &t.file(1), &None);
    t.escrow.dispute_milestone(&id, &0);

    let invoke = MockAuthInvoke {
        contract: &t.escrow.address,
        fn_name: "resolve_dispute",
        args: (id, 0u32, false).into_val(&t.env),
        sub_invokes: &[],
    };
    // Not even the arbiter of the escrow, whose key is on the server.
    for who in [&t.arbiter, &t.payer, &t.creator] {
        t.env.mock_auths(&[MockAuth {
            address: who,
            invoke: &invoke,
        }]);
        assert!(matches!(
            t.escrow.try_resolve_dispute(&id, &0, &false),
            Err(Err(_))
        ));
    }
    t.env.mock_auths(&[MockAuth {
        address: &chosen,
        invoke: &invoke,
    }]);
    t.escrow.resolve_dispute(&id, &0, &false);
    assert_eq!(t.escrow.get_invoice(&id).refunded_amount, funded);
}

#[test]
fn nobody_can_be_the_arbiter_of_an_invoice_they_gain_from() {
    let t = T::new();
    for party in [&t.creator, &t.contractor, &t.tax] {
        assert_eq!(
            create_with_arbiter(&t, &None, party),
            Err(PaidmarkError::Unauthorized)
        );
    }
    assert_eq!(
        create_with_arbiter(&t, &Some(t.payer.clone()), &t.payer),
        Err(PaidmarkError::Unauthorized)
    );
    // An arbiter who pays an open invoice would decide about their own refund.
    let id = create_with_arbiter(&t, &None, &t.payer).unwrap();
    let amount = t.quoted(id);
    assert_eq!(
        t.escrow
            .try_deposit_for_invoice(&t.payer, t.muxed(id), &amount, &symbol_short!("XLM")),
        Err(Ok(PaidmarkError::Unauthorized))
    );
}

#[test]
fn payer_who_wins_a_dispute_gets_the_money_back_at_once() {
    let t = T::new();
    let id = t.create_with(None, &[3_000, 3_000, 4_000], AMOUNT_E7);
    let start = t.bal(&t.payer);
    let funded = t.fund(id);
    let paid = t.escrow.release_milestone(&id, &0, &None).payout_amount;
    t.escrow
        .mark_milestone_delivered(&id, &1, &t.file(7), &None);
    t.escrow.dispute_milestone(&id, &1);
    assert_eq!(t.escrow.resolve_dispute(&id, &1, &false), None);

    // Long before expiry, without the creator: every unpaid stroop is back.
    let inv = t.escrow.get_invoice(&id);
    assert_eq!(inv.status, InvoiceStatus::Refunded);
    assert_eq!(inv.refunded_amount, funded - paid);
    assert_eq!(t.bal(&t.payer), start - paid);
    assert_eq!(t.bal(&t.contractor) + t.bal(&t.tax) + t.bal(&t.ops), paid);
    assert_eq!(t.bal(&t.escrow.address), 0);
    assert_eq!(t.escrow.tracked_balance(&t.xlm), 0);

    // The review is closed, and what was delivered stays on record.
    let review = t.escrow.get_milestone_review(&id).get_unchecked(1);
    assert!(!review.disputed && !review.released);
    assert_eq!(review.delivered_at, 0);
    assert_eq!(review.file_hash, Some(t.file(7)));
    // Nothing can be delivered, claimed or resolved afterwards.
    assert_eq!(
        t.escrow
            .try_mark_milestone_delivered(&id, &2, &t.file(1), &None),
        Err(Ok(PaidmarkError::InvalidInvoiceState))
    );
    assert_eq!(
        t.escrow.try_claim_milestone_after_review(&id, &1, &None),
        Err(Ok(PaidmarkError::InvalidInvoiceState))
    );
    assert_eq!(
        t.escrow.try_resolve_dispute(&id, &1, &false),
        Err(Ok(PaidmarkError::InvalidInvoiceState))
    );
}

#[test]
fn only_one_milestone_is_under_review_at_a_time() {
    let t = T::new();
    let id = t.create(None);
    t.fund(id);
    t.escrow
        .mark_milestone_delivered(&id, &0, &t.file(1), &None);
    let second = |t: &T| {
        t.escrow
            .try_mark_milestone_delivered(&id, &1, &t.file(2), &None)
    };
    let pending = Err(Ok(PaidmarkError::MilestonePendingReview));
    assert_eq!(second(&t), pending);
    t.escrow.dispute_milestone(&id, &0);
    assert_eq!(second(&t), pending);
    t.escrow.resolve_dispute(&id, &0, &true);
    assert_eq!(second(&t), Ok(Ok(NOW + REVIEW_WINDOW_SECS)));
}

#[test]
fn delivery_commits_to_one_file() {
    let t = T::new();
    let id = t.create(None);
    t.fund(id);
    let hash = |t: &T| {
        t.escrow
            .get_milestone_review(&id)
            .get_unchecked(0)
            .file_hash
    };
    assert_eq!(hash(&t), None);
    assert_eq!(
        t.escrow
            .try_mark_milestone_delivered(&id, &0, &t.file(0), &None),
        Err(Ok(PaidmarkError::MissingDeliveryHash))
    );
    assert_eq!(PaidmarkError::MissingDeliveryHash as u32, 35);
    t.escrow
        .mark_milestone_delivered(&id, &0, &t.file(9), &None);
    assert_eq!(hash(&t), Some(t.file(9)));
    // It cannot be swapped while the payer decides, and it survives the payout.
    assert_eq!(
        t.escrow
            .try_mark_milestone_delivered(&id, &0, &t.file(8), &None),
        Err(Ok(PaidmarkError::MilestonePendingReview))
    );
    t.escrow.release_milestone(&id, &0, &None);
    assert_eq!(hash(&t), Some(t.file(9)));
}

#[test]
fn eur_invoice_is_paid_one_to_one_in_eurc_without_any_oracle() {
    let t = T::new();
    let eurc = t
        .env
        .register_stellar_asset_contract_v2(Address::generate(&t.env))
        .address();
    let symbol = symbol_short!("EURC");
    t.escrow.set_pay_token(&symbol, &eurc);
    StellarAssetClient::new(&t.env, &eurc).mint(&t.payer, &AMOUNT_E7);
    // Every price source is gone.
    t.oracle.remove_price(&symbol_short!("XLM"));
    t.oracle.remove_price(&symbol_short!("USDC"));
    t.fiat.remove_price(&symbol_short!("EUR"));
    let id = t.escrow.create_invoice(
        &t.creator,
        &None,
        &String::from_str(&t.env, "Euro invoice"),
        &symbol_short!("EUR"),
        &AMOUNT_E7,
        &eurc,
        &symbol,
        &Vec::new(&t.env),
        &150,
        &(NOW + 7 * DAY),
        &t.milestones(&[5_000, 5_000]),
        &t.splits(),
        &t.terms(Some(t.arbiter.clone())),
        &no_dates(),
        &None,
    );
    assert_eq!(t.quoted(id), AMOUNT_E7);
    t.escrow
        .deposit_for_invoice(&t.payer, t.muxed(id), &AMOUNT_E7, &symbol);
    t.escrow.release_milestone(&id, &0, &None);
    t.escrow.release_milestone(&id, &1, &None);
    let token = soroban_sdk::token::Client::new(&t.env, &eurc);
    assert_eq!(token.balance(&t.contractor), AMOUNT_E7 * 80 / 100);
    assert_eq!(token.balance(&t.tax), AMOUNT_E7 * 15 / 100);
    assert_eq!(token.balance(&t.ops), AMOUNT_E7 * 5 / 100);
    assert_eq!(token.balance(&t.escrow.address), 0);
    assert_eq!(t.escrow.get_invoice(&id).locked_fx_rate_e7, 10_000_000);
}

#[test]
fn a_dispute_nobody_decides_ends_by_the_split_the_invoice_names() {
    let t = T::new();
    let id = t.create(None);
    let start = t.bal(&t.payer);
    let funded = t.fund(id);

    // Day 1: delivered. Day 2: the payer disputes. The arbiter then vanishes.
    t.env.ledger().set_timestamp(NOW + DAY);
    t.escrow
        .mark_milestone_delivered(&id, &0, &t.file(1), &None);
    let disputed_at = NOW + 2 * DAY;
    t.env.ledger().set_timestamp(disputed_at);
    t.escrow.dispute_milestone(&id, &0);
    let timeout = disputed_at + DECISION_SECS;

    // Expiry (day 7) has passed, but there is still time to decide.
    t.env.ledger().set_timestamp(timeout - 1);
    for blocked in [
        t.escrow.try_refund_expired(&id),
        t.escrow.try_cancel_invoice(&id),
    ] {
        assert_eq!(blocked, Err(Ok(PaidmarkError::MilestoneDisputed)));
    }
    assert_eq!(
        t.escrow.try_settle_lapsed_dispute(&id),
        Err(Ok(PaidmarkError::InvalidInvoiceState))
    );

    // From the deadline on anyone may end it, with no auth at all, and waiting
    // for the refund gives the payer nothing the split does not.
    t.env.ledger().set_timestamp(timeout);
    assert_eq!(
        t.escrow.try_claim_milestone_after_review(&id, &0, &None),
        Err(Ok(PaidmarkError::MilestoneDisputed))
    );
    t.env.set_auths(&[]);
    let half = funded / 2;
    let to_contractor = half / 2;
    let refunded = t.escrow.refund_expired(&id);
    assert!(t.env.auths().is_empty());
    assert_eq!(refunded, funded - to_contractor);
    assert_eq!(t.bal(&t.payer), start - to_contractor);
    assert_eq!(
        t.bal(&t.contractor) + t.bal(&t.tax) + t.bal(&t.ops),
        to_contractor
    );
    assert_eq!(t.bal(&t.escrow.address), 0);
    assert_eq!(t.escrow.tracked_balance(&t.xlm), 0);
    let inv = t.escrow.get_invoice(&id);
    assert_eq!(inv.status, InvoiceStatus::Refunded);
    assert_eq!(
        (inv.released_amount, inv.refunded_amount),
        (to_contractor, refunded)
    );
    assert_eq!(t.escrow.get_receipts(&id).len(), 1);
}

#[test]
fn a_lapsed_dispute_ends_one_milestone_and_the_work_can_go_on() {
    let t = T::new();
    let id = t.create_with(None, &[3_000, 3_000, 4_000], AMOUNT_E7);
    let start = t.bal(&t.payer);
    let funded = t.fund(id);
    t.escrow
        .mark_milestone_delivered(&id, &1, &t.file(1), &None);
    t.escrow.dispute_milestone(&id, &1);
    t.env.ledger().set_timestamp(NOW + DECISION_SECS);
    t.env.set_auths(&[]);
    let split = t.escrow.settle_lapsed_dispute(&id);
    let whole = funded * 3 / 10;
    assert_eq!(split.payout_amount, whole / 2);
    let inv = t.escrow.get_invoice(&id);
    assert_eq!(inv.status, InvoiceStatus::PartiallyReleased);
    assert_eq!(inv.refunded_amount, whole - whole / 2);

    // The other two are paid as usual, to the last stroop.
    t.env.mock_all_auths();
    t.escrow.release_milestone(&id, &0, &None);
    t.escrow.release_milestone(&id, &2, &None);
    let inv = t.escrow.get_invoice(&id);
    assert_eq!(inv.status, InvoiceStatus::Completed);
    assert_eq!(inv.released_amount + inv.refunded_amount, funded);
    assert_eq!(t.bal(&t.payer), start - inv.released_amount);
    assert_eq!(t.bal(&t.escrow.address), 0);
    assert_eq!(t.escrow.tracked_balance(&t.xlm), 0);
}

#[test]
fn two_sides_end_a_dispute_alone_when_they_name_the_same_split() {
    let t = T::new();
    let id = t.create(None);
    let start = t.bal(&t.payer);
    let funded = t.fund(id);
    t.escrow
        .mark_milestone_delivered(&id, &0, &t.file(1), &None);
    t.escrow.dispute_milestone(&id, &0);

    assert_eq!(
        t.escrow.offer_split(&id, &0, &t.contractor, &Some(9_000)),
        None
    );
    assert_eq!(t.escrow.offer_split(&id, &0, &t.payer, &Some(6_000)), None);
    let review = t.escrow.get_milestone_review(&id).get_unchecked(0);
    assert_eq!(
        (review.payer_offer, review.contractor_offer),
        (Some(6_000), Some(9_000))
    );
    assert_eq!(t.bal(&t.escrow.address), funded);

    // Each signature names its number, so an offer changed in between never
    // settles for something the other side has not signed.
    t.escrow.offer_split(&id, &0, &t.contractor, &Some(7_000));
    assert_eq!(t.escrow.offer_split(&id, &0, &t.payer, &Some(9_000)), None);
    let receipt = t
        .escrow
        .offer_split(&id, &0, &t.payer, &Some(7_000))
        .unwrap();
    let whole = funded / 2;
    assert_eq!(receipt.payout_amount, whole * 7 / 10);
    assert_eq!(t.bal(&t.payer), start - funded + whole - whole * 7 / 10);
    let review = t.escrow.get_milestone_review(&id).get_unchecked(0);
    assert!(review.released && !review.disputed);
    assert_eq!((review.payer_offer, review.contractor_offer), (None, None));
    assert_eq!(
        t.escrow
            .try_offer_split(&id, &0, &t.contractor, &Some(7_000)),
        Err(Ok(PaidmarkError::MilestoneAlreadyReleased))
    );

    // No delivery and no dispute is needed. Nothing to the contractor on every
    // open milestone but one paid before: the invoice still ends as completed.
    t.escrow.offer_split(&id, &1, &t.payer, &Some(0));
    let nothing = t
        .escrow
        .offer_split(&id, &1, &t.contractor, &Some(0))
        .unwrap();
    assert_eq!(nothing.payout_amount, 0);
    let inv = t.escrow.get_invoice(&id);
    assert_eq!(inv.status, InvoiceStatus::Completed);
    assert_eq!(inv.released_amount + inv.refunded_amount, funded);
    assert_eq!(t.bal(&t.escrow.address), 0);
}

#[test]
fn a_split_offer_can_be_taken_back_and_only_the_two_sides_can_make_one() {
    let t = T::new();
    let id = t.create_with(None, &[10_000], AMOUNT_E7);
    assert_eq!(
        t.escrow
            .try_offer_split(&id, &0, &t.contractor, &Some(5_000)),
        Err(Ok(PaidmarkError::InvalidInvoiceState))
    );
    let funded = t.fund(id);
    for stranger in [&t.tax, &t.creator, &t.arbiter] {
        assert_eq!(
            t.escrow.try_offer_split(&id, &0, stranger, &Some(5_000)),
            Err(Ok(PaidmarkError::Unauthorized))
        );
    }
    assert_eq!(
        t.escrow.try_offer_split(&id, &0, &t.payer, &Some(10_001)),
        Err(Ok(PaidmarkError::InvalidSplitBps))
    );
    t.escrow.offer_split(&id, &0, &t.payer, &Some(5_000));
    t.escrow.offer_split(&id, &0, &t.payer, &None);
    assert_eq!(
        t.escrow.offer_split(&id, &0, &t.contractor, &Some(5_000)),
        None
    );
    // Without the payer's signature nothing moves.
    t.env.mock_auths(&[MockAuth {
        address: &t.contractor,
        invoke: &MockAuthInvoke {
            contract: &t.escrow.address,
            fn_name: "offer_split",
            args: (id, 0u32, t.payer.clone(), Some(5_000u32)).into_val(&t.env),
            sub_invokes: &[],
        },
    }]);
    assert!(matches!(
        t.escrow.try_offer_split(&id, &0, &t.payer, &Some(5_000)),
        Err(Err(_))
    ));
    // Everything back by agreement: the invoice is refunded, not completed.
    t.env.mock_all_auths();
    t.escrow.offer_split(&id, &0, &t.contractor, &Some(0));
    t.escrow.offer_split(&id, &0, &t.payer, &Some(0));
    let inv = t.escrow.get_invoice(&id);
    assert_eq!(inv.status, InvoiceStatus::Refunded);
    assert_eq!(inv.refunded_amount, funded);
    assert_eq!(t.escrow.get_stats().refunded_invoices, 1);
}

#[test]
fn an_invoice_without_an_arbiter_leaves_no_key_that_decides() {
    let t = T::new();
    let id = t.escrow.create_invoice(
        &t.creator,
        &None,
        &String::from_str(&t.env, "Just the two of us"),
        &symbol_short!("EUR"),
        &AMOUNT_E7,
        &t.xlm,
        &symbol_short!("XLM"),
        &Vec::new(&t.env),
        &150,
        &(NOW + 7 * DAY),
        &t.milestones(&[10_000]),
        &t.splits(),
        &t.terms(None),
        &no_dates(),
        &None,
    );
    t.fund(id);
    t.escrow
        .mark_milestone_delivered(&id, &0, &t.file(1), &None);
    t.escrow.dispute_milestone(&id, &0);
    // Every address signs here, the reconciler of the escrow included.
    assert_eq!(
        t.escrow.try_resolve_dispute(&id, &0, &true),
        Err(Ok(PaidmarkError::NoArbiter))
    );
    t.env.ledger().set_timestamp(NOW + DECISION_SECS);
    t.escrow.settle_lapsed_dispute(&id);
    assert_eq!(t.escrow.get_invoice(&id).status, InvoiceStatus::Completed);
}

#[test]
fn dispute_terms_have_bounds() {
    let t = T::new();
    let create = |terms: DisputeTerms| {
        t.escrow.try_create_invoice(
            &t.creator,
            &None,
            &String::from_str(&t.env, "Terms"),
            &symbol_short!("EUR"),
            &AMOUNT_E7,
            &t.xlm,
            &symbol_short!("XLM"),
            &Vec::new(&t.env),
            &150,
            &(NOW + 7 * DAY),
            &t.milestones(&[10_000]),
            &t.splits(),
            &terms,
            &no_dates(),
            &None,
        )
    };
    for secs in [
        0,
        crate::MIN_DECISION_SECS - 1,
        crate::MAX_DECISION_SECS + 1,
    ] {
        let terms = DisputeTerms {
            decision_secs: secs,
            ..t.terms(None)
        };
        assert_eq!(create(terms), Err(Ok(PaidmarkError::InvalidExpiry)));
    }
    let terms = DisputeTerms {
        undecided_bps: 10_001,
        ..t.terms(None)
    };
    assert_eq!(create(terms), Err(Ok(PaidmarkError::InvalidSplitBps)));
}

/// A 25 EUR invoice that is paid in EURC or in USDC, as the client likes.
fn create_either(t: &T) -> (u64, Address) {
    let eurc = t
        .env
        .register_stellar_asset_contract_v2(Address::generate(&t.env))
        .address();
    t.escrow.set_pay_token(&symbol_short!("EURC"), &eurc);
    StellarAssetClient::new(&t.env, &eurc).mint(&t.payer, &AMOUNT_E7);
    let id = t.escrow.create_invoice(
        &t.creator,
        &None,
        &String::from_str(&t.env, "Euros or dollars"),
        &symbol_short!("EUR"),
        &AMOUNT_E7,
        &eurc,
        &symbol_short!("EURC"),
        &vec![&t.env, symbol_short!("USDC")],
        &150,
        &(NOW + 7 * DAY),
        &t.milestones(&[5_000, 5_000]),
        &t.splits(),
        &t.terms(None),
        &no_dates(),
        &None,
    );
    (id, eurc)
}

#[test]
fn one_invoice_is_paid_in_the_token_the_client_has() {
    let t = T::new();
    let (eurc_id, eurc) = create_either(&t);
    let usdc = symbol_short!("USDC");
    // 25 EUR * 1.0702 / 0.9997, rounded up.
    let dollars = t.escrow.quote_invoice(&eurc_id, &usdc).pay_amount_stroops;
    assert_eq!(dollars, 267_630_290);
    assert_eq!(
        t.escrow
            .quote_invoice(&eurc_id, &symbol_short!("EURC"))
            .pay_amount_stroops,
        AMOUNT_E7
    );
    // Not in a token the invoice does not name.
    assert_eq!(
        t.escrow.try_deposit_for_invoice(
            &t.payer,
            t.muxed(eurc_id),
            &10_000_000_000,
            &symbol_short!("XLM")
        ),
        Err(Ok(PaidmarkError::PayTokenNotAccepted))
    );
    // Twenty-five dollars are not twenty-five euros.
    assert_eq!(
        t.escrow
            .try_deposit_for_invoice(&t.payer, t.muxed(eurc_id), &AMOUNT_E7, &usdc),
        Err(Ok(PaidmarkError::AmountTooLow))
    );
    t.escrow
        .deposit_for_invoice(&t.payer, t.muxed(eurc_id), &dollars, &usdc);
    let inv = t.escrow.get_invoice(&eurc_id);
    assert_eq!((inv.pay_symbol, inv.pay_token), (usdc, t.usdc.clone()));
    assert_eq!(inv.also_accepts.get_unchecked(0).token, eurc);

    // From here on it is a dollar invoice: splits, agreement and refund.
    let dollar = TokenClient::new(&t.env, &t.usdc);
    t.escrow.release_milestone(&eurc_id, &0, &None);
    assert_eq!(dollar.balance(&t.contractor), dollars / 2 * 80 / 100);
    t.escrow.cancel_invoice(&eurc_id);
    assert_eq!(dollar.balance(&t.escrow.address), 0);
    assert_eq!(t.escrow.tracked_balance(&t.usdc), 0);
    assert_eq!(t.escrow.tracked_balance(&eurc), 0);
}

#[test]
fn one_deposit_address_takes_every_token_the_invoice_accepts() {
    let t = T::new();
    let (id, eurc) = create_either(&t);
    let (eur, usd) = (symbol_short!("EURC"), symbol_short!("USDC"));
    let box_addr = t.escrow.deposit_box(&id, &t.payer);
    let dollars = t.escrow.quote_invoice(&id, &usd).pay_amount_stroops;
    TokenClient::new(&t.env, &t.usdc).transfer(&t.payer, &box_addr, &dollars);
    // While the invoice can be paid with it, only the payer may pull it out.
    t.env.set_auths(&[]);
    assert!(matches!(
        t.escrow.try_refund_box(&id, &t.payer, &t.usdc),
        Err(Err(_))
    ));
    assert_eq!(
        t.escrow.try_fund_from_box(&id, &t.payer, &eur),
        Err(Ok(PaidmarkError::AmountTooLow))
    );
    t.escrow.fund_from_box(&id, &t.payer, &usd);
    assert_eq!(t.escrow.get_invoice(&id).funded_amount, dollars);
    // The other token that arrives afterwards goes back.
    t.env.mock_all_auths();
    TokenClient::new(&t.env, &eurc).transfer(&t.payer, &box_addr, &AMOUNT_E7);
    t.env.set_auths(&[]);
    assert_eq!(t.escrow.refund_box(&id, &t.payer, &eurc), AMOUNT_E7);
}

#[test]
fn euros_paid_in_euros_have_no_slippage_tolerance() {
    let t = T::new();
    let (id, eurc) = create_either(&t);
    let box_addr = t.escrow.deposit_box(&id, &t.payer);
    let eur = symbol_short!("EURC");
    let token = TokenClient::new(&t.env, &eurc);
    token.transfer(&t.payer, &box_addr, &(AMOUNT_E7 - 1));
    assert_eq!(
        t.escrow.try_fund_from_box(&id, &t.payer, &eur),
        Err(Ok(PaidmarkError::AmountTooLow))
    );
    token.transfer(&t.payer, &box_addr, &1);
    t.escrow.fund_from_box(&id, &t.payer, &eur);
}

#[test]
fn accepted_tokens_are_known_different_and_requoted_together() {
    let t = T::new();
    let create = |others: Vec<Symbol>| {
        t.escrow
            .try_create_invoice(
                &t.creator,
                &None,
                &String::from_str(&t.env, "Several"),
                &symbol_short!("EUR"),
                &AMOUNT_E7,
                &t.usdc,
                &symbol_short!("USDC"),
                &others,
                &150,
                &(NOW + 7 * DAY),
                &t.milestones(&[10_000]),
                &t.splits(),
                &t.terms(None),
                &no_dates(),
                &None,
            )
            .map(|ok| ok.unwrap())
            .map_err(|e| e.unwrap())
    };
    let xlm = symbol_short!("XLM");
    for bad in [
        vec![&t.env, symbol_short!("USDC")],
        vec![&t.env, xlm.clone(), xlm.clone()],
        vec![&t.env, xlm.clone(), xlm.clone(), xlm.clone(), xlm.clone()],
    ] {
        assert_eq!(create(bad), Err(PaidmarkError::PayTokenNotAccepted));
    }
    assert_eq!(
        create(vec![&t.env, symbol_short!("DOGE")]),
        Err(PaidmarkError::WrongContractAddress)
    );
    let id = create(vec![&t.env, xlm.clone()]).unwrap();
    // 5% off: too far for the creation quote, until the creator renews both.
    t.set_xlm(3_150, NOW);
    let live = t.escrow.quote_invoice(&id, &xlm).pay_amount_stroops;
    let pay = || {
        t.escrow
            .try_deposit_for_invoice(&t.payer, t.muxed(id), &live, &xlm)
    };
    assert_eq!(pay(), Err(Ok(PaidmarkError::SlippageExceeded)));
    t.escrow.requote_invoice(&id);
    assert!(pay().is_ok());
}

#[test]
fn milestone_review_reports_dispute_timestamp_and_arbiter_timeout() {
    let t = T::new();
    let id = t.create(None);
    t.fund(id);
    let fresh = t.escrow.get_milestone_review(&id).get_unchecked(0);
    assert_eq!((fresh.disputed_at, fresh.dispute_timeout_at), (0, 0));

    t.env.ledger().set_timestamp(NOW + DAY);
    t.escrow
        .mark_milestone_delivered(&id, &0, &t.file(1), &None);
    let delivered = t.escrow.get_milestone_review(&id).get_unchecked(0);
    assert_eq!(delivered.delivered_at, NOW + DAY);
    assert!(!delivered.disputed);
    assert_eq!(
        (delivered.disputed_at, delivered.dispute_timeout_at),
        (0, 0)
    );

    t.env.ledger().set_timestamp(NOW + 3 * DAY);
    t.escrow.dispute_milestone(&id, &0);
    let review = t.escrow.get_milestone_review(&id);
    let r0 = review.get_unchecked(0);
    assert!(r0.disputed);
    assert_eq!(r0.delivered_at, NOW + DAY);
    assert_eq!(r0.review_ends_at, NOW + DAY + REVIEW_WINDOW_SECS);
    assert_eq!(r0.disputed_at, NOW + 3 * DAY);
    assert_eq!(r0.dispute_timeout_at, NOW + 3 * DAY + DECISION_SECS);
    // The other milestone is untouched.
    let r1 = review.get_unchecked(1);
    assert!(!r1.disputed);
    assert_eq!((r1.disputed_at, r1.dispute_timeout_at), (0, 0));

    // Resolving clears the dispute timestamps with the other review flags.
    t.escrow.resolve_dispute(&id, &0, &false);
    let cleared = t.escrow.get_milestone_review(&id).get_unchecked(0);
    assert!(!cleared.disputed);
    assert_eq!(cleared.delivered_at, 0);
    assert_eq!((cleared.disputed_at, cleared.dispute_timeout_at), (0, 0));
}

#[test]
fn review_entry_points_validate_roles_state_and_window() {
    let t = T::new();
    let id = t.create(None);
    // Draft invoices cannot be delivered.
    assert_eq!(
        t.escrow
            .try_mark_milestone_delivered(&id, &0, &t.file(1), &None),
        Err(Ok(PaidmarkError::InvalidInvoiceState))
    );
    t.fund(id);
    assert_eq!(
        t.escrow
            .try_mark_milestone_delivered(&id, &5, &t.file(1), &None),
        Err(Ok(PaidmarkError::InvalidMilestoneIndex))
    );
    // Nothing delivered yet.
    assert_eq!(
        t.escrow.try_dispute_milestone(&id, &0),
        Err(Ok(PaidmarkError::MilestoneNotDelivered))
    );
    assert_eq!(
        t.escrow.try_claim_milestone_after_review(&id, &0, &None),
        Err(Ok(PaidmarkError::MilestoneNotDelivered))
    );
    assert_eq!(PaidmarkError::MilestoneNotDelivered as u32, 31);
    // A non-disputed milestone cannot be resolved.
    assert_eq!(
        t.escrow.try_resolve_dispute(&id, &0, &true),
        Err(Ok(PaidmarkError::InvalidInvoiceState))
    );

    // Only the lead contractor can mark delivery, only the payer can dispute.
    let mallory = Address::generate(&t.env);
    let mark = MockAuthInvoke {
        contract: &t.escrow.address,
        fn_name: "mark_milestone_delivered",
        args: (id, 0u32, t.file(1), None::<BytesN<32>>).into_val(&t.env),
        sub_invokes: &[],
    };
    for who in [&mallory, &t.payer, &t.tax] {
        t.env.mock_auths(&[MockAuth {
            address: who,
            invoke: &mark,
        }]);
        assert!(matches!(
            t.escrow
                .try_mark_milestone_delivered(&id, &0, &t.file(1), &None),
            Err(Err(_))
        ));
    }
    t.env.mock_auths(&[MockAuth {
        address: &t.contractor,
        invoke: &mark,
    }]);
    t.escrow
        .mark_milestone_delivered(&id, &0, &t.file(1), &None);
    t.env.mock_all_auths();
    assert_eq!(
        t.escrow
            .try_mark_milestone_delivered(&id, &0, &t.file(1), &None),
        Err(Ok(PaidmarkError::MilestonePendingReview))
    );
    let dispute = milestone_invoke(&t, "dispute_milestone", id, 0);
    for who in [&mallory, &t.contractor, &t.creator] {
        t.env.mock_auths(&[MockAuth {
            address: who,
            invoke: &dispute,
        }]);
        assert!(matches!(
            t.escrow.try_dispute_milestone(&id, &0),
            Err(Err(_))
        ));
    }

    // The dispute window closes with the review window.
    t.env.mock_all_auths();
    t.env.ledger().set_timestamp(NOW + REVIEW_WINDOW_SECS);
    assert_eq!(
        t.escrow.try_dispute_milestone(&id, &0),
        Err(Ok(PaidmarkError::ReviewWindowClosed))
    );
    assert_eq!(PaidmarkError::ReviewWindowClosed as u32, 32);

    // Delivery cannot be marked after expiry, so a contractor cannot block a
    // refund that is already due.
    t.env.ledger().set_timestamp(NOW);
    let other = t.create(None);
    t.fund(other);
    t.env.ledger().set_timestamp(NOW + 7 * DAY + 1);
    assert_eq!(
        t.escrow
            .try_mark_milestone_delivered(&other, &0, &t.file(1), &None),
        Err(Ok(PaidmarkError::InvalidInvoiceState))
    );
    assert!(t.escrow.try_refund_expired(&other).is_ok());
}

#[test]
fn payer_can_still_release_a_delivered_or_disputed_milestone_early() {
    let t = T::new();
    let id = t.create(None);
    t.fund(id);
    t.escrow
        .mark_milestone_delivered(&id, &0, &t.file(1), &None);
    t.escrow.release_milestone(&id, &0, &None);
    t.escrow
        .mark_milestone_delivered(&id, &1, &t.file(1), &None);
    t.escrow.dispute_milestone(&id, &1);
    t.escrow.release_milestone(&id, &1, &None);
    assert_eq!(t.escrow.get_invoice(&id).status, InvoiceStatus::Completed);
    let review = t.escrow.get_milestone_review(&id);
    for r in review.iter() {
        assert!(r.released);
        assert!(!r.disputed);
        assert_eq!(r.delivered_at, 0);
    }
    assert_eq!(t.bal(&t.escrow.address), 0);
}

#[test]
fn usdc_invoice_settles_in_usdc() {
    let t = T::new();
    let id = t.escrow.create_invoice(
        &t.creator,
        &None,
        &String::from_str(&t.env, "USD retainer"),
        &symbol_short!("USDC"),
        &1_000_000_000,
        &t.usdc,
        &symbol_short!("USDC"),
        &Vec::new(&t.env),
        &150,
        &(NOW + DAY),
        &t.milestones(&[10_000]),
        &t.splits(),
        &t.terms(Some(t.arbiter.clone())),
        &no_dates(),
        &None,
    );
    assert_eq!(t.quoted(id), 1_000_000_000);
    t.escrow.deposit_for_invoice(
        &t.payer,
        t.muxed(id),
        &1_000_000_000,
        &symbol_short!("USDC"),
    );
    t.escrow.release_milestone(&id, &0, &None);
    let c = TokenClient::new(&t.env, &t.usdc).balance(&t.contractor);
    assert_eq!(c, 800_000_000);
}

fn auth_payload(
    env: &Env,
    nonce: i64,
    expiration: u32,
    inv: &SorobanAuthorizedInvocation,
) -> [u8; 32] {
    let preimage = HashIdPreimage::SorobanAuthorization(HashIdPreimageSorobanAuthorization {
        network_id: env.ledger().network_id().to_array().into(),
        nonce,
        signature_expiration_ledger: expiration,
        invocation: inv.clone(),
    });
    let bytes = preimage.to_xdr(Limits::none()).unwrap();
    env.crypto()
        .sha256(&Bytes::from_slice(env, &bytes))
        .to_array()
}

fn to_sc<V: IntoVal<Env, Val>>(env: &Env, v: V) -> ScVal {
    let val: Val = v.into_val(env);
    ScVal::try_from_val(env, &val).unwrap()
}

#[test]
fn passkey_payer_releases_with_real_webauthn_signature() {
    let t = T::new();
    let pk = SoftPasskey::from_seed(21);
    let account = t.env.register(
        PasskeyAccount,
        (
            pk.credential_id(&t.env),
            pk.public_key(&t.env),
            None::<Address>,
            None::<BytesN<32>>,
        ),
    );
    StellarAssetClient::new(&t.env, &t.xlm).mint(&account, &10_000_000_000);
    let id = t.create(Some(account.clone()));
    let amount = t.quoted(id);
    t.escrow
        .deposit_for_invoice(&account, t.muxed(id), &amount, &symbol_short!("XLM"));

    let account_sc: ScAddress = account.clone().into();
    let inv = SorobanAuthorizedInvocation {
        function: SorobanAuthorizedFunction::ContractFn(InvokeContractArgs {
            contract_address: t.escrow.address.clone().into(),
            function_name: StringM::try_from("release_milestone").unwrap().into(),
            args: std::vec![to_sc(&t.env, id), to_sc(&t.env, 0u32)]
                .try_into()
                .unwrap(),
        }),
        sub_invocations: VecM::default(),
    };
    let payload = auth_payload(&t.env, 99, 10_000, &inv);
    let sig = Some(pk.sign(&t.env, &payload));
    t.env.set_auths(&[SorobanAuthorizationEntry {
        credentials: SorobanCredentials::Address(SorobanAddressCredentials {
            address: account_sc,
            nonce: 99,
            signature_expiration_ledger: 10_000,
            signature: to_sc(&t.env, sig),
        }),
        root_invocation: inv,
    }]);
    let receipt = t.escrow.release_milestone(&id, &0, &None);
    assert_eq!(receipt.payout_amount, amount / 2);
    assert_eq!(
        PasskeyAccountClient::new(&t.env, &account)
            .get_signer()
            .auth_count,
        1
    );
    // The same signed entry cannot be replayed for the second milestone.
    assert!(t.escrow.try_release_milestone(&id, &1, &None).is_err());
}

#[test]
fn pay_token_registration_requires_admin() {
    let t = T::new();
    let token = Address::generate(&t.env);
    t.escrow.set_pay_token(&Symbol::new(&t.env, "EURC"), &token);
    assert_eq!(t.escrow.get_pay_token(&symbol_short!("EURC")), Some(token));
    t.env.set_auths(&[]);
    assert!(t
        .escrow
        .try_set_pay_token(&symbol_short!("EURC"), &t.xlm)
        .is_err());
}

/* ---------------- tolerance, refunds, requote ---------------- */

/// Authorization by one address for
/// `refund_unallocated_deposit(token, recipient, amount, tx_ref)`.
fn refund_unallocated_invoke<'a>(
    t: &'a T,
    recipient: &Address,
    amount: i128,
    tx_ref: &BytesN<32>,
) -> MockAuthInvoke<'a> {
    MockAuthInvoke {
        contract: &t.escrow.address,
        fn_name: "refund_unallocated_deposit",
        args: (t.xlm.clone(), recipient.clone(), amount, tx_ref.clone()).into_val(&t.env),
        sub_invokes: &[],
    }
}

/// Test A: the customer sends exactly the quote shown at creation, then XLM
/// falls 0.5% (the live quote rises about 0.5%) before the arbiter
/// reconciles. Inside the 150 bps guard the deposit is locked as sent.
#[test]
fn reconcile_accepts_exact_creation_quote_after_half_percent_fx_tick() {
    let t = T::new();
    let id = t.create(Some(t.payer.clone()));
    let sent = t.quoted(id);
    t.send_direct(&t.payer, id, sent);
    t.set_xlm(2_985, NOW);
    let live = t
        .escrow
        .quote_invoice(&id, &symbol_short!("XLM"))
        .pay_amount_stroops;
    assert!(live > sent, "the live quote must now exceed the deposit");
    // 0.5025% short of the live quote, well inside 150 bps.
    assert!((live - sent) * 10_000 <= live * 60);
    let inv = t.escrow.reconcile_direct_muxed_deposit(
        &id,
        &t.payer,
        &symbol_short!("XLM"),
        &t.tx_ref(0xA0),
    );
    assert_eq!(inv.status, InvoiceStatus::Funded);
    assert_eq!(inv.funded_amount, sent);
    assert_eq!(inv.funding_method, FundingMethod::DirectReconcile);
    assert_eq!(t.escrow.tracked_balance(&t.xlm), sent);
    assert_eq!(t.escrow.unallocated_balance(&t.xlm), 0);
    // Releases still pay out the full deposit with 0 dust.
    t.escrow.release_milestone(&id, &0, &None);
    t.escrow.release_milestone(&id, &1, &None);
    assert_eq!(t.bal(&t.escrow.address), 0);
    assert_eq!(t.bal(&t.contractor) + t.bal(&t.tax) + t.bal(&t.ops), sent);
}

#[test]
fn reconcile_still_rejects_a_deposit_below_the_slippage_floor() {
    let t = T::new();
    let id = t.create(Some(t.payer.clone()));
    let quoted = t.quoted(id);
    // 2% short of the quote: outside the 150 bps tolerance.
    t.send_direct(&t.payer, id, quoted * 98 / 100);
    assert_eq!(
        t.escrow.try_reconcile_direct_muxed_deposit(
            &id,
            &t.payer,
            &symbol_short!("XLM"),
            &t.tx_ref(0xA1)
        ),
        Err(Ok(PaidmarkError::AmountTooLow))
    );
    assert_eq!(t.escrow.get_invoice(&id).status, InvoiceStatus::Draft);
}

/// Test B, large FX move: the customer sent the exact creation quote, XLM
/// fell 5% so the invoice cannot be reconciled any more. The arbiter refunds
/// 100% of the stranded deposit to the verified sender, the tx_ref cannot be
/// replayed, and a funded invoice in the same escrow is untouched.
#[test]
fn stranded_deposit_after_large_fx_move_is_refunded_and_funded_invoices_stay_intact() {
    let t = T::new();
    // An unrelated invoice that is already funded and locked.
    let locked = t.create(None);
    let locked_amount = t.fund(locked);

    let customer = Address::generate(&t.env);
    StellarAssetClient::new(&t.env, &t.xlm).mint(&customer, &10_000_000_000);
    let id = t.create(Some(customer.clone()));
    let sent = t.quoted(id);
    t.send_direct(&customer, id, sent);
    t.set_xlm(2_850, NOW);
    let transfer = t.tx_ref(0xB0);
    assert_eq!(
        t.escrow.try_reconcile_direct_muxed_deposit(
            &id,
            &customer,
            &symbol_short!("XLM"),
            &transfer
        ),
        Err(Ok(PaidmarkError::SlippageExceeded))
    );
    assert_eq!(t.escrow.unallocated_balance(&t.xlm), sent);

    // More than the unallocated balance would dip into invoice `locked`.
    assert_eq!(
        t.escrow
            .try_refund_unallocated_deposit(&t.xlm, &customer, &(sent + 1), &transfer),
        Err(Ok(PaidmarkError::InsufficientUnallocated))
    );
    assert_eq!(
        t.escrow
            .try_refund_unallocated_deposit(&t.xlm, &customer, &0, &transfer),
        Err(Ok(PaidmarkError::AmountTooLow))
    );

    let refunded = t
        .escrow
        .refund_unallocated_deposit(&t.xlm, &customer, &sent, &transfer);
    let auths = t.env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, t.arbiter);
    assert_eq!(refunded, sent);
    assert_eq!(t.bal(&customer), 10_000_000_000);
    assert_eq!(t.escrow.unallocated_balance(&t.xlm), 0);
    assert_eq!(
        t.escrow.get_reconciled_tx(&transfer),
        Some(REFUNDED_TX_MARKER)
    );

    // Replay fails with TxAlreadyReconciled (#28), for a refund and for a reconcile.
    assert_eq!(
        t.escrow
            .try_refund_unallocated_deposit(&t.xlm, &customer, &1, &transfer),
        Err(Ok(PaidmarkError::TxAlreadyReconciled))
    );
    assert_eq!(
        t.escrow.try_reconcile_direct_muxed_deposit(
            &id,
            &customer,
            &symbol_short!("XLM"),
            &transfer
        ),
        Err(Ok(PaidmarkError::TxAlreadyReconciled))
    );

    // Invoice `locked` keeps every stroop and still releases in full.
    assert_eq!(t.escrow.tracked_balance(&t.xlm), locked_amount);
    assert_eq!(t.bal(&t.escrow.address), locked_amount);
    t.escrow.release_milestone(&locked, &0, &None);
    t.escrow.release_milestone(&locked, &1, &None);
    assert_eq!(t.bal(&t.escrow.address), 0);
}

/// Test B, late partial payment: half the quote arrives after expiry.
/// `refund_expired` has nothing to return (the invoice was never funded),
/// so before this fix the deposit was trapped; now the arbiter returns it.
#[test]
fn late_partial_deposit_after_expiry_is_refunded_in_full() {
    let t = T::new();
    let id = t.create(Some(t.payer.clone()));
    let start = t.bal(&t.payer);
    let partial = t.quoted(id) / 2;
    t.env.ledger().set_timestamp(NOW + 8 * DAY);
    t.set_xlm(3_000, NOW + 8 * DAY);
    t.fiat
        .set_price(&symbol_short!("EUR"), &price14(10_702), &(NOW + 8 * DAY));
    t.send_direct(&t.payer, id, partial);
    assert_eq!(
        t.escrow.try_reconcile_direct_muxed_deposit(
            &id,
            &t.payer,
            &symbol_short!("XLM"),
            &t.tx_ref(0xB1)
        ),
        Err(Ok(PaidmarkError::InvalidInvoiceState))
    );
    assert_eq!(t.escrow.refund_expired(&id), 0);
    assert_eq!(t.bal(&t.payer), start - partial);
    let back = t
        .escrow
        .refund_unallocated_deposit(&t.xlm, &t.payer, &partial, &t.tx_ref(0xB1));
    assert_eq!(back, partial);
    assert_eq!(t.bal(&t.payer), start);
    assert_eq!(t.bal(&t.escrow.address), 0);
}

#[test]
fn overpayment_excess_stays_unallocated_and_is_refundable() {
    let t = T::new();
    let id = t.create(Some(t.payer.clone()));
    let quoted = t.quoted(id);
    let excess = 123_456_789;
    t.send_direct(&t.payer, id, quoted + excess);
    let inv = t.escrow.reconcile_direct_muxed_deposit(
        &id,
        &t.payer,
        &symbol_short!("XLM"),
        &t.tx_ref(0xC0),
    );
    // Locks unallocated.min(target); the excess stays unallocated.
    assert_eq!(inv.funded_amount, quoted);
    assert_eq!(t.escrow.unallocated_balance(&t.xlm), excess);
    // The reconciled tx_ref is spent; the excess refund uses its own reference.
    assert_eq!(
        t.escrow
            .try_refund_unallocated_deposit(&t.xlm, &t.payer, &excess, &t.tx_ref(0xC0)),
        Err(Ok(PaidmarkError::TxAlreadyReconciled))
    );
    let before = t.bal(&t.payer);
    t.escrow
        .refund_unallocated_deposit(&t.xlm, &t.payer, &excess, &t.tx_ref(0xC1));
    assert_eq!(t.bal(&t.payer), before + excess);
    assert_eq!(t.escrow.tracked_balance(&t.xlm), quoted);
    assert_eq!(t.bal(&t.escrow.address), quoted);
}

#[test]
fn refund_unallocated_requires_the_arbiter() {
    let t = T::new();
    let id = t.create(None);
    let amount = t.quoted(id);
    t.send_direct(&t.payer, id, amount);
    let r = t.tx_ref(0xD0);
    for who in [&t.creator, &t.payer] {
        let invoke = refund_unallocated_invoke(&t, &t.payer, amount, &r);
        t.env.mock_auths(&[MockAuth {
            address: who,
            invoke: &invoke,
        }]);
        assert!(matches!(
            t.escrow
                .try_refund_unallocated_deposit(&t.xlm, &t.payer, &amount, &r),
            Err(Err(_))
        ));
    }
    t.env.set_auths(&[]);
    assert!(t
        .escrow
        .try_refund_unallocated_deposit(&t.xlm, &t.payer, &amount, &r)
        .is_err());
    assert_eq!(t.escrow.unallocated_balance(&t.xlm), amount);
    assert_eq!(t.escrow.get_reconciled_tx(&r), None);
    let invoke = refund_unallocated_invoke(&t, &t.payer, amount, &r);
    t.env.mock_auths(&[MockAuth {
        address: &t.arbiter,
        invoke: &invoke,
    }]);
    assert_eq!(
        t.escrow
            .refund_unallocated_deposit(&t.xlm, &t.payer, &amount, &r),
        amount
    );
}

/// Test C: XLM falls 5% after creation, so funding fails the slippage
/// guard. The creator refreshes the quote and the invoice funds cleanly.
#[test]
fn requote_refreshes_a_drifted_draft_so_funding_succeeds() {
    let t = T::new();
    let id = t.create(None);
    let old = t.quoted(id);
    t.set_xlm(2_850, NOW);
    let live = t
        .escrow
        .quote_invoice(&id, &symbol_short!("XLM"))
        .pay_amount_stroops;
    assert_eq!(
        t.escrow
            .try_deposit_for_invoice(&t.payer, t.muxed(id), &live, &symbol_short!("XLM")),
        Err(Ok(PaidmarkError::SlippageExceeded))
    );
    let q = t.escrow.requote_invoice(&id);
    let auths = t.env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, t.creator);
    assert_eq!(q.pay_amount_stroops, live);
    let inv = t.escrow.get_invoice(&id);
    assert_eq!(inv.quoted_pay_amount_stroops, live);
    assert_eq!(inv.quoted_fx_rate_e7, q.fx_rate_e7);
    assert!(inv.quoted_pay_amount_stroops > old);
    t.escrow
        .deposit_for_invoice(&t.payer, t.muxed(id), &live, &symbol_short!("XLM"));
    let inv = t.escrow.get_invoice(&id);
    assert_eq!(inv.status, InvoiceStatus::Funded);
    assert_eq!(inv.funded_amount, live);
    // A funded invoice keeps its locked quote.
    assert_eq!(
        t.escrow.try_requote_invoice(&id),
        Err(Ok(PaidmarkError::InvalidInvoiceState))
    );
}

#[test]
fn requote_is_creator_only_and_never_after_expiry() {
    let t = T::new();
    let id = t.create(None);
    let invoke = MockAuthInvoke {
        contract: &t.escrow.address,
        fn_name: "requote_invoice",
        args: (id,).into_val(&t.env),
        sub_invokes: &[],
    };
    t.env.mock_auths(&[MockAuth {
        address: &t.payer,
        invoke: &invoke,
    }]);
    assert!(matches!(t.escrow.try_requote_invoice(&id), Err(Err(_))));
    t.env.mock_all_auths();
    t.env.ledger().set_timestamp(NOW + 8 * DAY);
    assert_eq!(
        t.escrow.try_requote_invoice(&id),
        Err(Ok(PaidmarkError::InvalidInvoiceState))
    );
    assert_eq!(
        t.escrow.try_requote_invoice(&4242),
        Err(Ok(PaidmarkError::InvoiceNotFound))
    );
}

#[test]
fn escrow_propagates_oracle_divergence() {
    let t = T::new();
    t.redstone
        .set_price(&String::from_str(&t.env, "XLM"), &price8(3_300), &NOW);
    assert_eq!(
        t.escrow.try_create_invoice(
            &t.creator,
            &None,
            &String::from_str(&t.env, "Diverged"),
            &symbol_short!("EUR"),
            &AMOUNT_E7,
            &t.xlm,
            &symbol_short!("XLM"),
            &Vec::new(&t.env),
            &150,
            &(NOW + DAY),
            &t.milestones(&[10_000]),
            &t.splits(),
            &t.terms(Some(t.arbiter.clone())),
            &no_dates(),
            &None,
        ),
        Err(Ok(PaidmarkError::OracleDivergence))
    );
}

/* ------------------- deposit box: no trusted reconciler ------------------- */

impl T {
    /// Plain SAC transfer from `from` to `payer`'s deposit box of invoice `id`.
    fn send_to_box(&self, from: &Address, id: u64, payer: &Address, amount: i128) -> Address {
        let b = self.escrow.deposit_box(&id, payer);
        TokenClient::new(&self.env, &self.xlm).transfer(from, &b, &amount);
        b
    }
}

#[test]
fn a_plain_transfer_to_the_deposit_box_funds_the_invoice_with_no_authorization() {
    let t = T::new();
    let id = t.create(None);
    let amount = t.quoted(id);
    let deposit_box = t.send_to_box(&t.payer, id, &t.payer, amount);
    // The money sits at an address where nothing is deployed yet.
    assert!(!deposit_box.exists());
    assert_eq!(t.bal(&deposit_box), amount);

    t.env.set_auths(&[]);
    let inv = t.escrow.fund_from_box(&id, &t.payer, &symbol_short!("XLM"));
    assert_eq!(t.env.auths().len(), 0);
    assert!(deposit_box.exists());
    assert_eq!(inv.status, InvoiceStatus::Funded);
    assert_eq!(inv.funding_method, FundingMethod::DepositBox);
    assert_eq!(inv.payer, Some(t.payer.clone()));
    assert_eq!(inv.funded_amount, amount);
    assert_eq!(t.bal(&deposit_box), 0);
    assert_eq!(t.bal(&t.escrow.address), amount);
    assert_eq!(t.escrow.tracked_balance(&t.xlm), amount);
    assert_eq!(t.escrow.unallocated_balance(&t.xlm), 0);
    assert_eq!(t.escrow.get_stats().direct_reconciliations, 0);

    // From here it behaves like any funded invoice.
    t.env.mock_all_auths();
    t.escrow.release_milestone(&id, &0, &None);
    t.escrow.release_milestone(&id, &1, &None);
    assert_eq!(t.bal(&t.escrow.address), 0);
}

#[test]
fn deposit_box_is_unique_per_invoice_and_payer() {
    let t = T::new();
    let a = t.create(None);
    let b = t.create(None);
    let other = Address::generate(&t.env);
    let boxes = [
        t.escrow.deposit_box(&a, &t.payer),
        t.escrow.deposit_box(&b, &t.payer),
        t.escrow.deposit_box(&a, &other),
        t.escrow.deposit_box(&b, &other),
    ];
    for i in 0..boxes.len() {
        for j in 0..i {
            assert_ne!(boxes[i], boxes[j]);
        }
    }
    assert_eq!(t.escrow.deposit_box(&a, &t.payer), boxes[0]);
    // No address is shown for a payment that could never fund anything.
    assert_eq!(
        t.escrow.try_deposit_box(&4242, &t.payer),
        Err(Ok(PaidmarkError::InvoiceNotFound))
    );
    let bound = t.create(Some(t.payer.clone()));
    assert_eq!(
        t.escrow.try_deposit_box(&bound, &other),
        Err(Ok(PaidmarkError::Unauthorized))
    );
}

/// The attack that forces the shared `W...` path to be arbiter-only: Mallory
/// points an invoice bound to herself at a victim's plain transfer. With a
/// box per invoice and payer there is nothing to point at.
#[test]
fn mallory_cannot_take_or_misdirect_a_deposit_box() {
    let t = T::new();
    let victim = Address::generate(&t.env);
    let mallory = Address::generate(&t.env);
    StellarAssetClient::new(&t.env, &t.xlm).mint(&victim, &10_000_000_000);
    let id = t.create(None);
    let hers = t.create(Some(mallory.clone()));
    let amount = t.quoted(id);
    let deposit_box = t.send_to_box(&victim, id, &victim, amount);

    t.env.set_auths(&[]);
    // Her own invoice, and this invoice with herself as the payer, see empty boxes.
    assert_eq!(
        t.escrow
            .try_fund_from_box(&hers, &mallory, &symbol_short!("XLM")),
        Err(Ok(PaidmarkError::AmountTooLow))
    );
    assert_eq!(
        t.escrow
            .try_fund_from_box(&id, &mallory, &symbol_short!("XLM")),
        Err(Ok(PaidmarkError::AmountTooLow))
    );
    assert_eq!(
        t.escrow
            .try_fund_from_box(&hers, &victim, &symbol_short!("XLM")),
        Err(Ok(PaidmarkError::Unauthorized))
    );
    // While the invoice is payable she cannot send the money back either.
    assert!(matches!(
        t.escrow.try_refund_box(&id, &victim, &t.xlm),
        Err(Err(_))
    ));
    // She cannot drive the box directly, before or after it is deployed.
    let direct = paidmark_deposit_box::DepositBoxClient::new(&t.env, &deposit_box);
    assert!(direct.try_pay(&t.xlm, &mallory, &amount).is_err());
    assert_eq!(t.bal(&deposit_box), amount);

    // Anyone, Mallory included, can only complete the victim's payment.
    let inv = t.escrow.fund_from_box(&id, &victim, &symbol_short!("XLM"));
    assert_eq!(inv.payer, Some(victim.clone()));
    assert!(direct.try_pay(&t.xlm, &mallory, &1).is_err());
    t.env.mock_all_auths();
    t.escrow.cancel_invoice(&id);
    assert_eq!(t.bal(&victim), 10_000_000_000);
    assert_eq!(t.bal(&mallory), 0);
}

#[test]
fn an_exchange_can_pay_the_box_and_refunds_still_reach_the_payer() {
    let t = T::new();
    let customer = Address::generate(&t.env);
    let id = t.create(None);
    let amount = t.quoted(id);
    // The sender of the transfer is not the payer named by the address.
    t.send_to_box(&t.payer, id, &customer, amount);
    let inv = t
        .escrow
        .fund_from_box(&id, &customer, &symbol_short!("XLM"));
    assert_eq!(inv.payer, Some(customer.clone()));
    t.escrow.cancel_invoice(&id);
    assert_eq!(t.bal(&customer), amount);
}

#[test]
fn box_excess_goes_back_with_the_payment_and_anyone_can_return_a_second_one() {
    let t = T::new();
    let id = t.create(None);
    let quoted = t.quoted(id);
    let deposit_box = t.send_to_box(&t.payer, id, &t.payer, quoted + 777);
    let before = t.bal(&t.payer);
    t.env.set_auths(&[]);
    let inv = t.escrow.fund_from_box(&id, &t.payer, &symbol_short!("XLM"));
    assert_eq!(inv.funded_amount, quoted);
    assert_eq!(inv.discount_amount, 0);
    assert_eq!(t.bal(&deposit_box), 0);
    assert_eq!(t.bal(&t.payer), before + 777);
    assert_eq!(
        t.escrow.try_refund_box(&id, &t.payer, &t.xlm),
        Err(Ok(PaidmarkError::AmountTooLow))
    );
    // A second transfer to a paid invoice comes back the same way.
    t.env.mock_all_auths();
    t.send_to_box(&t.payer, id, &t.payer, 5_000);
    assert_eq!(
        t.escrow
            .try_fund_from_box(&id, &t.payer, &symbol_short!("XLM")),
        Err(Ok(PaidmarkError::InvalidInvoiceState))
    );
    t.env.set_auths(&[]);
    assert_eq!(t.escrow.refund_box(&id, &t.payer, &t.xlm), 5_000);
    assert_eq!(t.escrow.tracked_balance(&t.xlm), quoted);
    assert_eq!(t.bal(&t.escrow.address), quoted);
}

#[test]
fn box_accepts_an_fx_tick_and_rejects_a_partial_payment() {
    let t = T::new();
    let id = t.create(None);
    let quoted = t.quoted(id);
    t.send_to_box(&t.payer, id, &t.payer, quoted / 2);
    assert_eq!(
        t.escrow
            .try_fund_from_box(&id, &t.payer, &symbol_short!("XLM")),
        Err(Ok(PaidmarkError::AmountTooLow))
    );
    // The rest arrives in a second transfer, after a 0.5% FX tick.
    t.send_to_box(&t.payer, id, &t.payer, quoted - quoted / 2);
    t.set_xlm(2_985, NOW);
    let live = t
        .escrow
        .quote_invoice(&id, &symbol_short!("XLM"))
        .pay_amount_stroops;
    assert!(live > quoted);
    let inv = t.escrow.fund_from_box(&id, &t.payer, &symbol_short!("XLM"));
    assert_eq!(inv.funded_amount, quoted);
}

#[test]
fn box_money_comes_back_after_drift_expiry_or_cancel() {
    let t = T::new();
    let start = t.bal(&t.payer);

    // Drifted beyond the limit: still a payable draft, so only the payer.
    let drifted = t.create(None);
    let sent = t.quoted(drifted);
    t.send_to_box(&t.payer, drifted, &t.payer, sent);
    t.set_xlm(2_850, NOW);
    assert_eq!(
        t.escrow
            .try_fund_from_box(&drifted, &t.payer, &symbol_short!("XLM")),
        Err(Ok(PaidmarkError::SlippageExceeded))
    );
    let invoke = MockAuthInvoke {
        contract: &t.escrow.address,
        fn_name: "refund_box",
        args: (drifted, t.payer.clone(), t.xlm.clone()).into_val(&t.env),
        sub_invokes: &[],
    };
    for (who, allowed) in [(&t.creator, false), (&t.arbiter, false), (&t.payer, true)] {
        t.env.mock_auths(&[MockAuth {
            address: who,
            invoke: &invoke,
        }]);
        assert_eq!(
            t.escrow.try_refund_box(&drifted, &t.payer, &t.xlm).is_ok(),
            allowed
        );
    }
    assert_eq!(t.bal(&t.payer), start);
    t.env.mock_all_auths();
    t.set_xlm(3_000, NOW);

    // Cancelled before anyone locked the deposit: anyone can return it.
    let cancelled = t.create(None);
    t.send_to_box(&t.payer, cancelled, &t.payer, sent);
    t.escrow.cancel_invoice(&cancelled);
    t.env.set_auths(&[]);
    t.escrow.refund_box(&cancelled, &t.payer, &t.xlm);
    assert_eq!(t.bal(&t.payer), start);
    t.env.mock_all_auths();

    // Arrived after expiry.
    let late = t.create(None);
    t.env.ledger().set_timestamp(NOW + 7 * DAY + 1);
    t.send_to_box(&t.payer, late, &t.payer, sent);
    assert_eq!(
        t.escrow
            .try_fund_from_box(&late, &t.payer, &symbol_short!("XLM")),
        Err(Ok(PaidmarkError::InvalidInvoiceState))
    );
    t.env.set_auths(&[]);
    t.escrow.refund_box(&late, &t.payer, &t.xlm);
    assert_eq!(t.bal(&t.payer), start);
    assert_eq!(t.bal(&t.escrow.address), 0);
}

#[test]
fn the_wrong_token_in_a_box_goes_back_to_the_payer() {
    let t = T::new();
    let id = t.create(None);
    let usdc = TokenClient::new(&t.env, &t.usdc);
    let start = usdc.balance(&t.payer);
    let deposit_box = t.escrow.deposit_box(&id, &t.payer);
    usdc.transfer(&t.payer, &deposit_box, &1_000);
    assert_eq!(
        t.escrow
            .try_fund_from_box(&id, &t.payer, &symbol_short!("XLM")),
        Err(Ok(PaidmarkError::AmountTooLow))
    );
    t.env.set_auths(&[]);
    assert_eq!(t.escrow.refund_box(&id, &t.payer, &t.usdc), 1_000);
    assert_eq!(usdc.balance(&t.payer), start);
}

/// A recipient whose token account is frozen by the issuer cannot be paid. Before shares were held
/// for later, its refusal reverted the whole release and nobody was paid.
#[test]
fn one_blocked_recipient_does_not_stop_the_others() {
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
    t.fund(id);
    sac.mint(&t.tax, &1);
    sac.set_authorized(&t.tax, &false);

    let first = t.escrow.release_milestone(&id, &0, &None);
    let share = first.payouts.get_unchecked(1).amount;
    assert_eq!(t.bal(&t.contractor), first.payouts.get_unchecked(0).amount);
    assert_eq!(t.bal(&t.ops), first.payouts.get_unchecked(2).amount);
    assert_eq!(t.bal(&t.tax), 1);
    assert_eq!(t.escrow.get_held_share(&t.tax, &t.xlm), share);
    // The share is still accounted for: nobody can refund or reconcile it away.
    assert_eq!(t.escrow.unallocated_balance(&t.xlm), 0);
    assert_eq!(t.escrow.total_held_shares(&t.xlm), share);
    let waiting = t.escrow.get_held_shares(&id);
    assert_eq!(waiting.len(), 1);
    assert_eq!(waiting.get_unchecked(0).recipient, t.tax);
    assert_eq!(waiting.get_unchecked(0).amount, share);

    // A second blocked share adds up, and a claim fails until the recipient can be paid.
    let second = t.escrow.release_milestone(&id, &1, &None);
    let owed = share + second.payouts.get_unchecked(1).amount;
    assert_eq!(t.escrow.get_held_share(&t.tax, &t.xlm), owed);
    assert!(t.escrow.try_claim_held_share(&t.tax, &t.xlm).is_err());
    assert_eq!(t.escrow.get_held_share(&t.tax, &t.xlm), owed);

    sac.set_authorized(&t.tax, &true);
    assert_eq!(t.escrow.claim_held_share(&t.tax, &t.xlm), owed);
    assert_eq!(t.bal(&t.tax), 1 + owed);
    assert_eq!(t.escrow.total_held_shares(&t.xlm), 0);
    assert!(t.escrow.get_held_shares(&id).is_empty());
    assert_eq!(t.escrow.tracked_balance(&t.xlm), 0);
    assert_eq!(t.bal(&t.escrow.address), 0);
    assert_eq!(
        t.escrow.try_claim_held_share(&t.tax, &t.xlm),
        Err(Ok(PaidmarkError::NothingHeld))
    );
}

#[test]
fn a_payer_who_cannot_be_paid_does_not_stop_the_contractors_part() {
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
    let id = t.create_with(None, &[10_000], AMOUNT_E7);
    let funded = t.fund(id);
    t.escrow
        .mark_milestone_delivered(&id, &0, &t.file(1), &None);
    t.escrow.dispute_milestone(&id, &0);
    sac.set_authorized(&t.payer, &false);
    t.env.ledger().set_timestamp(NOW + DECISION_SECS);
    let paid = t.escrow.settle_lapsed_dispute(&id).payout_amount;
    assert_eq!(t.bal(&t.contractor), paid * 80 / 100);
    let waiting = t.escrow.get_held_shares(&id);
    assert_eq!(waiting.len(), 1);
    assert_eq!(waiting.get_unchecked(0).recipient, t.payer);
    assert_eq!(waiting.get_unchecked(0).amount, funded - paid);
    assert_eq!(t.escrow.tracked_balance(&t.xlm), funded - paid);
    sac.set_authorized(&t.payer, &true);
    assert_eq!(t.escrow.claim_held_share(&t.payer, &t.xlm), funded - paid);
    assert_eq!(t.bal(&t.escrow.address), 0);
}

// --- The amount follows the date ---

/// 2% off for ten days, due on day 20, 5% more after that, open until day 30.
fn dated() -> DateTerms {
    DateTerms {
        early_until: NOW + 10 * DAY,
        early_bps: 200,
        due_ts: NOW + 20 * DAY,
        late_bps: 500,
    }
}

fn try_dated(t: &T, dates: DateTerms) -> Result<u64, PaidmarkError> {
    t.escrow
        .try_create_invoice(
            &t.creator,
            &None,
            &String::from_str(&t.env, "INV-DATED"),
            &symbol_short!("EUR"),
            &AMOUNT_E7,
            &t.xlm,
            &symbol_short!("XLM"),
            &Vec::new(&t.env),
            &150,
            &(NOW + 30 * DAY),
            &t.milestones(&[10_000]),
            &t.splits(),
            &t.terms(None),
            &dates,
            &None,
        )
        .map(|ok| ok.unwrap())
        .map_err(|e| e.unwrap())
}

/// Moves the clock and publishes the same prices at the new time.
fn on_day(t: &T, day: u64) {
    let ts = NOW + day * DAY;
    t.env.ledger().set_timestamp(ts);
    t.set_xlm(3_000, ts);
    t.oracle
        .set_price(&symbol_short!("USDC"), &price14(9_997), &ts);
    t.fiat
        .set_price(&symbol_short!("EUR"), &price14(10_702), &ts);
    t.redstone
        .set_price(&String::from_str(&t.env, "EUR"), &price8(10_702), &ts);
}

fn due_now(t: &T, id: u64) -> i128 {
    t.escrow
        .quote_invoice(&id, &symbol_short!("XLM"))
        .pay_amount_stroops
}

#[test]
fn an_early_payment_gets_its_discount_back_in_the_same_call() {
    let t = T::new();
    let id = try_dated(&t, dated()).unwrap();
    on_day(&t, 9);
    let full = due_now(&t, id);
    let before = t.bal(&t.payer);
    let deposit_box = t.send_to_box(&t.payer, id, &t.payer, full);
    let inv = t.escrow.fund_from_box(&id, &t.payer, &symbol_short!("XLM"));
    let kept = full * 9_800 / 10_000;
    assert_eq!(inv.funded_amount, kept);
    assert_eq!(inv.discount_amount, full - kept);
    assert_eq!(inv.late_fee_e7, 0);
    assert_eq!(t.bal(&t.payer), before - kept);
    assert_eq!(t.bal(&deposit_box), 0);
    assert_eq!(t.escrow.tracked_balance(&t.xlm), kept);
    // The studio is paid out of what stayed; nothing is left behind.
    t.escrow.release_milestone(&id, &0, &None);
    assert_eq!(t.bal(&t.escrow.address), 0);
}

#[test]
fn every_way_to_pay_gives_the_same_early_discount() {
    let t = T::new();
    let signed = try_dated(&t, dated()).unwrap();
    let full = due_now(&t, signed);
    let kept = full * 9_800 / 10_000;
    let before = t.bal(&t.payer);
    let inv = t
        .escrow
        .deposit_for_invoice(&t.payer, t.muxed(signed), &full, &symbol_short!("XLM"));
    assert_eq!(
        (inv.funded_amount, inv.discount_amount),
        (kept, full - kept)
    );
    assert_eq!(t.bal(&t.payer), before - kept);

    let direct = try_dated(&t, dated()).unwrap();
    t.send_direct(&t.payer, direct, full);
    let inv = t.escrow.reconcile_direct_muxed_deposit(
        &direct,
        &t.payer,
        &symbol_short!("XLM"),
        &t.tx_ref(77),
    );
    assert_eq!(
        (inv.funded_amount, inv.discount_amount),
        (kept, full - kept)
    );
    assert_eq!(t.bal(&t.payer), before - 2 * kept);
    assert_eq!(t.bal(&t.escrow.address), 2 * kept);
    assert_eq!(t.escrow.tracked_balance(&t.xlm), 2 * kept);
}

#[test]
fn a_payer_who_subtracts_the_discount_first_pays_the_same() {
    let t = T::new();
    let id = try_dated(&t, dated()).unwrap();
    let kept = due_now(&t, id) * 9_800 / 10_000;
    let before = t.bal(&t.payer);
    t.send_to_box(&t.payer, id, &t.payer, kept);
    let inv = t.escrow.fund_from_box(&id, &t.payer, &symbol_short!("XLM"));
    assert_eq!((inv.funded_amount, inv.discount_amount), (kept, 0));
    assert_eq!(t.bal(&t.payer), before - kept);

    let signed = try_dated(&t, dated()).unwrap();
    let pay = |amount: i128| {
        t.escrow
            .try_deposit_for_invoice(&t.payer, t.muxed(signed), &amount, &symbol_short!("XLM"))
    };
    assert_eq!(
        pay(kept - 1).unwrap_err().unwrap(),
        PaidmarkError::AmountTooLow
    );
    let inv = pay(kept + 7).unwrap().unwrap();
    assert_eq!((inv.funded_amount, inv.discount_amount), (kept, 7));

    // The shared address cannot tell whose money it holds: only a full payment there.
    let direct = try_dated(&t, dated()).unwrap();
    t.send_direct(&t.payer, direct, kept);
    assert_eq!(
        t.escrow
            .try_reconcile_direct_muxed_deposit(
                &direct,
                &t.payer,
                &symbol_short!("XLM"),
                &t.tx_ref(78)
            )
            .unwrap_err()
            .unwrap(),
        PaidmarkError::AmountTooLow
    );
}

#[test]
fn an_early_overpayment_returns_both_the_discount_and_the_excess() {
    let t = T::new();
    let id = try_dated(&t, dated()).unwrap();
    let full = due_now(&t, id);
    let before = t.bal(&t.payer);
    let deposit_box = t.send_to_box(&t.payer, id, &t.payer, full + 1_234);
    let inv = t.escrow.fund_from_box(&id, &t.payer, &symbol_short!("XLM"));
    let kept = full * 9_800 / 10_000;
    assert_eq!(
        (inv.funded_amount, inv.discount_amount),
        (kept, full - kept)
    );
    assert_eq!(t.bal(&t.payer), before - kept);
    assert_eq!(t.bal(&deposit_box), 0);
}

#[test]
fn between_the_two_dates_the_invoice_costs_its_plain_amount() {
    let t = T::new();
    let id = try_dated(&t, dated()).unwrap();
    let quoted = t.quoted(id);
    on_day(&t, 20);
    assert_eq!(due_now(&t, id), quoted);
    t.send_to_box(&t.payer, id, &t.payer, quoted);
    let inv = t.escrow.fund_from_box(&id, &t.payer, &symbol_short!("XLM"));
    assert_eq!(
        (inv.funded_amount, inv.discount_amount, inv.late_fee_e7),
        (quoted, 0, 0)
    );
}

#[test]
fn a_late_payment_includes_the_fee_and_a_short_one_goes_back() {
    let t = T::new();
    let id = try_dated(&t, dated()).unwrap();
    let plain = t.quoted(id);
    on_day(&t, 21);
    let late = due_now(&t, id);
    assert!((late - plain * 10_500 / 10_000).abs() <= 1);
    let before = t.bal(&t.payer);
    let xlm = symbol_short!("XLM");
    t.send_to_box(&t.payer, id, &t.payer, plain);
    assert_eq!(
        t.escrow
            .try_fund_from_box(&id, &t.payer, &xlm)
            .unwrap_err()
            .unwrap(),
        PaidmarkError::AmountTooLow
    );
    // The rest can follow later, to the same address.
    t.send_to_box(&t.payer, id, &t.payer, late - plain);
    let inv = t.escrow.fund_from_box(&id, &t.payer, &xlm);
    assert_eq!(inv.late_fee_e7, AMOUNT_E7 * 500 / 10_000);
    assert_eq!(inv.discount_amount, 0);
    assert!((inv.funded_amount - late).abs() <= 1);
    assert_eq!(t.bal(&t.payer), before - late);
}

#[test]
fn a_new_quote_keeps_the_dates_and_does_not_count_the_fee_twice() {
    let t = T::new();
    let id = try_dated(&t, dated()).unwrap();
    on_day(&t, 21);
    let late = due_now(&t, id);
    let base = t.escrow.requote_invoice(&id).pay_amount_stroops;
    assert!(base < late);
    assert_eq!(due_now(&t, id), late);
    assert_eq!(t.escrow.get_invoice(&id).dates, dated());
}

#[test]
fn a_payer_who_cannot_receive_leaves_the_discount_in_the_box() {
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
    let id = try_dated(&t, dated()).unwrap();
    let full = due_now(&t, id);
    let back = full - full * 9_800 / 10_000;
    let sac = StellarAssetClient::new(&t.env, &t.xlm);
    let deposit_box = t.escrow.deposit_box(&id, &t.payer);
    sac.mint(&deposit_box, &full);
    sac.set_authorized(&t.payer, &false);
    let inv = t.escrow.fund_from_box(&id, &t.payer, &symbol_short!("XLM"));
    assert_eq!(
        (inv.funded_amount, inv.discount_amount),
        (full - back, back)
    );
    assert_eq!(t.bal(&deposit_box), back);
    sac.set_authorized(&t.payer, &true);
    assert_eq!(t.escrow.refund_box(&id, &t.payer, &t.xlm), back);
    assert_eq!(t.bal(&t.payer), back);
}

#[test]
fn dates_and_rates_must_make_sense() {
    let t = T::new();
    let ok = dated();
    for bad in [
        DateTerms {
            early_until: NOW,
            ..ok.clone()
        },
        DateTerms {
            early_until: NOW + 21 * DAY,
            ..ok.clone()
        },
        DateTerms {
            early_until: 0,
            ..ok.clone()
        },
        DateTerms {
            early_bps: 0,
            ..ok.clone()
        },
        DateTerms {
            early_bps: 2_501,
            ..ok.clone()
        },
        DateTerms {
            late_bps: 2_501,
            ..ok.clone()
        },
        DateTerms {
            due_ts: 0,
            ..ok.clone()
        },
        DateTerms {
            due_ts: NOW + 30 * DAY,
            ..ok.clone()
        },
        DateTerms {
            early_until: 0,
            early_bps: 0,
            due_ts: NOW,
            late_bps: 0,
        },
    ] {
        assert_eq!(try_dated(&t, bad), Err(PaidmarkError::InvalidDateTerms));
    }
    for good in [
        DateTerms {
            late_bps: 0,
            ..ok.clone()
        },
        DateTerms {
            due_ts: 0,
            late_bps: 0,
            ..ok.clone()
        },
        DateTerms {
            early_until: 0,
            early_bps: 0,
            ..ok.clone()
        },
    ] {
        assert!(try_dated(&t, good).is_ok());
    }
}

#[test]
fn an_invoice_can_name_the_document_it_asks_to_be_paid() {
    let t = T::new();
    let file = t.file(9);
    let id = t.escrow.create_invoice(
        &t.creator,
        &None,
        &String::from_str(&t.env, "RE-2026-0412"),
        &symbol_short!("EUR"),
        &AMOUNT_E7,
        &t.xlm,
        &symbol_short!("XLM"),
        &Vec::new(&t.env),
        &150,
        &(NOW + 30 * DAY),
        &t.milestones(&[10_000]),
        &t.splits(),
        &t.terms(None),
        &no_dates(),
        &Some(file.clone()),
    );
    assert_eq!(t.escrow.get_invoice(&id).document, Some(file));
    let plain = t.create(None);
    assert_eq!(t.escrow.get_invoice(&plain).document, None);
}

/// A funded invoice whose first milestone was delivered as a locked file.
fn locked_delivery(t: &T) -> (u64, BytesN<32>) {
    let id = t.create(None);
    t.fund(id);
    let key = t.file(77);
    let key_hash = t.env.crypto().sha256(&key.clone().into()).to_bytes();
    t.escrow
        .mark_milestone_delivered(&id, &0, &t.file(9), &Some(key_hash));
    (id, key)
}

#[test]
fn a_locked_file_is_paid_only_together_with_the_key_that_opens_it() {
    let t = T::new();
    let (id, key) = locked_delivery(&t);
    for wrong in [None, Some(t.file(78))] {
        assert_eq!(
            t.escrow.try_release_milestone(&id, &0, &wrong),
            Err(Ok(PaidmarkError::FileKeyNeeded))
        );
    }
    let before = t.escrow.get_milestone_review(&id).get_unchecked(0);
    assert!(before.key_hash.is_some() && before.file_key.is_none());

    t.escrow.release_milestone(&id, &0, &Some(key.clone()));
    // The payer signed for the milestone, not for the key: it never saw it before paying.
    let (who, call) = t.env.auths().first().unwrap().clone();
    assert_eq!(who, t.payer);
    let soroban_sdk::testutils::AuthorizedFunction::Contract((_, _, args)) = call.function else {
        panic!("not a contract call");
    };
    assert_eq!(args, (id, 0u32).into_val(&t.env));
    let after = t.escrow.get_milestone_review(&id).get_unchecked(0);
    assert!(after.released);
    assert_eq!(after.file_key, Some(key));
}

#[test]
fn a_contractor_cannot_claim_a_locked_file_without_opening_it() {
    let t = T::new();
    let (id, key) = locked_delivery(&t);
    t.env.ledger().set_timestamp(NOW + REVIEW_WINDOW_SECS + 1);
    assert_eq!(
        t.escrow.try_claim_milestone_after_review(&id, &0, &None),
        Err(Ok(PaidmarkError::FileKeyNeeded))
    );
    t.escrow
        .claim_milestone_after_review(&id, &0, &Some(key.clone()));
    let review = t.escrow.get_milestone_review(&id).get_unchecked(0);
    assert_eq!(review.file_key, Some(key));
}

#[test]
fn a_file_that_is_never_opened_does_not_lock_the_money_forever() {
    let t = T::new();
    let (id, _) = locked_delivery(&t);
    let invoice = t.escrow.get_invoice(&id);
    let last = invoice.expiry_ts.max(NOW + REVIEW_WINDOW_SECS) + REVIEW_WINDOW_SECS;
    t.env.ledger().set_timestamp(last - 1);
    assert_eq!(
        t.escrow.try_refund_expired(&id),
        Err(Ok(PaidmarkError::MilestonePendingReview))
    );
    t.env.ledger().set_timestamp(last);
    assert_eq!(t.escrow.refund_expired(&id), invoice.funded_amount);
}

fn seal(t: &T, id: u64, by_payer: bool, bps: u32, salt: u8) -> (BytesN<32>, BytesN<32>) {
    let salt = BytesN::from_array(&t.env, &[salt; 32]);
    let mut b = Bytes::from_array(&t.env, &id.to_be_bytes());
    b.extend_from_array(&0u32.to_be_bytes());
    b.push_back(u8::from(by_payer));
    b.extend_from_array(&bps.to_be_bytes());
    b.extend_from_array(&salt.to_array());
    (t.env.crypto().sha256(&b).to_bytes(), salt)
}

#[test]
fn a_seal_hashes_the_bytes_the_sdk_hashes() {
    // packages/sdk/test/sealed-offer.test.ts checks the same two hashes.
    let env = Env::default();
    let salt = BytesN::from_array(&env, &[7; 32]);
    for (by_payer, bps, hash) in [
        (
            true,
            6_500,
            "b5653748958a77dc50d52228ee7d60e5549ad75b30db72ea754e67899948f2f6",
        ),
        (
            false,
            4_000,
            "e13b39e57eb02432bfcfd743a9b4b64a83caeae48f573cdad2e80e3da61cf4bd",
        ),
    ] {
        let seal = crate::seal_of(&env, 1037, 2, by_payer, bps, &salt).to_array();
        for (i, byte) in seal.iter().enumerate() {
            assert_eq!(
                *byte,
                u8::from_str_radix(&hash[2 * i..2 * i + 2], 16).unwrap()
            );
        }
    }
}

#[test]
fn sealed_offers_that_overlap_settle_halfway() {
    let t = T::new();
    let id = t.create(None);
    let start = t.bal(&t.payer);
    let funded = t.fund(id);
    let whole = funded / 2;
    t.escrow
        .mark_milestone_delivered(&id, &0, &t.file(1), &None);
    t.escrow.dispute_milestone(&id, &0);

    let (client, client_salt) = seal(&t, id, true, 7_000, 1);
    let (studio, studio_salt) = seal(&t, id, false, 5_000, 2);
    t.escrow
        .seal_offer(&id, &0, &t.payer, &Some(client.clone()));
    // Nobody opens a number while the other side can still choose one.
    assert_eq!(
        t.escrow
            .try_open_offer(&id, &0, &true, &7_000, &client_salt),
        Err(Ok(PaidmarkError::SealedOfferMismatch))
    );
    t.escrow
        .seal_offer(&id, &0, &t.contractor, &Some(studio.clone()));
    let review = t.escrow.get_milestone_review(&id).get_unchecked(0);
    assert_eq!(
        (review.payer_sealed, review.contractor_sealed),
        (Some(client), Some(studio))
    );
    assert_eq!((review.payer_offer, review.contractor_offer), (None, None));

    // No signature is needed any more, but the number must be the sealed one.
    t.env.set_auths(&[]);
    for (by_payer, bps, salt) in [
        (true, 6_999, &client_salt),
        (true, 7_000, &studio_salt),
        (false, 7_000, &client_salt),
    ] {
        assert_eq!(
            t.escrow.try_open_offer(&id, &0, &by_payer, &bps, salt),
            Err(Ok(PaidmarkError::SealedOfferMismatch))
        );
    }
    assert_eq!(
        t.escrow.open_offer(&id, &0, &false, &5_000, &studio_salt),
        None
    );
    let receipt = t
        .escrow
        .open_offer(&id, &0, &true, &7_000, &client_salt)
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
    let id = t.create(None);
    let funded = t.fund(id);
    let (client, client_salt) = seal(&t, id, true, 3_000, 1);
    let (studio, studio_salt) = seal(&t, id, false, 8_000, 2);
    t.escrow.seal_offer(&id, &0, &t.payer, &Some(client));
    t.escrow.seal_offer(&id, &0, &t.contractor, &Some(studio));
    t.escrow.open_offer(&id, &0, &true, &3_000, &client_salt);
    assert_eq!(
        t.escrow.open_offer(&id, &0, &false, &8_000, &studio_salt),
        None
    );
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
    // An opened number cannot be opened twice, and either side can still take the other's.
    assert_eq!(
        t.escrow
            .try_open_offer(&id, &0, &true, &3_000, &client_salt),
        Err(Ok(PaidmarkError::SealedOfferMismatch))
    );
    let receipt = t
        .escrow
        .offer_split(&id, &0, &t.contractor, &Some(3_000))
        .unwrap();
    assert_eq!(receipt.payout_amount, funded / 2 * 3 / 10);
}

#[test]
fn a_number_chosen_after_seeing_the_other_one_never_meets_it() {
    let t = T::new();
    let id = t.create(None);
    let funded = t.fund(id);
    let (client, client_salt) = seal(&t, id, true, 9_000, 1);
    let (first, _) = seal(&t, id, false, 5_000, 2);
    let (greedy, greedy_salt) = seal(&t, id, false, 9_000, 3);
    t.escrow.seal_offer(&id, &0, &t.payer, &Some(client));
    t.escrow.seal_offer(&id, &0, &t.contractor, &Some(first));
    t.escrow.open_offer(&id, &0, &true, &9_000, &client_salt);
    // The number is readable now, but no offer: the contractor cannot take the
    // 90% while its own seal is shut.
    let review = t.escrow.get_milestone_review(&id).get_unchecked(0);
    assert_eq!(review.payer_offer, None);
    assert_eq!(
        t.escrow.offer_split(&id, &0, &t.contractor, &Some(9_000)),
        None
    );
    t.escrow.offer_split(&id, &0, &t.contractor, &None);
    // It replaces the seal instead. That round is over.
    t.escrow
        .seal_offer(&id, &0, &t.contractor, &Some(greedy.clone()));
    for (by_payer, salt) in [(false, &greedy_salt), (true, &client_salt)] {
        assert_eq!(
            t.escrow.try_open_offer(&id, &0, &by_payer, &9_000, salt),
            Err(Ok(PaidmarkError::SealedOfferMismatch))
        );
    }
    assert_eq!(t.bal(&t.escrow.address), funded);
    let review = t.escrow.get_milestone_review(&id).get_unchecked(0);
    assert_eq!(
        (review.payer_sealed, review.contractor_sealed),
        (None, Some(greedy))
    );
    assert_eq!((review.payer_offer, review.contractor_offer), (None, None));
    assert_eq!(
        t.escrow
            .try_seal_offer(&id, &0, &Address::generate(&t.env), &None),
        Err(Ok(PaidmarkError::Unauthorized))
    );
}

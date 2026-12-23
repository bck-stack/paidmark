extern crate std;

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
use waybill_fx_guard::FxGuard;
use waybill_passkey_account::{PasskeyAccount, PasskeyAccountClient};
use waybill_types::test_support::{price14, MockReflector, MockReflectorClient, SoftPasskey};
use waybill_types::{MilestoneSpec, SplitRule, WaybillError};

use crate::{
    Escrow, EscrowClient, FundingMethod, InvoiceStatus, DISPUTE_TIMEOUT_SECS, REVIEW_WINDOW_SECS,
};

const NOW: u64 = 1_800_000_000;
const DAY: u64 = 86_400;
/// 25 EUR, 7 decimals.
const AMOUNT_E7: i128 = 250_000_000;

struct T {
    env: Env,
    oracle: MockReflectorClient<'static>,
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

impl T {
    fn new() -> T {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_timestamp(NOW);
        let oracle_id = env.register(MockReflector, ());
        let oracle = MockReflectorClient::new(&env, &oracle_id);
        oracle.set_price(&symbol_short!("EURC"), &price14(10_702), &NOW);
        oracle.set_price(&symbol_short!("USDC"), &price14(9_997), &NOW);
        oracle.set_price(&symbol_short!("XLM"), &price14(3_000), &NOW);
        let admin = Address::generate(&env);
        let arbiter = Address::generate(&env);
        let guard = env.register(FxGuard, (admin.clone(), oracle_id, 900u64, 200u32));
        let escrow_id = env.register(Escrow, (admin.clone(), guard, arbiter.clone()));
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
            escrow,
            xlm,
            usdc,
            payer,
        }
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
            &symbol_short!("EURC"),
            &amount,
            &self.xlm,
            &symbol_short!("XLM"),
            &150,
            &(NOW + 7 * DAY),
            &self.milestones(ms),
            &self.splits(),
        )
    }

    fn muxed(&self, id: u64) -> MuxedAddress {
        MuxedAddress::new(&self.escrow.address, id)
    }

    fn quoted(&self, id: u64) -> i128 {
        self.escrow.get_invoice(&id).quoted_pay_amount_stroops
    }

    fn fund(&self, id: u64) -> i128 {
        let amount = self.quoted(id);
        self.escrow
            .deposit_for_invoice(&self.payer, self.muxed(id), &amount);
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
    let eur = symbol_short!("EURC");
    let xlm_sym = symbol_short!("XLM");
    let exp = NOW + DAY;
    let none: Option<Address> = None;
    let e = &t.escrow;
    assert_eq!(
        e.try_create_invoice(
            &t.creator, &none, &reference, &eur, &0, &t.xlm, &xlm_sym, &150, &exp, &ms, &sp
        ),
        Err(Ok(WaybillError::AmountTooLow))
    );
    assert_eq!(
        e.try_create_invoice(
            &t.creator, &none, &reference, &eur, &AMOUNT_E7, &t.xlm, &xlm_sym, &1_001, &exp, &ms,
            &sp
        ),
        Err(Ok(WaybillError::SlippageExceeded))
    );
    assert_eq!(
        e.try_create_invoice(
            &t.creator, &none, &reference, &eur, &AMOUNT_E7, &t.xlm, &xlm_sym, &150, &NOW, &ms, &sp
        ),
        Err(Ok(WaybillError::InvalidExpiry))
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
            &150,
            &(NOW + 400 * DAY),
            &ms,
            &sp
        ),
        Err(Ok(WaybillError::InvalidExpiry))
    );
    assert_eq!(
        e.try_create_invoice(
            &t.creator, &none, &reference, &eur, &AMOUNT_E7, &t.usdc, &xlm_sym, &150, &exp, &ms,
            &sp
        ),
        Err(Ok(WaybillError::WrongContractAddress))
    );
    let bad_ms = t.milestones(&[5_000, 4_000]);
    assert_eq!(
        e.try_create_invoice(
            &t.creator, &none, &reference, &eur, &AMOUNT_E7, &t.xlm, &xlm_sym, &150, &exp, &bad_ms,
            &sp
        ),
        Err(Ok(WaybillError::InvalidMilestoneBps))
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
            &t.creator, &none, &reference, &eur, &AMOUNT_E7, &t.xlm, &xlm_sym, &150, &exp, &ms,
            &bad_sp
        ),
        Err(Ok(WaybillError::InvalidSplitBps))
    );
    let empty = String::from_str(&t.env, "");
    assert_eq!(
        e.try_create_invoice(
            &t.creator, &none, &empty, &eur, &AMOUNT_E7, &t.xlm, &xlm_sym, &150, &exp, &ms, &sp
        ),
        Err(Ok(WaybillError::InvalidInvoiceState))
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
        &150,
        &(NOW + DAY),
        &t.milestones(&[10_000]),
        &t.splits(),
    );
    assert_eq!(r, Err(Ok(WaybillError::StablecoinDepegged)));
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
            .try_deposit_for_invoice(&t.payer, &wrong, &t.quoted(id)),
        Err(Ok(WaybillError::WrongContractAddress))
    );
}

#[test]
fn deposit_without_muxed_id_is_rejected() {
    let t = T::new();
    let id = t.create(None);
    let plain = MuxedAddress::from(&t.escrow.address);
    assert_eq!(
        t.escrow
            .try_deposit_for_invoice(&t.payer, &plain, &t.quoted(id)),
        Err(Ok(WaybillError::MissingInvoiceId))
    );
}

#[test]
fn deposit_to_unknown_invoice_is_rejected() {
    let t = T::new();
    t.create(None);
    assert_eq!(
        t.escrow
            .try_deposit_for_invoice(&t.payer, t.muxed(4242), &1_000),
        Err(Ok(WaybillError::InvoiceNotFound))
    );
}

#[test]
fn underpayment_is_rejected() {
    let t = T::new();
    let id = t.create(None);
    assert_eq!(
        t.escrow
            .try_deposit_for_invoice(&t.payer, t.muxed(id), &(t.quoted(id) - 1)),
        Err(Ok(WaybillError::AmountTooLow))
    );
}

#[test]
fn slippage_beyond_guard_is_rejected() {
    let t = T::new();
    let id = t.create(None);
    // XLM drops 5%, so the live quote needs far more XLM than quoted.
    t.oracle
        .set_price(&symbol_short!("XLM"), &price14(2_850), &NOW);
    assert_eq!(
        t.escrow
            .try_deposit_for_invoice(&t.payer, t.muxed(id), &2_000_000_000),
        Err(Ok(WaybillError::SlippageExceeded))
    );
}

#[test]
fn slippage_within_guard_is_accepted() {
    let t = T::new();
    let id = t.create(None);
    // XLM drops 1%, inside the 150 bps guard.
    t.oracle
        .set_price(&symbol_short!("XLM"), &price14(2_970), &NOW);
    let live = t.escrow.quote_invoice(&id).pay_amount_stroops;
    assert!(live > t.quoted(id));
    t.escrow.deposit_for_invoice(&t.payer, t.muxed(id), &live);
    assert_eq!(t.escrow.get_invoice(&id).funded_amount, live);
}

#[test]
fn stale_oracle_blocks_deposit() {
    let t = T::new();
    let id = t.create(None);
    t.env.ledger().set_timestamp(NOW + 1_000);
    assert_eq!(
        t.escrow
            .try_deposit_for_invoice(&t.payer, t.muxed(id), &t.quoted(id)),
        Err(Ok(WaybillError::StaleOraclePrice))
    );
}

#[test]
fn bound_payer_is_enforced() {
    let t = T::new();
    let someone = Address::generate(&t.env);
    let id = t.create(Some(someone));
    assert_eq!(
        t.escrow
            .try_deposit_for_invoice(&t.payer, t.muxed(id), &t.quoted(id)),
        Err(Ok(WaybillError::Unauthorized))
    );
}

#[test]
fn double_funding_is_rejected() {
    let t = T::new();
    let id = t.create(None);
    t.fund(id);
    assert_eq!(
        t.escrow
            .try_deposit_for_invoice(&t.payer, t.muxed(id), &t.quoted(id)),
        Err(Ok(WaybillError::InvalidInvoiceState))
    );
}

#[test]
fn deposit_after_expiry_is_rejected() {
    let t = T::new();
    let id = t.create(None);
    t.env.ledger().set_timestamp(NOW + 8 * DAY);
    t.oracle
        .set_price(&symbol_short!("XLM"), &price14(3_000), &(NOW + 8 * DAY));
    t.oracle
        .set_price(&symbol_short!("EURC"), &price14(10_702), &(NOW + 8 * DAY));
    assert_eq!(
        t.escrow
            .try_deposit_for_invoice(&t.payer, t.muxed(id), &t.quoted(id)),
        Err(Ok(WaybillError::InvalidInvoiceState))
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
    let r0 = t.escrow.release_milestone(&id, &0);
    assert_eq!(r0.payout_amount, funded / 2);
    assert_eq!(
        t.escrow.get_invoice(&id).status,
        InvoiceStatus::PartiallyReleased
    );
    let r1 = t.escrow.release_milestone(&id, &1);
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
    t.escrow.deposit_for_invoice(&t.payer, t.muxed(id), &amount);
    t.escrow.release_milestone(&id, &2);
    t.escrow.release_milestone(&id, &0);
    t.escrow.release_milestone(&id, &1);
    assert_eq!(t.bal(&t.escrow.address), 0);
    assert_eq!(t.bal(&t.contractor) + t.bal(&t.tax) + t.bal(&t.ops), amount);
}

#[test]
fn release_errors() {
    let t = T::new();
    let id = t.create(None);
    assert_eq!(
        t.escrow.try_release_milestone(&id, &0),
        Err(Ok(WaybillError::InvalidInvoiceState))
    );
    t.fund(id);
    assert_eq!(
        t.escrow.try_release_milestone(&id, &2),
        Err(Ok(WaybillError::InvalidMilestoneIndex))
    );
    t.escrow.release_milestone(&id, &0);
    assert_eq!(
        t.escrow.try_release_milestone(&id, &0),
        Err(Ok(WaybillError::MilestoneAlreadyReleased))
    );
    assert_eq!(
        t.escrow.try_release_milestone(&9_999, &0),
        Err(Ok(WaybillError::InvoiceNotFound))
    );
}

#[test]
fn release_requires_payer_auth() {
    let t = T::new();
    let id = t.create(None);
    t.fund(id);
    t.escrow.release_milestone(&id, &0);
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
    assert!(t.escrow.try_release_milestone(&id, &0).is_err());
    assert_eq!(t.escrow.get_invoice(&id).status, InvoiceStatus::Funded);
}

#[test]
fn refund_before_expiry_is_rejected() {
    let t = T::new();
    let id = t.create(None);
    t.fund(id);
    assert_eq!(
        t.escrow.try_refund_expired(&id),
        Err(Ok(WaybillError::InvoiceNotExpired))
    );
}

#[test]
fn refund_after_expiry_returns_unreleased_balance() {
    let t = T::new();
    let id = t.create(None);
    let start = t.bal(&t.payer);
    let funded = t.fund(id);
    let r0 = t.escrow.release_milestone(&id, &0);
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
        Err(Ok(WaybillError::InvalidInvoiceState))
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
    t.escrow.release_milestone(&id, &0);
    t.env.ledger().set_timestamp(NOW + 8 * DAY);
    assert_eq!(
        t.escrow.try_refund_expired(&id),
        Err(Ok(WaybillError::InvalidInvoiceState))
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
        args: (id, payer.clone(), tx_ref.clone()).into_val(&t.env),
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
    let inv = t
        .escrow
        .reconcile_direct_muxed_deposit(&id, &t.payer, &t.tx_ref(8));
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
        t.escrow
            .try_reconcile_direct_muxed_deposit(&b, &t.payer, &t.tx_ref(1)),
        Err(Ok(WaybillError::AmountTooLow))
    );
}

#[test]
fn reconcile_with_wrong_payer_is_rejected() {
    let t = T::new();
    let id = t.create(Some(t.payer.clone()));
    t.send_direct(&t.payer, id, t.quoted(id));
    let thief = Address::generate(&t.env);
    assert_eq!(
        t.escrow
            .try_reconcile_direct_muxed_deposit(&id, &thief, &t.tx_ref(1)),
        Err(Ok(WaybillError::Unauthorized))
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
    t.escrow.reconcile_direct_muxed_deposit(&a, &t.payer, &r);
    // The same transfer can never fund a second invoice.
    assert_eq!(
        t.escrow
            .try_reconcile_direct_muxed_deposit(&b, &t.payer, &r),
        Err(Ok(WaybillError::TxAlreadyReconciled))
    );
    assert_eq!(t.escrow.get_invoice(&b).status, InvoiceStatus::Draft);
    assert_eq!(WaybillError::TxAlreadyReconciled as u32, 28);
    // b's own transfer reconciles under its own tx_ref.
    t.escrow
        .reconcile_direct_muxed_deposit(&b, &t.payer, &t.tx_ref(0xB2));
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
        &symbol_short!("EURC"),
        &AMOUNT_E7,
        &t.xlm,
        &symbol_short!("XLM"),
        &150,
        &(NOW + 7 * DAY),
        &t.milestones(&[10_000]),
        &t.splits(),
    );

    // The honest victim pays their own W... address with a plain transfer.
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
    let r = t
        .escrow
        .try_reconcile_direct_muxed_deposit(&mallory_invoice, &mallory, &fake_ref);
    assert!(
        matches!(r, Err(Err(_))),
        "expected a host auth error, got {r:?}"
    );
    // No auth at all fails the same way.
    t.env.set_auths(&[]);
    assert!(matches!(
        t.escrow
            .try_reconcile_direct_muxed_deposit(&mallory_invoice, &mallory, &fake_ref),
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
    let inv = t
        .escrow
        .reconcile_direct_muxed_deposit(&victim_invoice, &victim, &real_ref);
    assert_eq!(inv.status, InvoiceStatus::Funded);
    assert_eq!(inv.payer, Some(victim.clone()));
    assert_eq!(inv.funded_amount, amount);

    // Even the arbiter cannot reuse that tx for Mallory, and nothing is left
    // in the pool for her invoice.
    t.env.mock_all_auths();
    assert_eq!(
        t.escrow
            .try_reconcile_direct_muxed_deposit(&mallory_invoice, &mallory, &real_ref),
        Err(Ok(WaybillError::TxAlreadyReconciled))
    );
    assert_eq!(
        t.escrow
            .try_reconcile_direct_muxed_deposit(&mallory_invoice, &mallory, &fake_ref),
        Err(Ok(WaybillError::AmountTooLow))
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
                .try_reconcile_direct_muxed_deposit(&id, &t.payer, &r),
            Err(Err(_))
        ));
    }
    let inv = t.escrow.get_invoice(&id);
    assert_eq!(inv.status, InvoiceStatus::Draft);
    assert_eq!(inv.payer, None);
    t.env.mock_all_auths();
    t.escrow.reconcile_direct_muxed_deposit(&id, &t.payer, &r);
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
    let inv = t
        .escrow
        .reconcile_direct_muxed_deposit(&id, &t.payer, &t.tx_ref(4));
    assert_eq!(inv.payer, Some(t.payer.clone()));
    // Locked to the true payer: a second reconcile cannot rebind it.
    let mallory = Address::generate(&t.env);
    assert_eq!(
        t.escrow
            .try_reconcile_direct_muxed_deposit(&id, &mallory, &t.tx_ref(5)),
        Err(Ok(WaybillError::InvalidInvoiceState))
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
        .try_reconcile_direct_muxed_deposit(&id, &t.payer, &r)
        .is_err());
    t.env.mock_auths(&[MockAuth {
        address: &new_arbiter,
        invoke: &invoke,
    }]);
    assert!(t
        .escrow
        .try_reconcile_direct_muxed_deposit(&id, &t.payer, &r)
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
    let ends = t.escrow.mark_milestone_delivered(&id, &0);
    assert_eq!(ends, NOW + DAY + REVIEW_WINDOW_SECS);
    let auths = t.env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, t.contractor);

    // The client cannot rug the contractor during review.
    assert_eq!(
        t.escrow.try_cancel_invoice(&id),
        Err(Ok(WaybillError::MilestonePendingReview))
    );
    t.env.ledger().set_timestamp(NOW + 7 * DAY + 1);
    assert_eq!(
        t.escrow.try_refund_expired(&id),
        Err(Ok(WaybillError::MilestonePendingReview))
    );
    // Nor can anyone claim early.
    assert_eq!(
        t.escrow.try_claim_milestone_after_review(&id, &0),
        Err(Ok(WaybillError::MilestonePendingReview))
    );

    // The window passes without a dispute: anyone can claim, no auth needed.
    t.env.ledger().set_timestamp(NOW + DAY + REVIEW_WINDOW_SECS);
    t.env.set_auths(&[]);
    let receipt = t.escrow.claim_milestone_after_review(&id, &0);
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
    assert_eq!(WaybillError::MilestonePendingReview as u32, 29);
}

#[test]
fn claim_of_last_milestone_completes_invoice_with_zero_dust() {
    let t = T::new();
    let id = t.create_with(None, &[3_333, 3_333, 3_334], AMOUNT_E7);
    let amount = t.quoted(id) + 7;
    t.escrow.deposit_for_invoice(&t.payer, t.muxed(id), &amount);
    t.escrow.release_milestone(&id, &0);
    t.escrow.release_milestone(&id, &1);
    t.escrow.mark_milestone_delivered(&id, &2);
    t.env.ledger().set_timestamp(NOW + REVIEW_WINDOW_SECS);
    t.escrow.claim_milestone_after_review(&id, &2);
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
    t.escrow.mark_milestone_delivered(&id, &0);
    t.env.ledger().set_timestamp(NOW + DAY);
    t.escrow.dispute_milestone(&id, &0);
    let auths = t.env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, t.payer);
    assert!(t.escrow.get_milestone_review(&id).get_unchecked(0).disputed);

    // Auto-claim is paused, and so is the refund.
    t.env.ledger().set_timestamp(NOW + 10 * DAY);
    assert_eq!(
        t.escrow.try_claim_milestone_after_review(&id, &0),
        Err(Ok(WaybillError::MilestoneDisputed))
    );
    assert_eq!(
        t.escrow.try_refund_expired(&id),
        Err(Ok(WaybillError::MilestoneDisputed))
    );
    assert_eq!(
        t.escrow.try_dispute_milestone(&id, &0),
        Err(Ok(WaybillError::MilestoneDisputed))
    );
    assert_eq!(WaybillError::MilestoneDisputed as u32, 30);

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
        Err(Ok(WaybillError::MilestoneAlreadyReleased))
    );
}

#[test]
fn arbiter_rejecting_dispute_lets_payer_refund_after_expiry() {
    let t = T::new();
    let id = t.create(None);
    let start = t.bal(&t.payer);
    t.fund(id);
    t.escrow.mark_milestone_delivered(&id, &0);
    t.escrow.dispute_milestone(&id, &0);
    assert_eq!(t.escrow.resolve_dispute(&id, &0, &false), None);
    let review = t.escrow.get_milestone_review(&id).get_unchecked(0);
    assert_eq!(review.delivered_at, 0);
    assert!(!review.disputed);
    assert!(!review.released);
    // Not disputed any more, so a second resolve is rejected.
    assert_eq!(
        t.escrow.try_resolve_dispute(&id, &0, &false),
        Err(Ok(WaybillError::InvalidInvoiceState))
    );
    t.env.ledger().set_timestamp(NOW + 8 * DAY);
    assert_eq!(
        t.escrow.try_claim_milestone_after_review(&id, &0),
        Err(Ok(WaybillError::MilestoneNotDelivered))
    );
    t.escrow.refund_expired(&id);
    assert_eq!(t.bal(&t.payer), start);
    assert_eq!(t.bal(&t.contractor), 0);
}

#[test]
fn dispute_blocks_refund_before_arbiter_timeout_and_unlocks_after_14_days() {
    let t = T::new();
    let id = t.create(None);
    let start = t.bal(&t.payer);
    let funded = t.fund(id);

    // Day 1: delivered. Day 2: the payer disputes. The arbiter then vanishes.
    t.env.ledger().set_timestamp(NOW + DAY);
    t.escrow.mark_milestone_delivered(&id, &0);
    let disputed_at = NOW + 2 * DAY;
    t.env.ledger().set_timestamp(disputed_at);
    t.escrow.dispute_milestone(&id, &0);
    let timeout = disputed_at + DISPUTE_TIMEOUT_SECS;
    assert_eq!(DISPUTE_TIMEOUT_SECS, 14 * DAY);

    // Expiry (day 7) has passed, but the arbiter still has time to decide.
    t.env.ledger().set_timestamp(NOW + 8 * DAY);
    assert_eq!(
        t.escrow.try_refund_expired(&id),
        Err(Ok(WaybillError::MilestoneDisputed))
    );
    t.env.ledger().set_timestamp(timeout - 1);
    assert_eq!(
        t.escrow.try_refund_expired(&id),
        Err(Ok(WaybillError::MilestoneDisputed))
    );
    assert_eq!(
        t.escrow.try_cancel_invoice(&id),
        Err(Ok(WaybillError::MilestoneDisputed))
    );

    // 14 days after the dispute the lock lapses. The automatic claim stays
    // blocked (only the arbiter can rule for the contractor) ...
    t.env.ledger().set_timestamp(timeout);
    assert_eq!(
        t.escrow.try_claim_milestone_after_review(&id, &0),
        Err(Ok(WaybillError::MilestoneDisputed))
    );
    // ... and anyone can trigger the payer's refund, with no auth at all.
    t.env.set_auths(&[]);
    let refunded = t.escrow.refund_expired(&id);
    assert!(t.env.auths().is_empty());
    assert_eq!(refunded, funded);
    assert_eq!(t.bal(&t.payer), start);
    assert_eq!(t.bal(&t.contractor) + t.bal(&t.tax) + t.bal(&t.ops), 0);
    assert_eq!(t.bal(&t.escrow.address), 0);
    assert_eq!(t.escrow.tracked_balance(&t.xlm), 0);
    let inv = t.escrow.get_invoice(&id);
    assert_eq!(inv.status, InvoiceStatus::Refunded);
    assert_eq!(inv.refunded_amount, funded);
}

#[test]
fn milestone_review_reports_dispute_timestamp_and_arbiter_timeout() {
    let t = T::new();
    let id = t.create(None);
    t.fund(id);
    let fresh = t.escrow.get_milestone_review(&id).get_unchecked(0);
    assert_eq!((fresh.disputed_at, fresh.dispute_timeout_at), (0, 0));

    t.env.ledger().set_timestamp(NOW + DAY);
    t.escrow.mark_milestone_delivered(&id, &0);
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
    assert_eq!(r0.dispute_timeout_at, NOW + 3 * DAY + DISPUTE_TIMEOUT_SECS);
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
        t.escrow.try_mark_milestone_delivered(&id, &0),
        Err(Ok(WaybillError::InvalidInvoiceState))
    );
    t.fund(id);
    assert_eq!(
        t.escrow.try_mark_milestone_delivered(&id, &5),
        Err(Ok(WaybillError::InvalidMilestoneIndex))
    );
    // Nothing delivered yet.
    assert_eq!(
        t.escrow.try_dispute_milestone(&id, &0),
        Err(Ok(WaybillError::MilestoneNotDelivered))
    );
    assert_eq!(
        t.escrow.try_claim_milestone_after_review(&id, &0),
        Err(Ok(WaybillError::MilestoneNotDelivered))
    );
    assert_eq!(WaybillError::MilestoneNotDelivered as u32, 31);
    // A non-disputed milestone cannot be resolved.
    assert_eq!(
        t.escrow.try_resolve_dispute(&id, &0, &true),
        Err(Ok(WaybillError::InvalidInvoiceState))
    );

    // Only the lead contractor can mark delivery, only the payer can dispute.
    let mallory = Address::generate(&t.env);
    let mark = milestone_invoke(&t, "mark_milestone_delivered", id, 0);
    for who in [&mallory, &t.payer, &t.tax] {
        t.env.mock_auths(&[MockAuth {
            address: who,
            invoke: &mark,
        }]);
        assert!(matches!(
            t.escrow.try_mark_milestone_delivered(&id, &0),
            Err(Err(_))
        ));
    }
    t.env.mock_auths(&[MockAuth {
        address: &t.contractor,
        invoke: &mark,
    }]);
    t.escrow.mark_milestone_delivered(&id, &0);
    t.env.mock_all_auths();
    assert_eq!(
        t.escrow.try_mark_milestone_delivered(&id, &0),
        Err(Ok(WaybillError::MilestonePendingReview))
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
        Err(Ok(WaybillError::ReviewWindowClosed))
    );
    assert_eq!(WaybillError::ReviewWindowClosed as u32, 32);

    // Delivery cannot be marked after expiry, so a contractor cannot block a
    // refund that is already due.
    t.env.ledger().set_timestamp(NOW);
    let other = t.create(None);
    t.fund(other);
    t.env.ledger().set_timestamp(NOW + 7 * DAY + 1);
    assert_eq!(
        t.escrow.try_mark_milestone_delivered(&other, &0),
        Err(Ok(WaybillError::InvalidInvoiceState))
    );
    assert!(t.escrow.try_refund_expired(&other).is_ok());
}

#[test]
fn payer_can_still_release_a_delivered_or_disputed_milestone_early() {
    let t = T::new();
    let id = t.create(None);
    t.fund(id);
    t.escrow.mark_milestone_delivered(&id, &0);
    t.escrow.release_milestone(&id, &0);
    t.escrow.mark_milestone_delivered(&id, &1);
    t.escrow.dispute_milestone(&id, &1);
    t.escrow.release_milestone(&id, &1);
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
        &150,
        &(NOW + DAY),
        &t.milestones(&[10_000]),
        &t.splits(),
    );
    assert_eq!(t.quoted(id), 1_000_000_000);
    t.escrow
        .deposit_for_invoice(&t.payer, t.muxed(id), &1_000_000_000);
    t.escrow.release_milestone(&id, &0);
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
    t.escrow.deposit_for_invoice(&account, t.muxed(id), &amount);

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
    let receipt = t.escrow.release_milestone(&id, &0);
    assert_eq!(receipt.payout_amount, amount / 2);
    assert_eq!(
        PasskeyAccountClient::new(&t.env, &account)
            .get_signer()
            .auth_count,
        1
    );
    // The same signed entry cannot be replayed for the second milestone.
    assert!(t.escrow.try_release_milestone(&id, &1).is_err());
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

extern crate std;

use soroban_sdk::{
    symbol_short,
    testutils::{Address as _, Ledger},
    Address, Env,
};
use waybill_types::test_support::{price14, MockReflector, MockReflectorClient};
use waybill_types::WaybillError;

use crate::{FxGuard, FxGuardClient};

const NOW: u64 = 1_800_000_000;

struct Setup {
    env: Env,
    oracle: MockReflectorClient<'static>,
    guard: FxGuardClient<'static>,
}

fn setup() -> Setup {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(NOW);
    let oracle_id = env.register(MockReflector, ());
    let oracle = MockReflectorClient::new(&env, &oracle_id);
    oracle.set_price(&symbol_short!("EURC"), &price14(10_702), &NOW);
    oracle.set_price(&symbol_short!("USDC"), &price14(9_997), &NOW);
    oracle.set_price(&symbol_short!("XLM"), &price14(3_000), &NOW);
    oracle.set_price(&symbol_short!("USDT"), &price14(10_001), &NOW);
    let admin = Address::generate(&env);
    let guard_id = env.register(FxGuard, (admin, oracle_id, 900u64, 200u32));
    let guard = FxGuardClient::new(&env, &guard_id);
    Setup { env, oracle, guard }
}

#[test]
fn constructor_rejects_invalid_params() {
    let env = Env::default();
    let admin = Address::generate(&env);
    let oracle = Address::generate(&env);
    let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        env.register(FxGuard, (admin, oracle, 0u64, 200u32));
    }));
    assert!(res.is_err());
}

#[test]
fn usd_price_is_normalized_to_e7() {
    let s = setup();
    let p = s.guard.get_usd_price(&symbol_short!("EURC"));
    assert_eq!(p.usd_e7, 10_702_000);
    assert_eq!(p.decimals, 14);
    assert_eq!(p.timestamp, NOW);
}

#[test]
fn quote_eur_to_xlm_rounds_up() {
    let s = setup();
    // 250 EUR at 1.0702 USD paid in XLM at 0.3000 USD:
    // 250e7 * 1.0702e7 / 0.3e7 = 8_918_333_333.33 -> 8_918_333_334.
    let q = s.guard.quote_settlement(
        &symbol_short!("EURC"),
        &2_500_000_000,
        &symbol_short!("XLM"),
    );
    assert_eq!(q.pay_amount_stroops, 8_918_333_334);
    assert_eq!(q.invoice_usd_e7, 2_675_500_000);
    assert_eq!(q.invoice_price_e7, 10_702_000);
    assert_eq!(q.pay_usd_e7, 3_000_000);
    assert_eq!(q.fx_rate_e7, 35_673_333);
    assert_eq!(q.oracle_timestamp, NOW);
}

#[test]
fn quote_same_currency_is_identity() {
    let s = setup();
    let q = s.guard.quote_settlement(
        &symbol_short!("USDC"),
        &1_000_000_000,
        &symbol_short!("USDC"),
    );
    assert_eq!(q.pay_amount_stroops, 1_000_000_000);
    assert_eq!(q.fx_rate_e7, 10_000_000);
}

#[test]
fn quote_usd_to_usdc() {
    let s = setup();
    let q = s.guard.quote_settlement(
        &symbol_short!("EURC"),
        &1_000_000_000,
        &symbol_short!("USDC"),
    );
    // 100 EUR * 1.0702 / 0.9997 = 107.0521156... -> rounded up.
    assert_eq!(q.pay_amount_stroops, 1_070_521_157);
}

#[test]
fn stale_price_is_rejected() {
    let s = setup();
    s.env.ledger().set_timestamp(NOW + 901);
    let r = s.guard.try_get_usd_price(&symbol_short!("XLM"));
    assert_eq!(r, Err(Ok(WaybillError::StaleOraclePrice)));
    let q = s
        .guard
        .try_quote_settlement(&symbol_short!("EURC"), &100, &symbol_short!("XLM"));
    assert_eq!(q, Err(Ok(WaybillError::StaleOraclePrice)));
}

#[test]
fn price_at_staleness_boundary_is_accepted() {
    let s = setup();
    s.env.ledger().set_timestamp(NOW + 900);
    assert!(s.guard.try_get_usd_price(&symbol_short!("XLM")).is_ok());
}

#[test]
fn future_dated_price_beyond_skew_is_rejected() {
    let s = setup();
    s.oracle
        .set_price(&symbol_short!("XLM"), &price14(3_000), &(NOW + 61));
    assert_eq!(
        s.guard.try_get_usd_price(&symbol_short!("XLM")),
        Err(Ok(WaybillError::FuturePriceTimestamp))
    );
    assert_eq!(
        s.guard
            .try_quote_settlement(&symbol_short!("EURC"), &100, &symbol_short!("XLM")),
        Err(Ok(WaybillError::FuturePriceTimestamp))
    );
    assert!(s.guard.health().stale);
}

#[test]
fn future_dated_price_within_skew_is_accepted() {
    let s = setup();
    s.oracle
        .set_price(&symbol_short!("XLM"), &price14(3_000), &(NOW + 30));
    assert_eq!(
        s.guard.get_usd_price(&symbol_short!("XLM")).timestamp,
        NOW + 30
    );
    assert!(s
        .guard
        .try_quote_settlement(&symbol_short!("EURC"), &100, &symbol_short!("XLM"))
        .is_ok());
    assert!(!s.guard.health().stale);
}

#[test]
fn usdc_depeg_is_rejected() {
    let s = setup();
    s.oracle
        .set_price(&symbol_short!("USDC"), &price14(9_700), &NOW);
    assert_eq!(
        s.guard.try_get_usd_price(&symbol_short!("USDC")),
        Err(Ok(WaybillError::StablecoinDepegged))
    );
    assert_eq!(
        s.guard
            .try_quote_settlement(&symbol_short!("EURC"), &100, &symbol_short!("USDC")),
        Err(Ok(WaybillError::StablecoinDepegged))
    );
}

#[test]
fn usdt_depeg_is_rejected() {
    let s = setup();
    s.oracle
        .set_price(&symbol_short!("USDT"), &price14(10_300), &NOW);
    assert_eq!(
        s.guard.try_get_usd_price(&symbol_short!("USDT")),
        Err(Ok(WaybillError::StablecoinDepegged))
    );
}

#[test]
fn non_stablecoin_is_not_peg_checked() {
    let s = setup();
    s.oracle
        .set_price(&symbol_short!("XLM"), &price14(5_000), &NOW);
    assert_eq!(
        s.guard.get_usd_price(&symbol_short!("XLM")).usd_e7,
        5_000_000
    );
}

#[test]
fn missing_price_is_oracle_unavailable() {
    let s = setup();
    s.oracle.remove_price(&symbol_short!("EURC"));
    assert_eq!(
        s.guard.try_get_usd_price(&symbol_short!("EURC")),
        Err(Ok(WaybillError::OracleUnavailable))
    );
}

#[test]
fn zero_amount_quote_is_rejected() {
    let s = setup();
    assert_eq!(
        s.guard
            .try_quote_settlement(&symbol_short!("EURC"), &0, &symbol_short!("XLM")),
        Err(Ok(WaybillError::AmountTooLow))
    );
}

#[test]
fn oracle_decimals_are_respected() {
    let s = setup();
    s.oracle.set_decimals(&7);
    s.oracle.set_price(&symbol_short!("XLM"), &2_500_000, &NOW);
    assert_eq!(
        s.guard.get_usd_price(&symbol_short!("XLM")).usd_e7,
        2_500_000
    );
}

#[test]
fn health_reports_all_three_prices() {
    let s = setup();
    let h = s.guard.health();
    assert_eq!(h.xlm_usd_e7, 3_000_000);
    assert_eq!(h.usdc_usd_e7, 9_997_000);
    assert_eq!(h.eurc_usd_e7, 10_702_000);
    assert!(h.usdc_depeg_healthy);
    assert!(!h.stale);
    s.env.ledger().set_timestamp(NOW + 10_000);
    assert!(s.guard.health().stale);
}

#[test]
fn update_config_requires_admin_and_validates() {
    let s = setup();
    let oracle = s.guard.get_config().oracle;
    let cfg = s.guard.update_config(&oracle, &600, &100);
    assert_eq!(cfg.max_staleness_secs, 600);
    assert_eq!(s.env.auths().len(), 1);
    assert_eq!(
        s.guard.try_update_config(&oracle, &0, &100),
        Err(Ok(WaybillError::InvalidExpiry))
    );
}

#[test]
#[should_panic]
fn update_config_without_auth_fails() {
    let env = Env::default();
    let oracle_id = env.register(MockReflector, ());
    let admin = Address::generate(&env);
    let guard_id = env.register(FxGuard, (admin, oracle_id.clone(), 900u64, 200u32));
    FxGuardClient::new(&env, &guard_id).update_config(&oracle_id, &600, &100);
}

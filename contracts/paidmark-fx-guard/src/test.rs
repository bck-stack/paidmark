extern crate std;

use paidmark_types::test_support::{
    price14, price8, MockChainlink, MockChainlinkClient, MockRedStone, MockRedStoneClient,
    MockReflector, MockReflectorClient,
};
use paidmark_types::PaidmarkError;
use soroban_sdk::{
    symbol_short,
    testutils::{Address as _, Ledger},
    Address, Env, String,
};

use crate::{FxConfig, FxGuard, FxGuardClient};

const NOW: u64 = 1_800_000_000;

struct Setup {
    env: Env,
    oracle: MockReflectorClient<'static>,
    fiat: MockReflectorClient<'static>,
    redstone: MockRedStoneClient<'static>,
    chainlink: MockChainlinkClient<'static>,
    guard: FxGuardClient<'static>,
}

fn s(env: &Env, v: &str) -> String {
    String::from_str(env, v)
}

/// One oracle for everything, and the windows the deployed guard uses.
fn config(admin: &Address, oracle: &Address) -> FxConfig {
    FxConfig {
        admin: admin.clone(),
        crypto_oracle: oracle.clone(),
        fiat_oracle: oracle.clone(),
        secondary_oracle: oracle.clone(),
        eur_secondary_oracle: oracle.clone(),
        max_staleness_secs: 900,
        fiat_max_staleness_secs: 3_600,
        secondary_max_staleness_secs: 43_200,
        eur_secondary_window_secs: 90_000,
        depeg_tolerance_bps: 200,
        max_deviation_bps: 200,
    }
}

/// Crypto feed: XLM 0.3000, USDC 0.9997, USDT 1.0001, EURC token 1.0650.
/// Fiat feed: real EUR/USD 1.0702. RedStone: XLM 0.3003, USDC 0.9998.
/// Chainlink: EURC/USD 1.0710.
fn setup() -> Setup {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(NOW);
    let oracle_id = env.register(MockReflector, ());
    let oracle = MockReflectorClient::new(&env, &oracle_id);
    oracle.set_price(&symbol_short!("EURC"), &price14(10_650), &NOW);
    oracle.set_price(&symbol_short!("USDC"), &price14(9_997), &NOW);
    oracle.set_price(&symbol_short!("XLM"), &price14(3_000), &NOW);
    oracle.set_price(&symbol_short!("USDT"), &price14(10_001), &NOW);
    let fiat_id = env.register(MockReflector, ());
    let fiat = MockReflectorClient::new(&env, &fiat_id);
    fiat.set_price(&symbol_short!("EUR"), &price14(10_702), &NOW);
    fiat.set_price(&symbol_short!("GBP"), &price14(12_650), &NOW);
    let redstone_id = env.register(MockRedStone, ());
    let redstone = MockRedStoneClient::new(&env, &redstone_id);
    redstone.set_price(&s(&env, "XLM"), &price8(3_003), &(NOW - 600));
    redstone.set_price(&s(&env, "USDC"), &price8(9_998), &(NOW - 600));
    let chainlink_id = env.register(MockChainlink, ());
    let chainlink = MockChainlinkClient::new(&env, &chainlink_id);
    chainlink.set_eurc(&(price8(10_710) as i128), &(NOW - 3_600));
    let admin = Address::generate(&env);
    let guard_id = env.register(
        FxGuard,
        (FxConfig {
            fiat_oracle: fiat_id,
            secondary_oracle: redstone_id,
            eur_secondary_oracle: chainlink_id,
            ..config(&admin, &oracle_id)
        },),
    );
    let guard = FxGuardClient::new(&env, &guard_id);
    Setup {
        env,
        oracle,
        fiat,
        redstone,
        chainlink,
        guard,
    }
}

#[test]
fn constructor_rejects_invalid_params() {
    let env = Env::default();
    let a = Address::generate(&env);
    let good = config(&a, &a);
    let bad: [fn(&mut FxConfig); 8] = [
        |c| c.max_staleness_secs = 0,
        |c| c.max_staleness_secs = 86_401,
        |c| c.fiat_max_staleness_secs = 0,
        |c| c.secondary_max_staleness_secs = 90_001,
        |c| c.eur_secondary_window_secs = 90_001,
        |c| c.depeg_tolerance_bps = 0,
        |c| c.max_deviation_bps = 0,
        |c| c.max_deviation_bps = 2_001,
    ];
    env.register(FxGuard, (good.clone(),));
    for change in bad {
        let mut c = good.clone();
        change(&mut c);
        let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            env.register(FxGuard, (c.clone(),));
        }));
        assert!(res.is_err(), "{c:?}");
    }
}

/// Two fresh prices that show EURC away from the euro stop the one to one
/// rate; one price alone, or an old one, does not.
#[test]
fn eurc_that_lost_its_peg_is_not_taken_for_a_euro() {
    let t = setup();
    let quote = || {
        t.guard.try_quote_settlement(
            &symbol_short!("EUR"),
            &1_000_000_000,
            &symbol_short!("EURC"),
        )
    };
    assert!(quote().unwrap().unwrap().confirmed);
    t.chainlink.set_eurc(&(price8(9_000) as i128), &(NOW - 60));
    assert_eq!(quote(), Err(Ok(PaidmarkError::OracleDivergence)));
    t.chainlink
        .set_eurc(&(price8(9_000) as i128), &(NOW - 90_001));
    let q = quote().unwrap().unwrap();
    assert_eq!((q.pay_amount_stroops, q.confirmed), (1_000_000_000, false));
}

#[test]
fn eur_in_eurc_is_face_value_with_and_without_prices() {
    let t = setup();
    let quote = |t: &Setup| {
        t.guard.quote_settlement(
            &symbol_short!("EUR"),
            &1_000_000_001,
            &symbol_short!("EURC"),
        )
    };
    let q = quote(&t);
    assert_eq!(q.pay_amount_stroops, 1_000_000_001);
    assert_eq!(q.fx_rate_e7, 10_000_000);
    assert_eq!(q.invoice_usd_e7, 1_070_200_001);
    assert_eq!(q.oracle_timestamp, NOW);
    t.fiat.remove_price(&symbol_short!("EUR"));
    let q = quote(&t);
    assert_eq!(q.pay_amount_stroops, 1_000_000_001);
    assert_eq!((q.invoice_usd_e7, q.oracle_timestamp), (0, 0));
    // Only the euro is redeemable one to one: other pairs still need a price.
    assert!(t
        .guard
        .try_quote_settlement(
            &symbol_short!("USDC"),
            &1_000_000_000,
            &symbol_short!("EURC")
        )
        .is_ok());
    assert_eq!(
        t.guard.try_quote_settlement(
            &symbol_short!("EUR"),
            &1_000_000_000,
            &symbol_short!("USDC")
        ),
        Err(Ok(PaidmarkError::OracleUnavailable))
    );
}

#[test]
fn eur_uses_the_real_fiat_rate_not_the_eurc_token() {
    let t = setup();
    let eur = t.guard.get_usd_price(&symbol_short!("EUR"));
    assert_eq!(eur.usd_e7, 10_702_000);
    assert_eq!(eur.decimals, 14);
    assert_eq!(eur.timestamp, NOW);
    // The EURC token keeps its own crypto-feed price.
    assert_eq!(
        t.guard.get_usd_price(&symbol_short!("EURC")).usd_e7,
        10_650_000
    );
    // Changing the token price does not move an EUR quote.
    t.oracle
        .set_price(&symbol_short!("EURC"), &price14(9_000), &NOW);
    let q = t.guard.quote_settlement(
        &symbol_short!("EUR"),
        &1_000_000_000,
        &symbol_short!("USDC"),
    );
    assert_eq!(q.invoice_price_e7, 10_702_000);
    // 100 EUR * 1.0702 / 0.9997 = 107.0521156... -> rounded up.
    assert_eq!(q.pay_amount_stroops, 1_070_521_157);
}

#[test]
fn quote_eur_to_xlm_rounds_up() {
    let t = setup();
    // 250 EUR at 1.0702 USD paid in XLM at 0.3000 USD:
    // 250e7 * 1.0702e7 / 0.3e7 = 8_918_333_333.33 -> 8_918_333_334.
    let q = t
        .guard
        .quote_settlement(&symbol_short!("EUR"), &2_500_000_000, &symbol_short!("XLM"));
    assert_eq!(q.pay_amount_stroops, 8_918_333_334);
    assert_eq!(q.invoice_usd_e7, 2_675_500_000);
    assert_eq!(q.invoice_price_e7, 10_702_000);
    assert_eq!(q.pay_usd_e7, 3_000_000);
    assert_eq!(q.fx_rate_e7, 35_673_333);
    assert_eq!(q.oracle_timestamp, NOW);
}

#[test]
fn quote_same_currency_is_identity() {
    let t = setup();
    let q = t.guard.quote_settlement(
        &symbol_short!("USDC"),
        &1_000_000_000,
        &symbol_short!("USDC"),
    );
    assert_eq!(q.pay_amount_stroops, 1_000_000_000);
    assert_eq!(q.fx_rate_e7, 10_000_000);
}

#[test]
fn other_fiat_currencies_use_the_fiat_feed() {
    let t = setup();
    assert_eq!(
        t.guard.get_usd_price(&symbol_short!("GBP")).usd_e7,
        12_650_000
    );
    // CHF has no price in the mock fiat feed and is never read from the crypto feed.
    t.oracle
        .set_price(&symbol_short!("CHF"), &price14(11_000), &NOW);
    assert_eq!(
        t.guard.try_get_usd_price(&symbol_short!("CHF")),
        Err(Ok(PaidmarkError::OracleUnavailable))
    );
}

#[test]
fn fiat_feed_has_its_own_staleness_window() {
    let t = setup();
    // 1,000 s: past the 900 s crypto window, inside the 3,600 s fiat window.
    t.env.ledger().set_timestamp(NOW + 1_000);
    assert!(t.guard.try_get_usd_price(&symbol_short!("EUR")).is_ok());
    assert_eq!(
        t.guard.try_get_usd_price(&symbol_short!("XLM")),
        Err(Ok(PaidmarkError::StaleOraclePrice))
    );
    t.env.ledger().set_timestamp(NOW + 3_601);
    assert_eq!(
        t.guard.try_get_usd_price(&symbol_short!("EUR")),
        Err(Ok(PaidmarkError::StaleOraclePrice))
    );
}

#[test]
fn redstone_divergence_beyond_limit_is_rejected() {
    let t = setup();
    // RedStone XLM 0.3100 vs Reflector 0.3000: 333 bps apart, limit 200.
    t.redstone
        .set_price(&s(&t.env, "XLM"), &price8(3_100), &(NOW - 60));
    assert_eq!(
        t.guard.try_get_usd_price(&symbol_short!("XLM")),
        Err(Ok(PaidmarkError::OracleDivergence))
    );
    assert_eq!(
        t.guard
            .try_quote_settlement(&symbol_short!("EUR"), &100, &symbol_short!("XLM")),
        Err(Ok(PaidmarkError::OracleDivergence))
    );
    assert_eq!(PaidmarkError::OracleDivergence as u32, 33);
    let h = t.guard.health();
    assert!(h.diverged);
    assert_eq!(h.xlm_deviation_bps, 333);
    // USDC is checked on its own feed too.
    t.redstone
        .set_price(&s(&t.env, "XLM"), &price8(3_003), &(NOW - 60));
    t.redstone
        .set_price(&s(&t.env, "USDC"), &price8(9_700), &(NOW - 60));
    assert_eq!(
        t.guard
            .try_quote_settlement(&symbol_short!("EUR"), &100, &symbol_short!("USDC")),
        Err(Ok(PaidmarkError::OracleDivergence))
    );
}

#[test]
fn redstone_within_limit_is_accepted() {
    let t = setup();
    // RedStone XLM 0.3059 vs Reflector 0.3000: 196 bps, inside 200.
    t.redstone
        .set_price(&s(&t.env, "XLM"), &price8(3_059), &(NOW - 60));
    assert_eq!(
        t.guard.get_usd_price(&symbol_short!("XLM")).usd_e7,
        3_000_000
    );
    let h = t.guard.health();
    assert!(!h.diverged);
    assert_eq!(h.xlm_deviation_bps, 196);
}

#[test]
fn stale_or_missing_redstone_price_skips_the_cross_check() {
    let t = setup();
    // A diverging but day-old RedStone price is ignored.
    t.redstone
        .set_price(&s(&t.env, "XLM"), &price8(5_000), &(NOW - 90_001));
    assert!(t.guard.try_get_usd_price(&symbol_short!("XLM")).is_ok());
    assert!(!t.guard.health().diverged);
    assert!(!t.guard.health().secondary_fresh);
    // A RedStone price further than 60 s in the future is not trusted either.
    t.redstone
        .set_price(&s(&t.env, "XLM"), &price8(5_000), &(NOW + 120));
    assert!(t.guard.try_get_usd_price(&symbol_short!("XLM")).is_ok());
    // A feed the adapter does not know (it traps) is skipped.
    t.redstone.remove_price(&s(&t.env, "XLM"));
    assert!(t.guard.try_get_usd_price(&symbol_short!("XLM")).is_ok());
    assert_eq!(t.guard.get_secondary_price(&symbol_short!("XLM")), None);
    assert_eq!(t.guard.health().secondary_xlm_usd_e7, 0);
}

#[test]
fn redstone_price_is_normalized_from_8_decimals_and_ms() {
    let t = setup();
    let p = t
        .guard
        .get_secondary_price(&symbol_short!("XLM"))
        .expect("price");
    assert_eq!(p.usd_e7, 3_003_000);
    assert_eq!(p.decimals, 8);
    assert_eq!(p.timestamp, NOW - 600);
    // GBP has no second source.
    assert_eq!(t.guard.get_secondary_price(&symbol_short!("GBP")), None);
}

#[test]
fn chainlink_is_the_second_source_for_eur() {
    let t = setup();
    let p = t
        .guard
        .get_secondary_price(&symbol_short!("EUR"))
        .expect("price");
    assert_eq!(p.symbol, symbol_short!("EUR"));
    assert_eq!(p.usd_e7, 10_710_000);
    assert_eq!(p.decimals, 8);
    assert_eq!(p.timestamp, NOW - 3_600);
    // The quote still uses the Reflector fiat rate.
    assert_eq!(
        t.guard.get_usd_price(&symbol_short!("EUR")).usd_e7,
        10_702_000
    );
}

#[test]
fn eur_divergence_from_chainlink_is_rejected() {
    let t = setup();
    // The fiat feed alone moves to 1.1000: 263 bps away from Chainlink.
    t.fiat
        .set_price(&symbol_short!("EUR"), &price14(11_000), &NOW);
    assert_eq!(
        t.guard.try_get_usd_price(&symbol_short!("EUR")),
        Err(Ok(PaidmarkError::OracleDivergence))
    );
    assert_eq!(
        t.guard
            .try_quote_settlement(&symbol_short!("EUR"), &100, &symbol_short!("USDC")),
        Err(Ok(PaidmarkError::OracleDivergence))
    );
    let h = t.guard.health();
    assert!(h.diverged);
    assert_eq!(h.eur_deviation_bps, 263);
    assert_eq!(h.xlm_deviation_bps, 10);
    // Quotes without EUR keep working.
    assert!(t
        .guard
        .try_quote_settlement(&symbol_short!("XLM"), &100, &symbol_short!("USDC"))
        .is_ok());
    // Once Chainlink confirms the move, EUR quotes work again.
    t.chainlink.set_eurc(&(price8(11_010) as i128), &(NOW - 10));
    assert_eq!(
        t.guard.get_usd_price(&symbol_short!("EUR")).usd_e7,
        11_000_000
    );
    assert!(!t.guard.health().diverged);
}

#[test]
fn stale_or_missing_chainlink_price_skips_the_cross_check() {
    let t = setup();
    t.chainlink
        .set_eurc(&(price8(20_000) as i128), &(NOW - 90_001));
    assert!(t.guard.try_get_usd_price(&symbol_short!("EUR")).is_ok());
    let h = t.guard.health();
    assert!(!h.diverged);
    assert!(!h.secondary_eur_fresh);
    // A price further than 60 s in the future is not trusted either.
    t.chainlink
        .set_eurc(&(price8(20_000) as i128), &(NOW + 120));
    assert!(t.guard.try_get_usd_price(&symbol_short!("EUR")).is_ok());
    // An unusable answer and a proxy without a round are skipped.
    t.chainlink.set_eurc(&0, &NOW);
    assert!(t.guard.try_get_usd_price(&symbol_short!("EUR")).is_ok());
    assert_eq!(t.guard.get_secondary_price(&symbol_short!("EUR")), None);
    let c = t.guard.get_config();
    let empty = t.env.register(MockChainlink, ());
    t.guard.update_config(&FxConfig {
        eur_secondary_oracle: empty,
        ..c
    });
    assert!(t.guard.try_get_usd_price(&symbol_short!("EUR")).is_ok());
    assert_eq!(t.guard.health().secondary_eur_usd_e7, 0);
}

#[test]
fn stale_price_is_rejected() {
    let t = setup();
    t.env.ledger().set_timestamp(NOW + 901);
    let r = t.guard.try_get_usd_price(&symbol_short!("XLM"));
    assert_eq!(r, Err(Ok(PaidmarkError::StaleOraclePrice)));
    let q = t
        .guard
        .try_quote_settlement(&symbol_short!("EUR"), &100, &symbol_short!("XLM"));
    assert_eq!(q, Err(Ok(PaidmarkError::StaleOraclePrice)));
}

#[test]
fn price_at_staleness_boundary_is_accepted() {
    let t = setup();
    t.env.ledger().set_timestamp(NOW + 900);
    assert!(t.guard.try_get_usd_price(&symbol_short!("XLM")).is_ok());
}

#[test]
fn future_dated_price_beyond_skew_is_rejected() {
    let t = setup();
    t.oracle
        .set_price(&symbol_short!("XLM"), &price14(3_000), &(NOW + 61));
    assert_eq!(
        t.guard.try_get_usd_price(&symbol_short!("XLM")),
        Err(Ok(PaidmarkError::FuturePriceTimestamp))
    );
    assert_eq!(
        t.guard
            .try_quote_settlement(&symbol_short!("EUR"), &100, &symbol_short!("XLM")),
        Err(Ok(PaidmarkError::FuturePriceTimestamp))
    );
    assert!(t.guard.health().stale);
    t.oracle
        .set_price(&symbol_short!("XLM"), &price14(3_000), &NOW);
    t.fiat
        .set_price(&symbol_short!("EUR"), &price14(10_702), &(NOW + 61));
    assert_eq!(
        t.guard.try_get_usd_price(&symbol_short!("EUR")),
        Err(Ok(PaidmarkError::FuturePriceTimestamp))
    );
    assert!(t.guard.health().stale);
}

#[test]
fn future_dated_price_within_skew_is_accepted() {
    let t = setup();
    t.oracle
        .set_price(&symbol_short!("XLM"), &price14(3_000), &(NOW + 30));
    assert_eq!(
        t.guard.get_usd_price(&symbol_short!("XLM")).timestamp,
        NOW + 30
    );
    assert!(t
        .guard
        .try_quote_settlement(&symbol_short!("EUR"), &100, &symbol_short!("XLM"))
        .is_ok());
    assert!(!t.guard.health().stale);
}

#[test]
fn usdc_depeg_is_rejected() {
    let t = setup();
    t.oracle
        .set_price(&symbol_short!("USDC"), &price14(9_700), &NOW);
    assert_eq!(
        t.guard.try_get_usd_price(&symbol_short!("USDC")),
        Err(Ok(PaidmarkError::StablecoinDepegged))
    );
    assert_eq!(
        t.guard
            .try_quote_settlement(&symbol_short!("EUR"), &100, &symbol_short!("USDC")),
        Err(Ok(PaidmarkError::StablecoinDepegged))
    );
}

#[test]
fn usdt_depeg_is_rejected() {
    let t = setup();
    t.oracle
        .set_price(&symbol_short!("USDT"), &price14(10_300), &NOW);
    assert_eq!(
        t.guard.try_get_usd_price(&symbol_short!("USDT")),
        Err(Ok(PaidmarkError::StablecoinDepegged))
    );
}

#[test]
fn non_stablecoin_is_not_peg_checked() {
    let t = setup();
    t.oracle
        .set_price(&symbol_short!("XLM"), &price14(5_000), &NOW);
    t.redstone
        .set_price(&s(&t.env, "XLM"), &price8(5_000), &NOW);
    assert_eq!(
        t.guard.get_usd_price(&symbol_short!("XLM")).usd_e7,
        5_000_000
    );
}

#[test]
fn missing_price_is_oracle_unavailable() {
    let t = setup();
    t.fiat.remove_price(&symbol_short!("EUR"));
    assert_eq!(
        t.guard.try_get_usd_price(&symbol_short!("EUR")),
        Err(Ok(PaidmarkError::OracleUnavailable))
    );
}

#[test]
fn zero_amount_quote_is_rejected() {
    let t = setup();
    assert_eq!(
        t.guard
            .try_quote_settlement(&symbol_short!("EUR"), &0, &symbol_short!("XLM")),
        Err(Ok(PaidmarkError::AmountTooLow))
    );
}

#[test]
fn oracle_decimals_are_respected() {
    let t = setup();
    t.oracle.set_decimals(&7);
    t.oracle.set_price(&symbol_short!("XLM"), &2_500_000, &NOW);
    t.redstone
        .set_price(&s(&t.env, "XLM"), &price8(2_500), &NOW);
    assert_eq!(
        t.guard.get_usd_price(&symbol_short!("XLM")).usd_e7,
        2_500_000
    );
}

#[test]
fn health_reports_every_source() {
    let t = setup();
    let h = t.guard.health();
    assert_eq!(h.xlm_usd_e7, 3_000_000);
    assert_eq!(h.usdc_usd_e7, 9_997_000);
    assert_eq!(h.eur_usd_e7, 10_702_000);
    assert_eq!(h.fiat_timestamp, NOW);
    assert_eq!(h.secondary_xlm_usd_e7, 3_003_000);
    assert_eq!(h.secondary_usdc_usd_e7, 9_998_000);
    assert_eq!(h.secondary_timestamp, NOW - 600);
    assert!(h.secondary_fresh);
    assert_eq!(h.xlm_deviation_bps, 10);
    assert_eq!(h.usdc_deviation_bps, 1);
    assert_eq!(h.secondary_eur_usd_e7, 10_710_000);
    assert_eq!(h.secondary_eur_timestamp, NOW - 3_600);
    assert!(h.secondary_eur_fresh);
    assert_eq!(h.eur_deviation_bps, 7);
    assert_eq!(h.max_deviation_bps, 200);
    assert_eq!(h.fiat_max_staleness_secs, 3_600);
    assert!(!h.diverged);
    assert!(h.usdc_depeg_healthy);
    assert!(!h.stale);
    t.env.ledger().set_timestamp(NOW + 10_000);
    assert!(t.guard.health().stale);
}

#[test]
fn update_config_requires_admin_and_validates() {
    let t = setup();
    let c = t.guard.get_config();
    let next = FxConfig {
        // Another admin in the new settings is ignored.
        admin: Address::generate(&t.env),
        max_staleness_secs: 600,
        max_deviation_bps: 150,
        ..c.clone()
    };
    let cfg = t.guard.update_config(&next);
    assert_eq!(t.env.auths().len(), 1);
    assert_eq!(cfg.max_staleness_secs, 600);
    assert_eq!(cfg.max_deviation_bps, 150);
    assert_eq!(cfg.admin, c.admin);
    assert_eq!(
        t.guard.try_update_config(&FxConfig {
            max_staleness_secs: 0,
            ..next
        }),
        Err(Ok(PaidmarkError::InvalidExpiry))
    );
}

#[test]
#[should_panic]
fn update_config_without_auth_fails() {
    let env = Env::default();
    let oracle_id = env.register(MockReflector, ());
    let admin = Address::generate(&env);
    let c = config(&admin, &oracle_id);
    let guard_id = env.register(FxGuard, (c.clone(),));
    FxGuardClient::new(&env, &guard_id).update_config(&c);
}

/// One source alone may price up to 1,000 USD; above that a second one has to confirm it.
#[test]
fn a_large_quote_needs_two_price_sources() {
    let t = setup();
    let eur = symbol_short!("EUR");
    let xlm = symbol_short!("XLM");
    let usdc = symbol_short!("USDC");
    let small = 900 * 10_000_000;
    let large = 1_000 * 10_000_000;
    assert!(t.guard.try_quote_settlement(&eur, &large, &xlm).is_ok());

    t.redstone.remove_price(&s(&t.env, "XLM"));
    assert!(t.guard.try_quote_settlement(&eur, &small, &xlm).is_ok());
    assert_eq!(
        t.guard.try_quote_settlement(&eur, &large, &xlm),
        Err(Ok(PaidmarkError::SecondPriceMissing))
    );
    // The missing price is not part of this pair, and 1 EUR stays 1 EURC without any price.
    assert!(t.guard.try_quote_settlement(&eur, &large, &usdc).is_ok());
    assert!(t
        .guard
        .try_quote_settlement(&eur, &large, &symbol_short!("EURC"))
        .is_ok());

    // The dollar is the unit of every price, so it has no second source to miss.
    let usd = symbol_short!("USD");
    t.oracle.set_price(&usd, &price14(10_000), &NOW);
    assert!(t
        .guard
        .try_quote_settlement(&usd, &(5_000 * 10_000_000), &usdc)
        .is_ok());

    // Without the second EUR price, the invoice side is unconfirmed as well.
    t.chainlink
        .set_eurc(&(price8(10_710) as i128), &(NOW - 90_001));
    assert_eq!(
        t.guard.try_quote_settlement(&eur, &large, &usdc),
        Err(Ok(PaidmarkError::SecondPriceMissing))
    );
}

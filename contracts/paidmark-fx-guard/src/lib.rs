//! `paidmark-fx-guard`: FX guard with a second oracle for every price it uses.
//!
//! - Crypto prices (`XLM`, `USDC`, ...) come from the Reflector SEP-40
//!   crypto feed.
//! - Fiat prices (`EUR`, `GBP`, ...) come from the Reflector fiat FX feed,
//!   so an EUR invoice is priced at the real EUR/USD rate, not at the price
//!   of a EUR stablecoin token.
//! - `XLM` and `USDC` are cross-checked against the RedStone adapter, and
//!   `EUR` against the Chainlink EURC/USD feed: when both prices are fresh
//!   and further apart than `max_deviation_bps`, the quote fails with
//!   `OracleDivergence`. A missing or stale second price skips the
//!   cross-check for quotes up to 1,000 USD, so an outage does not stop small
//!   payments; a larger quote fails with `SecondPriceMissing`.
//!
//! - A `EUR` invoice paid in `EURC` needs no exchange rate: `EURC` is
//!   redeemable one to one for euros, so the client pays the face amount and
//!   an oracle outage cannot stop the payment. The prices report the USD
//!   value (0 while they are unavailable), and they guard the token: when both
//!   are fresh and `EURC` has moved away from the euro, the quote is refused.
//!
//! - The second sources update at their own pace, so each has its own window.
//!   On Testnet RedStone writes `XLM` and `USDC` every few hours at the
//!   latest, Chainlink writes `EURC` once in 24 hours when it moves little.
//!   No oracle on Stellar publishes a second price for the other fiat
//!   currencies: they are quoted up to 1,000 USD.
//!
//! Every price is normalized to 7-decimal USD, must lie inside
//! `[now - staleness, now + 60 s]`, USDC and USDT must stay inside the depeg
//! band, and settlement amounts use checked `i128` math.
#![no_std]

use paidmark_types::{
    check_price_timestamp, checked_div, checked_mul, checked_sub, compute_pay_amount, fx_rate_e7,
    is_future_skewed, is_peg_healthy, is_stale, normalize_price_e7, usd_value_e7, within_slippage,
    Asset, ChainlinkProxyClient, FxHealth, FxPrice, FxQuote, PaidmarkError, RedStoneAdapterClient,
    Sep40OracleClient, BPS_DENOM, CHAINLINK_DECIMALS, CHAINLINK_EURC_USD, E7, REDSTONE_DECIMALS,
};
use soroban_sdk::{
    contract, contractevent, contractimpl, contracttype, symbol_short, Address, BytesN, Env,
    String, Symbol,
};

#[cfg(test)]
mod test;

/// Above this value (1,000 USD) one price source alone is not enough for a quote.
const SINGLE_SOURCE_MAX_USD_E7: i128 = 1_000 * E7;
/// Largest staleness window the admin may configure (24 hours).
pub const MAX_STALENESS_LIMIT: u64 = 86_400;
/// The same for a second source: one that writes once a day is late by some
/// minutes at times, so it gets one hour on top.
pub const MAX_SECONDARY_STALENESS_LIMIT: u64 = MAX_STALENESS_LIMIT + 3_600;
/// Largest depeg tolerance the admin may configure (10%).
pub const MAX_DEPEG_TOLERANCE_BPS: u32 = 1_000;
/// Largest oracle deviation the admin may configure (20%).
pub const MAX_DEVIATION_LIMIT_BPS: u32 = 2_000;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FxConfig {
    pub admin: Address,
    /// Reflector crypto feed (XLM, USDC, ...).
    pub crypto_oracle: Address,
    /// Reflector fiat FX feed (EUR, GBP, ...), base USD.
    pub fiat_oracle: Address,
    /// RedStone multi-feed adapter, the second source for XLM and USDC.
    pub secondary_oracle: Address,
    /// Chainlink Data Feeds proxy, the second source for EUR.
    pub eur_secondary_oracle: Address,
    pub max_staleness_secs: u64,
    pub fiat_max_staleness_secs: u64,
    /// How old a RedStone price may be.
    pub secondary_max_staleness_secs: u64,
    /// How old a Chainlink price may be.
    pub eur_secondary_window_secs: u64,
    pub depeg_tolerance_bps: u32,
    pub max_deviation_bps: u32,
}

#[contracttype]
enum DataKey {
    Config,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FxConfigUpdated {
    #[topic]
    pub crypto_oracle: Address,
    pub fiat_oracle: Address,
    pub secondary_oracle: Address,
    pub eur_secondary_oracle: Address,
    pub max_staleness_secs: u64,
    pub depeg_tolerance_bps: u32,
    pub max_deviation_bps: u32,
}

#[contract]
pub struct FxGuard;

fn load_config(env: &Env) -> Result<FxConfig, PaidmarkError> {
    env.storage()
        .instance()
        .get(&DataKey::Config)
        .ok_or(PaidmarkError::NotInitialized)
}

fn valid_window(secs: u64, limit: u64) -> bool {
    secs > 0 && secs <= limit
}

fn validate(cfg: &FxConfig) -> Result<(), PaidmarkError> {
    let second = MAX_SECONDARY_STALENESS_LIMIT;
    if !valid_window(cfg.max_staleness_secs, MAX_STALENESS_LIMIT)
        || !valid_window(cfg.fiat_max_staleness_secs, MAX_STALENESS_LIMIT)
        || !valid_window(cfg.secondary_max_staleness_secs, second)
        || !valid_window(cfg.eur_secondary_window_secs, second)
        || cfg.depeg_tolerance_bps == 0
        || cfg.depeg_tolerance_bps > MAX_DEPEG_TOLERANCE_BPS
        || cfg.max_deviation_bps == 0
        || cfg.max_deviation_bps > MAX_DEVIATION_LIMIT_BPS
    {
        return Err(PaidmarkError::InvalidExpiry);
    }
    Ok(())
}

fn is_pegged_symbol(symbol: &Symbol) -> bool {
    *symbol == symbol_short!("USDC") || *symbol == symbol_short!("USDT")
}

/// Fiat currencies priced by the Reflector fiat FX feed.
fn is_fiat_symbol(symbol: &Symbol) -> bool {
    [
        symbol_short!("EUR"),
        symbol_short!("GBP"),
        symbol_short!("CHF"),
        symbol_short!("CAD"),
        symbol_short!("MXN"),
        symbol_short!("ARS"),
        symbol_short!("BRL"),
        symbol_short!("THB"),
    ]
    .contains(symbol)
}

/// RedStone feed id for the symbols it cross-checks.
fn redstone_feed(env: &Env, symbol: &Symbol) -> Option<String> {
    if *symbol == symbol_short!("XLM") {
        Some(String::from_str(env, "XLM"))
    } else if *symbol == symbol_short!("USDC") {
        Some(String::from_str(env, "USDC"))
    } else {
        None
    }
}

fn staleness_for(cfg: &FxConfig, symbol: &Symbol) -> u64 {
    if is_fiat_symbol(symbol) {
        cfg.fiat_max_staleness_secs
    } else {
        cfg.max_staleness_secs
    }
}

/// Reads one Reflector price (fiat feed for fiat symbols, crypto feed
/// otherwise) and normalizes it, without staleness or depeg checks.
fn read_price(env: &Env, cfg: &FxConfig, symbol: &Symbol) -> Result<FxPrice, PaidmarkError> {
    let feed = if is_fiat_symbol(symbol) {
        &cfg.fiat_oracle
    } else {
        &cfg.crypto_oracle
    };
    let oracle = Sep40OracleClient::new(env, feed);
    let decimals = match oracle.try_decimals() {
        Ok(Ok(d)) => d,
        _ => return Err(PaidmarkError::OracleUnavailable),
    };
    let data = match oracle.try_lastprice(&Asset::Other(symbol.clone())) {
        Ok(Ok(Some(p))) => p,
        _ => return Err(PaidmarkError::OracleUnavailable),
    };
    let usd_e7 = normalize_price_e7(data.price, decimals)?;
    Ok(FxPrice {
        symbol: symbol.clone(),
        usd_e7,
        raw_price: data.price,
        decimals,
        timestamp: data.timestamp,
    })
}

/// Second price for `symbol`, or `None` when the symbol has no second source
/// or that source has no usable price: Chainlink for `EUR`, RedStone for
/// `XLM` and `USDC`.
fn read_secondary(env: &Env, cfg: &FxConfig, symbol: &Symbol) -> Option<FxPrice> {
    if *symbol == symbol_short!("EUR") {
        read_chainlink_eur(env, cfg)
    } else {
        read_redstone(env, cfg, symbol)
    }
}

/// Chainlink EURC/USD as the second EUR price. EURC is redeemable one to one
/// for euros, so it tracks EUR/USD from a separate market and a separate
/// oracle network. If EURC itself lost its peg, the guard would refuse EUR
/// quotes until the two prices agree again.
fn read_chainlink_eur(env: &Env, cfg: &FxConfig) -> Option<FxPrice> {
    let round = match ChainlinkProxyClient::new(env, &cfg.eur_secondary_oracle).try_latest_round(
        &BytesN::from_array(env, &CHAINLINK_EURC_USD),
        &CHAINLINK_DECIMALS,
    ) {
        Ok(Ok(r)) => r,
        _ => return None,
    };
    let raw = round.answer.to_i128()?;
    Some(FxPrice {
        symbol: symbol_short!("EUR"),
        usd_e7: normalize_price_e7(raw, CHAINLINK_DECIMALS).ok()?,
        raw_price: raw,
        decimals: CHAINLINK_DECIMALS,
        timestamp: round.timestamp,
    })
}

/// RedStone prices are 8-decimal `U256` values with millisecond timestamps.
fn read_redstone(env: &Env, cfg: &FxConfig, symbol: &Symbol) -> Option<FxPrice> {
    let feed = redstone_feed(env, symbol)?;
    let data = match RedStoneAdapterClient::new(env, &cfg.secondary_oracle)
        .try_read_price_data_for_feed(&feed)
    {
        Ok(Ok(d)) => d,
        _ => return None,
    };
    let raw = i128::try_from(data.price.to_u128()?).ok()?;
    let usd_e7 = normalize_price_e7(raw, REDSTONE_DECIMALS).ok()?;
    Some(FxPrice {
        symbol: symbol.clone(),
        usd_e7,
        raw_price: raw,
        decimals: REDSTONE_DECIMALS,
        timestamp: data.package_timestamp / 1_000,
    })
}

fn secondary_is_fresh(env: &Env, cfg: &FxConfig, p: &FxPrice) -> bool {
    let window = if p.symbol == symbol_short!("EUR") {
        cfg.eur_secondary_window_secs
    } else {
        cfg.secondary_max_staleness_secs
    };
    check_price_timestamp(env.ledger().timestamp(), p.timestamp, window).is_ok()
}

/// `|secondary - primary|` in basis points of `primary`, floored and
/// saturated at `u32::MAX`.
fn deviation_bps(primary: i128, secondary: i128) -> Result<u32, PaidmarkError> {
    let diff = if secondary >= primary {
        checked_sub(secondary, primary)?
    } else {
        checked_sub(primary, secondary)?
    };
    let bps = checked_div(checked_mul(diff, BPS_DENOM)?, primary)?;
    Ok(u32::try_from(bps).unwrap_or(u32::MAX))
}

/// Fails with `OracleDivergence` when a fresh second price is further than
/// `max_deviation_bps` from the (already fresh) Reflector price. Returns
/// whether a fresh second price confirmed it.
fn cross_check(env: &Env, cfg: &FxConfig, primary: &FxPrice) -> Result<bool, PaidmarkError> {
    match read_secondary(env, cfg, &primary.symbol) {
        Some(secondary) if secondary_is_fresh(env, cfg, &secondary) => {
            if !within_slippage(primary.usd_e7, secondary.usd_e7, cfg.max_deviation_bps)? {
                return Err(PaidmarkError::OracleDivergence);
            }
            Ok(true)
        }
        _ => Ok(false),
    }
}

/// Reads one price and applies the timestamp window (stale or more than
/// `MAX_FUTURE_SKEW_SECS` in the future), the depeg guard and the
/// second-source cross-check. Also tells whether a second source confirmed it.
fn confirmed_price(
    env: &Env,
    cfg: &FxConfig,
    symbol: &Symbol,
) -> Result<(FxPrice, bool), PaidmarkError> {
    let price = read_price(env, cfg, symbol)?;
    check_price_timestamp(
        env.ledger().timestamp(),
        price.timestamp,
        staleness_for(cfg, symbol),
    )?;
    if is_pegged_symbol(symbol) && !is_peg_healthy(price.usd_e7, cfg.depeg_tolerance_bps)? {
        return Err(PaidmarkError::StablecoinDepegged);
    }
    // Every price is quoted in dollars, so the dollar itself needs no second source.
    let confirmed = cross_check(env, cfg, &price)? || *symbol == symbol_short!("USD");
    Ok((price, confirmed))
}

#[contractimpl]
impl FxGuard {
    /// Stores the admin, the four oracle addresses and the guard parameters
    /// (windows in seconds: at most 24 hours, 25 for a second source).
    pub fn __constructor(env: Env, config: FxConfig) -> Result<(), PaidmarkError> {
        if env.storage().instance().has(&DataKey::Config) {
            return Err(PaidmarkError::AlreadyInitialized);
        }
        validate(&config)?;
        env.storage().instance().set(&DataKey::Config, &config);
        Ok(())
    }

    /// Replaces the oracles and the guard parameters. Authorized by the admin
    /// in office; the admin itself stays.
    pub fn update_config(env: Env, config: FxConfig) -> Result<FxConfig, PaidmarkError> {
        let admin = load_config(&env)?.admin;
        admin.require_auth();
        let cfg = FxConfig { admin, ..config };
        validate(&cfg)?;
        env.storage().instance().set(&DataKey::Config, &cfg);
        paidmark_types::ttl::bump_instance(&env);
        FxConfigUpdated {
            crypto_oracle: cfg.crypto_oracle.clone(),
            fiat_oracle: cfg.fiat_oracle.clone(),
            secondary_oracle: cfg.secondary_oracle.clone(),
            eur_secondary_oracle: cfg.eur_secondary_oracle.clone(),
            max_staleness_secs: cfg.max_staleness_secs,
            depeg_tolerance_bps: cfg.depeg_tolerance_bps,
            max_deviation_bps: cfg.max_deviation_bps,
        }
        .publish(&env);
        Ok(cfg)
    }

    pub fn get_config(env: Env) -> Result<FxConfig, PaidmarkError> {
        load_config(&env)
    }

    /// Guarded USD price (7 decimals): Reflector fiat feed for fiat tickers,
    /// Reflector crypto feed otherwise, cross-checked against RedStone (XLM
    /// and USDC) or Chainlink (EUR).
    pub fn get_usd_price(env: Env, symbol: Symbol) -> Result<FxPrice, PaidmarkError> {
        let cfg = load_config(&env)?;
        confirmed_price(&env, &cfg, &symbol).map(|(price, _)| price)
    }

    /// Second price of `symbol` (7 decimals): Chainlink for EUR, RedStone for
    /// XLM and USDC. `None` when that source has no price or the symbol has
    /// no second source. Unguarded.
    pub fn get_secondary_price(env: Env, symbol: Symbol) -> Result<Option<FxPrice>, PaidmarkError> {
        let cfg = load_config(&env)?;
        Ok(read_secondary(&env, &cfg, &symbol))
    }

    /// Exact settlement amount (in 7-decimal token units) needed to settle
    /// `invoice_amount_e7` of `invoice_currency` with `pay_symbol`, rounded
    /// up by at most 1 stroop. `EUR` paid in `EURC` is one to one, and refused
    /// (`OracleDivergence`) while two fresh prices show that `EURC` is not worth
    /// a euro.
    pub fn quote_settlement(
        env: Env,
        invoice_currency: Symbol,
        invoice_amount_e7: i128,
        pay_symbol: Symbol,
    ) -> Result<FxQuote, PaidmarkError> {
        if invoice_amount_e7 <= 0 {
            return Err(PaidmarkError::AmountTooLow);
        }
        let cfg = load_config(&env)?;
        if invoice_currency == symbol_short!("EUR") && pay_symbol == symbol_short!("EURC") {
            let (usd_e7, oracle_timestamp, confirmed) =
                match confirmed_price(&env, &cfg, &invoice_currency) {
                    Ok((p, confirmed)) => (p.usd_e7, p.timestamp, confirmed),
                    Err(PaidmarkError::OracleDivergence) => {
                        return Err(PaidmarkError::OracleDivergence)
                    }
                    Err(_) => (0, 0, false),
                };
            return Ok(FxQuote {
                invoice_currency,
                pay_symbol,
                invoice_amount_e7,
                invoice_usd_e7: usd_value_e7(invoice_amount_e7, usd_e7)?,
                invoice_price_e7: usd_e7,
                pay_usd_e7: usd_e7,
                fx_rate_e7: E7,
                pay_amount_stroops: invoice_amount_e7,
                oracle_timestamp,
                confirmed,
                ledger_sequence: env.ledger().sequence(),
            });
        }
        let (invoice_price, invoice_confirmed) = confirmed_price(&env, &cfg, &invoice_currency)?;
        let (pay_price, pay_confirmed) = if pay_symbol == invoice_currency {
            (invoice_price.clone(), invoice_confirmed)
        } else {
            confirmed_price(&env, &cfg, &pay_symbol)?
        };
        let invoice_usd_e7 = usd_value_e7(invoice_amount_e7, invoice_price.usd_e7)?;
        let confirmed = invoice_confirmed && pay_confirmed;
        if !confirmed && invoice_usd_e7 > SINGLE_SOURCE_MAX_USD_E7 {
            return Err(PaidmarkError::SecondPriceMissing);
        }
        let pay_amount_stroops =
            compute_pay_amount(invoice_amount_e7, invoice_price.usd_e7, pay_price.usd_e7)?;
        Ok(FxQuote {
            invoice_currency,
            pay_symbol,
            invoice_amount_e7,
            invoice_usd_e7,
            invoice_price_e7: invoice_price.usd_e7,
            pay_usd_e7: pay_price.usd_e7,
            fx_rate_e7: fx_rate_e7(invoice_price.usd_e7, pay_price.usd_e7)?,
            pay_amount_stroops,
            oracle_timestamp: invoice_price.timestamp.min(pay_price.timestamp),
            confirmed,
            ledger_sequence: env.ledger().sequence(),
        })
    }

    /// Live Reflector XLM, USDC and fiat EUR prices, the RedStone and
    /// Chainlink cross-checks and the guard status in one read call. Reports
    /// staleness, depeg and divergence as flags instead of failing.
    pub fn health(env: Env) -> Result<FxHealth, PaidmarkError> {
        let cfg = load_config(&env)?;
        let xlm = read_price(&env, &cfg, &symbol_short!("XLM"))?;
        let usdc = read_price(&env, &cfg, &symbol_short!("USDC"))?;
        let eur = read_price(&env, &cfg, &symbol_short!("EUR"))?;
        let now = env.ledger().timestamp();
        let crypto_oldest = xlm.timestamp.min(usdc.timestamp);
        let newest = xlm.timestamp.max(usdc.timestamp).max(eur.timestamp);
        // A price dated too far in the future is as unusable as an old one.
        let stale = is_stale(now, crypto_oldest, cfg.max_staleness_secs)
            || is_stale(now, eur.timestamp, cfg.fiat_max_staleness_secs)
            || is_future_skewed(now, newest);

        let s_xlm = read_secondary(&env, &cfg, &symbol_short!("XLM"));
        let s_usdc = read_secondary(&env, &cfg, &symbol_short!("USDC"));
        let s_eur = read_secondary(&env, &cfg, &symbol_short!("EUR"));
        let fresh = |p: &Option<FxPrice>| {
            p.as_ref()
                .is_some_and(|p| secondary_is_fresh(&env, &cfg, p))
        };
        let secondary_fresh = fresh(&s_xlm) && fresh(&s_usdc);
        let dev = |primary: &FxPrice, s: &Option<FxPrice>| -> Result<u32, PaidmarkError> {
            match s {
                Some(p) => deviation_bps(primary.usd_e7, p.usd_e7),
                None => Ok(0),
            }
        };
        let xlm_dev = dev(&xlm, &s_xlm)?;
        let usdc_dev = dev(&usdc, &s_usdc)?;
        let eur_dev = dev(&eur, &s_eur)?;
        let diverged = (fresh(&s_xlm) && xlm_dev > cfg.max_deviation_bps)
            || (fresh(&s_usdc) && usdc_dev > cfg.max_deviation_bps)
            || (fresh(&s_eur) && eur_dev > cfg.max_deviation_bps);
        let secondary_timestamp = match (&s_xlm, &s_usdc) {
            (Some(a), Some(b)) => a.timestamp.min(b.timestamp),
            (Some(a), None) | (None, Some(a)) => a.timestamp,
            (None, None) => 0,
        };
        Ok(FxHealth {
            xlm_usd_e7: xlm.usd_e7,
            usdc_usd_e7: usdc.usd_e7,
            eur_usd_e7: eur.usd_e7,
            usdc_depeg_healthy: is_peg_healthy(usdc.usd_e7, cfg.depeg_tolerance_bps)?,
            oldest_timestamp: crypto_oldest.min(eur.timestamp),
            fiat_timestamp: eur.timestamp,
            stale,
            ledger_timestamp: now,
            ledger_sequence: env.ledger().sequence(),
            max_staleness_secs: cfg.max_staleness_secs,
            fiat_max_staleness_secs: cfg.fiat_max_staleness_secs,
            depeg_tolerance_bps: cfg.depeg_tolerance_bps,
            secondary_xlm_usd_e7: s_xlm.as_ref().map(|p| p.usd_e7).unwrap_or(0),
            secondary_usdc_usd_e7: s_usdc.as_ref().map(|p| p.usd_e7).unwrap_or(0),
            secondary_timestamp,
            secondary_fresh,
            secondary_max_staleness_secs: cfg.secondary_max_staleness_secs,
            secondary_eur_window_secs: cfg.eur_secondary_window_secs,
            secondary_eur_usd_e7: s_eur.as_ref().map(|p| p.usd_e7).unwrap_or(0),
            secondary_eur_timestamp: s_eur.as_ref().map(|p| p.timestamp).unwrap_or(0),
            secondary_eur_fresh: fresh(&s_eur),
            xlm_deviation_bps: xlm_dev,
            usdc_deviation_bps: usdc_dev,
            eur_deviation_bps: eur_dev,
            max_deviation_bps: cfg.max_deviation_bps,
            diverged,
        })
    }
}

//! `waybill-fx-guard`: live Reflector SEP-40 FX oracle guard.
//!
//! Reads Reflector prices, normalizes them to 7-decimal USD, rejects stale
//! prices and prices dated more than 60 seconds in the future, enforces a
//! stablecoin depeg band for USDC and USDT, and quotes exact settlement
//! amounts with checked `i128` math.
#![no_std]

use soroban_sdk::{
    contract, contractevent, contractimpl, contracttype, symbol_short, Address, Env, Symbol,
};
use waybill_types::{
    check_price_timestamp, compute_pay_amount, fx_rate_e7, is_future_skewed, is_peg_healthy,
    is_stale, normalize_price_e7, usd_value_e7, Asset, FxHealth, FxPrice, FxQuote,
    Sep40OracleClient, WaybillError,
};

#[cfg(test)]
mod test;

/// Largest staleness window the admin may configure (24 hours).
pub const MAX_STALENESS_LIMIT: u64 = 86_400;
/// Largest depeg tolerance the admin may configure (10%).
pub const MAX_DEPEG_TOLERANCE_BPS: u32 = 1_000;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FxConfig {
    pub admin: Address,
    pub oracle: Address,
    pub max_staleness_secs: u64,
    pub depeg_tolerance_bps: u32,
}

#[contracttype]
enum DataKey {
    Config,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FxConfigUpdated {
    #[topic]
    pub oracle: Address,
    pub max_staleness_secs: u64,
    pub depeg_tolerance_bps: u32,
}

#[contract]
pub struct FxGuard;

fn load_config(env: &Env) -> Result<FxConfig, WaybillError> {
    env.storage()
        .instance()
        .get(&DataKey::Config)
        .ok_or(WaybillError::NotInitialized)
}

fn validate_params(max_staleness_secs: u64, depeg_tolerance_bps: u32) -> Result<(), WaybillError> {
    if max_staleness_secs == 0
        || max_staleness_secs > MAX_STALENESS_LIMIT
        || depeg_tolerance_bps == 0
        || depeg_tolerance_bps > MAX_DEPEG_TOLERANCE_BPS
    {
        return Err(WaybillError::InvalidExpiry);
    }
    Ok(())
}

fn is_pegged_symbol(symbol: &Symbol) -> bool {
    *symbol == symbol_short!("USDC") || *symbol == symbol_short!("USDT")
}

/// Reads one oracle price and normalizes it, without staleness or depeg
/// checks.
fn read_price(env: &Env, cfg: &FxConfig, symbol: &Symbol) -> Result<FxPrice, WaybillError> {
    let oracle = Sep40OracleClient::new(env, &cfg.oracle);
    let decimals = match oracle.try_decimals() {
        Ok(Ok(d)) => d,
        _ => return Err(WaybillError::OracleUnavailable),
    };
    let data = match oracle.try_lastprice(&Asset::Other(symbol.clone())) {
        Ok(Ok(Some(p))) => p,
        _ => return Err(WaybillError::OracleUnavailable),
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

/// Reads one oracle price and applies the timestamp window (stale or more
/// than `MAX_FUTURE_SKEW_SECS` in the future) and depeg guards.
fn guarded_price(env: &Env, cfg: &FxConfig, symbol: &Symbol) -> Result<FxPrice, WaybillError> {
    let price = read_price(env, cfg, symbol)?;
    check_price_timestamp(
        env.ledger().timestamp(),
        price.timestamp,
        cfg.max_staleness_secs,
    )?;
    if is_pegged_symbol(symbol) && !is_peg_healthy(price.usd_e7, cfg.depeg_tolerance_bps)? {
        return Err(WaybillError::StablecoinDepegged);
    }
    Ok(price)
}

#[contractimpl]
impl FxGuard {
    /// Stores the admin, the Reflector oracle address, the staleness window
    /// and the stablecoin depeg tolerance.
    pub fn __constructor(
        env: Env,
        admin: Address,
        reflector_oracle: Address,
        max_staleness_secs: u64,
        depeg_tolerance_bps: u32,
    ) -> Result<(), WaybillError> {
        if env.storage().instance().has(&DataKey::Config) {
            return Err(WaybillError::AlreadyInitialized);
        }
        validate_params(max_staleness_secs, depeg_tolerance_bps)?;
        env.storage().instance().set(
            &DataKey::Config,
            &FxConfig {
                admin,
                oracle: reflector_oracle,
                max_staleness_secs,
                depeg_tolerance_bps,
            },
        );
        Ok(())
    }

    /// Admin-only update of the oracle and guard parameters.
    pub fn update_config(
        env: Env,
        reflector_oracle: Address,
        max_staleness_secs: u64,
        depeg_tolerance_bps: u32,
    ) -> Result<FxConfig, WaybillError> {
        let mut cfg = load_config(&env)?;
        cfg.admin.require_auth();
        validate_params(max_staleness_secs, depeg_tolerance_bps)?;
        cfg.oracle = reflector_oracle;
        cfg.max_staleness_secs = max_staleness_secs;
        cfg.depeg_tolerance_bps = depeg_tolerance_bps;
        env.storage().instance().set(&DataKey::Config, &cfg);
        waybill_types::ttl::bump_instance(&env);
        FxConfigUpdated {
            oracle: cfg.oracle.clone(),
            max_staleness_secs,
            depeg_tolerance_bps,
        }
        .publish(&env);
        Ok(cfg)
    }

    pub fn get_config(env: Env) -> Result<FxConfig, WaybillError> {
        load_config(&env)
    }

    /// Guarded USD price (7 decimals) for a Reflector ticker.
    pub fn get_usd_price(env: Env, symbol: Symbol) -> Result<FxPrice, WaybillError> {
        let cfg = load_config(&env)?;
        guarded_price(&env, &cfg, &symbol)
    }

    /// Exact settlement amount (in 7-decimal token units) needed to settle
    /// `invoice_amount_e7` of `invoice_currency` with `pay_symbol`, rounded
    /// up by at most 1 stroop.
    pub fn quote_settlement(
        env: Env,
        invoice_currency: Symbol,
        invoice_amount_e7: i128,
        pay_symbol: Symbol,
    ) -> Result<FxQuote, WaybillError> {
        if invoice_amount_e7 <= 0 {
            return Err(WaybillError::AmountTooLow);
        }
        let cfg = load_config(&env)?;
        let invoice_price = guarded_price(&env, &cfg, &invoice_currency)?;
        let pay_price = if pay_symbol == invoice_currency {
            invoice_price.clone()
        } else {
            guarded_price(&env, &cfg, &pay_symbol)?
        };
        let pay_amount_stroops =
            compute_pay_amount(invoice_amount_e7, invoice_price.usd_e7, pay_price.usd_e7)?;
        Ok(FxQuote {
            invoice_currency,
            pay_symbol,
            invoice_amount_e7,
            invoice_usd_e7: usd_value_e7(invoice_amount_e7, invoice_price.usd_e7)?,
            invoice_price_e7: invoice_price.usd_e7,
            pay_usd_e7: pay_price.usd_e7,
            fx_rate_e7: fx_rate_e7(invoice_price.usd_e7, pay_price.usd_e7)?,
            pay_amount_stroops,
            oracle_timestamp: invoice_price.timestamp.min(pay_price.timestamp),
            ledger_sequence: env.ledger().sequence(),
        })
    }

    /// Live XLM, USDC and EURC prices plus guard status in one read call.
    /// Reports staleness and depeg as flags instead of failing.
    pub fn health(env: Env) -> Result<FxHealth, WaybillError> {
        let cfg = load_config(&env)?;
        let xlm = read_price(&env, &cfg, &symbol_short!("XLM"))?;
        let usdc = read_price(&env, &cfg, &symbol_short!("USDC"))?;
        let eurc = read_price(&env, &cfg, &symbol_short!("EURC"))?;
        let oldest = xlm.timestamp.min(usdc.timestamp).min(eurc.timestamp);
        let newest = xlm.timestamp.max(usdc.timestamp).max(eurc.timestamp);
        let now = env.ledger().timestamp();
        Ok(FxHealth {
            xlm_usd_e7: xlm.usd_e7,
            usdc_usd_e7: usdc.usd_e7,
            eurc_usd_e7: eurc.usd_e7,
            usdc_depeg_healthy: is_peg_healthy(usdc.usd_e7, cfg.depeg_tolerance_bps)?,
            oldest_timestamp: oldest,
            // A price dated too far in the future is as unusable as an old one.
            stale: is_stale(now, oldest, cfg.max_staleness_secs) || is_future_skewed(now, newest),
            ledger_timestamp: now,
            ledger_sequence: env.ledger().sequence(),
            max_staleness_secs: cfg.max_staleness_secs,
            depeg_tolerance_bps: cfg.depeg_tolerance_bps,
        })
    }
}

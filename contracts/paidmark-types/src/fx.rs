//! Checked `i128` fixed-point FX math. Every operation returns
//! `PaidmarkError::MathOverflow` instead of wrapping or panicking.

use crate::PaidmarkError;

/// 7-decimal fixed point scale used for USD prices and Stellar token amounts.
pub const E7: i128 = 10_000_000;
/// Basis point denominator.
pub const BPS_DENOM: i128 = 10_000;
/// Default slippage guard used by clients (1.5%).
pub const DEFAULT_SLIPPAGE_BPS: u32 = 150;
/// Highest slippage guard an invoice may request (10%).
pub const MAX_SLIPPAGE_BPS: u32 = 1_000;
/// Largest amount an oracle timestamp may run ahead of the ledger clock.
pub const MAX_FUTURE_SKEW_SECS: u64 = 60;

#[inline]
pub fn checked_mul(a: i128, b: i128) -> Result<i128, PaidmarkError> {
    a.checked_mul(b).ok_or(PaidmarkError::MathOverflow)
}

#[inline]
pub fn checked_add(a: i128, b: i128) -> Result<i128, PaidmarkError> {
    a.checked_add(b).ok_or(PaidmarkError::MathOverflow)
}

#[inline]
pub fn checked_sub(a: i128, b: i128) -> Result<i128, PaidmarkError> {
    a.checked_sub(b).ok_or(PaidmarkError::MathOverflow)
}

/// Floor division for non-negative operands.
#[inline]
pub fn checked_div(a: i128, b: i128) -> Result<i128, PaidmarkError> {
    if b == 0 {
        return Err(PaidmarkError::MathOverflow);
    }
    a.checked_div(b).ok_or(PaidmarkError::MathOverflow)
}

/// Ceiling division for a non-negative numerator and positive denominator.
pub fn checked_ceil_div(a: i128, b: i128) -> Result<i128, PaidmarkError> {
    if b <= 0 || a < 0 {
        return Err(PaidmarkError::MathOverflow);
    }
    let q = a / b;
    if a % b == 0 {
        Ok(q)
    } else {
        checked_add(q, 1)
    }
}

/// `10^exp` as `i128`.
pub fn pow10(exp: u32) -> Result<i128, PaidmarkError> {
    10i128.checked_pow(exp).ok_or(PaidmarkError::MathOverflow)
}

/// Converts an oracle price with `decimals` precision into a 7-decimal USD
/// price. Non-positive prices are treated as an unavailable oracle.
pub fn normalize_price_e7(price: i128, decimals: u32) -> Result<i128, PaidmarkError> {
    if price <= 0 {
        return Err(PaidmarkError::OracleUnavailable);
    }
    let normalized = if decimals >= 7 {
        checked_div(price, pow10(decimals - 7)?)?
    } else {
        checked_mul(price, pow10(7 - decimals)?)?
    };
    if normalized <= 0 {
        return Err(PaidmarkError::OracleUnavailable);
    }
    Ok(normalized)
}

/// Settlement amount for `invoice_amount_e7` units priced at
/// `invoice_price_e7`, paid in an asset priced at `pay_price_e7`. Rounds up
/// so the payee never receives less than the invoice value.
pub fn compute_pay_amount(
    invoice_amount_e7: i128,
    invoice_price_e7: i128,
    pay_price_e7: i128,
) -> Result<i128, PaidmarkError> {
    if invoice_amount_e7 <= 0 {
        return Err(PaidmarkError::AmountTooLow);
    }
    if invoice_price_e7 <= 0 || pay_price_e7 <= 0 {
        return Err(PaidmarkError::OracleUnavailable);
    }
    checked_ceil_div(
        checked_mul(invoice_amount_e7, invoice_price_e7)?,
        pay_price_e7,
    )
}

/// USD value (7 decimals) of `amount` units priced at `price_e7`, floored.
pub fn usd_value_e7(amount: i128, price_e7: i128) -> Result<i128, PaidmarkError> {
    checked_div(checked_mul(amount, price_e7)?, E7)
}

/// Settlement asset units per one invoice currency unit, 7 decimals.
pub fn fx_rate_e7(invoice_price_e7: i128, pay_price_e7: i128) -> Result<i128, PaidmarkError> {
    checked_div(checked_mul(invoice_price_e7, E7)?, pay_price_e7)
}

/// True when `live` differs from `quoted` by at most `max_bps` of `quoted`.
pub fn within_slippage(quoted: i128, live: i128, max_bps: u32) -> Result<bool, PaidmarkError> {
    if quoted <= 0 || live <= 0 {
        return Err(PaidmarkError::AmountTooLow);
    }
    let diff = if live >= quoted {
        checked_sub(live, quoted)?
    } else {
        checked_sub(quoted, live)?
    };
    Ok(checked_mul(diff, BPS_DENOM)? <= checked_mul(quoted, max_bps as i128)?)
}

/// True when a stablecoin USD price is within `tolerance_bps` of 1 USD.
pub fn is_peg_healthy(usd_e7: i128, tolerance_bps: u32) -> Result<bool, PaidmarkError> {
    let tolerance = checked_div(checked_mul(E7, tolerance_bps as i128)?, BPS_DENOM)?;
    let diff = if usd_e7 >= E7 {
        checked_sub(usd_e7, E7)?
    } else {
        checked_sub(E7, usd_e7)?
    };
    Ok(diff <= tolerance)
}

/// `amount * bps / 10_000`, floored.
pub fn bps_share(amount: i128, bps: u32) -> Result<i128, PaidmarkError> {
    checked_div(checked_mul(amount, bps as i128)?, BPS_DENOM)
}

/// True when the oracle timestamp is older than `max_staleness_secs`. A
/// timestamp ahead of the ledger clock is never stale; see
/// [`is_future_skewed`] for the bound on how far ahead it may be.
pub fn is_stale(now: u64, timestamp: u64, max_staleness_secs: u64) -> bool {
    now > timestamp && now - timestamp > max_staleness_secs
}

/// True when the oracle timestamp is more than [`MAX_FUTURE_SKEW_SECS`]
/// ahead of the ledger clock. Small clock drift between the oracle and the
/// network is normal; a price dated further in the future is not trusted.
pub fn is_future_skewed(now: u64, timestamp: u64) -> bool {
    timestamp > now && timestamp - now > MAX_FUTURE_SKEW_SECS
}

/// Accepts an oracle timestamp only inside
/// `[now - max_staleness_secs, now + MAX_FUTURE_SKEW_SECS]`.
pub fn check_price_timestamp(
    now: u64,
    timestamp: u64,
    max_staleness_secs: u64,
) -> Result<(), PaidmarkError> {
    if is_future_skewed(now, timestamp) {
        return Err(PaidmarkError::FuturePriceTimestamp);
    }
    if is_stale(now, timestamp, max_staleness_secs) {
        return Err(PaidmarkError::StaleOraclePrice);
    }
    Ok(())
}

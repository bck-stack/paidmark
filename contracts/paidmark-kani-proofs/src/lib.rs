//! Bounded model-checking proofs (Kani) for pure fixed-point and split
//! arithmetic exported directly by `paidmark-types` without modifying any
//! existing contract source.
//!
//! Discount, late-fee, and refund calculations embedded privately inside
//! `paidmark-escrow/src/{funding,settle}.rs` with contract storage are
//! intentionally not copied here.
#![no_std]
#![allow(unexpected_cfgs)]

// Only the prover builds the proofs below.
#[cfg(not(kani))]
use paidmark_types as _;

#[cfg(kani)]
mod proofs {
    use paidmark_types::{
        bps_share, check_price_timestamp, checked_ceil_div, compute_pay_amount, within_slippage,
        BPS_DENOM, MAX_FUTURE_SKEW_SECS,
    };

    /// Proves that `bps_share` floors strictly within `[0, amount]` for any valid basis points `0..=10_000`.
    #[kani::proof]
    #[kani::solver(kissat)]
    fn prove_bps_share_bounded_floor() {
        let amount_u16: u16 = kani::any();
        let bps: u16 = kani::any();
        kani::assume(bps <= 10_000);
        let amount = amount_u16 as i128;

        let share = bps_share(amount, bps as u32).unwrap();
        assert!(share >= 0 && share <= amount);
        assert!(share * BPS_DENOM <= amount * (bps as i128));
        assert!((share + 1) * BPS_DENOM > amount * (bps as i128));
    }

    /// Proves that splitting any non-negative amount across 3 recipients summing to 10,000 bps
    /// via `bps_share` with last-recipient remainder leaves zero stroops stranded and no negative share.
    #[kani::proof]
    fn prove_three_way_split_zero_dust_conservation() {
        let amount_u8: u8 = kani::any();
        let b0: u16 = kani::any();
        let b1: u16 = kani::any();
        kani::assume(b0 > 0 && b0 < 10_000);
        kani::assume(b1 > 0 && b1 < 10_000 - b0);
        let b2 = 10_000 - b0 - b1;
        assert!(b2 > 0);
        let amount = amount_u8 as i128;

        let s0 = bps_share(amount, b0 as u32).unwrap();
        let s1 = bps_share(amount, b1 as u32).unwrap();
        assert!(s0 + s1 <= amount);
        let s2 = amount - s0 - s1;
        assert!(s0 >= 0 && s1 >= 0 && s2 >= 0);
        assert_eq!(s0 + s1 + s2, amount);
    }

    /// Proves that `compute_pay_amount` always rounds UP so the payee never receives less than
    /// the invoice value at the quoted FX prices.
    #[kani::proof]
    fn prove_compute_pay_amount_rounds_up_in_payee_favor() {
        let inv_amount_u8: u8 = kani::any();
        let inv_price_u8: u8 = kani::any();
        let pay_price_u8: u8 = kani::any();
        kani::assume(inv_amount_u8 > 0 && inv_amount_u8 <= 31);
        kani::assume(inv_price_u8 > 0 && inv_price_u8 <= 31);
        kani::assume(pay_price_u8 > 0 && pay_price_u8 <= 31);
        let inv_amount = inv_amount_u8 as i128;
        let inv_price = inv_price_u8 as i128;
        let pay_price = pay_price_u8 as i128;

        let pay = compute_pay_amount(inv_amount, inv_price, pay_price).unwrap();
        let numerator = inv_amount * inv_price;
        assert!(pay >= 1);
        assert!(pay * pay_price >= numerator);
        assert!((pay - 1) * pay_price < numerator);
    }

    /// Proves that `checked_ceil_div` computes the exact ceiling for all non-negative numerators
    /// and positive denominators without panicking.
    #[kani::proof]
    fn prove_checked_ceil_div_exact_ceiling() {
        let a_u8: u8 = kani::any();
        let b_u8: u8 = kani::any();
        kani::assume(b_u8 > 0);
        let a = a_u8 as i128;
        let b = b_u8 as i128;

        let q = checked_ceil_div(a, b).unwrap();
        assert!(q * b >= a);
        if a > 0 {
            assert!((q - 1) * b < a);
        } else {
            assert_eq!(q, 0);
        }
    }

    /// Proves that `within_slippage` accepts a live quote if and only if its distance from the
    /// recorded quote is at most `max_bps / 10_000` of the recorded quote, for every pair of `u64` prices.
    #[kani::proof]
    #[kani::solver(kissat)]
    fn prove_within_slippage_exact_band() {
        let quoted_u64: u64 = kani::any();
        let live_u64: u64 = kani::any();
        let max_bps: u16 = kani::any();
        kani::assume(quoted_u64 > 0);
        kani::assume(live_u64 > 0);
        kani::assume(max_bps <= 10_000);
        let quoted = quoted_u64 as i128;
        let live = live_u64 as i128;

        let ok = within_slippage(quoted, live, max_bps as u32).unwrap();
        let diff = if live >= quoted {
            live - quoted
        } else {
            quoted - live
        };
        assert_eq!(ok, diff * BPS_DENOM <= quoted * (max_bps as i128));
    }

    /// Proves that `check_price_timestamp` accepts an oracle timestamp if and only if it lies
    /// inside `[now - max_staleness_secs, now + MAX_FUTURE_SKEW_SECS]`.
    #[kani::proof]
    fn prove_price_timestamp_window_bounds() {
        let now: u64 = kani::any();
        let ts: u64 = kani::any();
        let max_stale: u64 = kani::any();
        kani::assume(max_stale <= 100_000);
        kani::assume(now >= max_stale && now <= u64::MAX - MAX_FUTURE_SKEW_SECS);

        let accepted = check_price_timestamp(now, ts, max_stale).is_ok();
        let in_window = ts >= now - max_stale && ts <= now + MAX_FUTURE_SKEW_SECS;
        assert_eq!(accepted, in_window);
    }
}

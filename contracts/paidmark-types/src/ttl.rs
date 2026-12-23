//! Storage TTL helpers.
//!
//! Every new persistent entry starts at the network minimum TTL (7 days on
//! Testnet today). The contracts only top entries up when they fall below
//! one day of remaining life, and only to just above the minimum, so normal
//! use never pays for long rent extensions. Instance bumps use
//! `extend_ttl_for_contract_instance`, which leaves the (large) Wasm code
//! entry alone; operators extend code TTL off-chain with
//! `stellar contract extend` when needed.

use soroban_sdk::{Env, IntoVal, Val};

/// About 1 day of 5-second ledgers.
pub const TTL_THRESHOLD: u32 = 17_280;
/// About 8 days of 5-second ledgers.
pub const TTL_EXTEND_TO: u32 = 17_280 * 8;

/// Extends this contract's instance entry (not its code) when it is close to
/// expiry.
pub fn bump_instance(env: &Env) {
    env.deployer().extend_ttl_for_contract_instance(
        env.current_contract_address(),
        TTL_THRESHOLD,
        TTL_EXTEND_TO,
    );
}

/// Extends a persistent entry when it is close to expiry.
pub fn bump_persistent<K: IntoVal<Env, Val>>(env: &Env, key: &K) {
    env.storage()
        .persistent()
        .extend_ttl(key, TTL_THRESHOLD, TTL_EXTEND_TO);
}

//! Storage TTL helpers.
//!
//! Every new persistent entry starts at the network minimum TTL (7 days on
//! Testnet today). The contracts only top entries up when they fall below
//! one day of remaining life, and only to just above the minimum. What belongs
//! to an invoice is the exception: it stays on the ledger until the invoice has
//! run its course (`keep_until`). Instance bumps use
//! `extend_ttl_for_contract_instance`, which leaves the (large) Wasm code
//! entry alone; operators extend code TTL off-chain with
//! `stellar contract extend` when needed.

use soroban_sdk::{Env, IntoVal, Val};

/// About 1 day of 5-second ledgers.
pub const TTL_THRESHOLD: u32 = 17_280;
/// About 8 days of 5-second ledgers.
pub const TTL_EXTEND_TO: u32 = 17_280 * 8;
const LEDGER_SECS: u64 = 5;

/// Extends this contract's instance entry (not its code) when it is close to
/// expiry.
pub fn bump_instance(env: &Env) {
    env.deployer().extend_ttl_for_contract_instance(
        env.current_contract_address(),
        TTL_THRESHOLD,
        TTL_EXTEND_TO,
    );
}

/// Ledgers from now until `until`, within what the network allows.
fn ledgers_until(env: &Env, until: u64) -> u32 {
    let secs = until.saturating_sub(env.ledger().timestamp());
    u32::try_from(secs / LEDGER_SECS)
        .unwrap_or(u32::MAX)
        .clamp(TTL_EXTEND_TO, env.storage().max_ttl())
}

/// Keeps a persistent entry on the ledger until the time `until`, or as long as the network allows. A day short of it
/// counts as kept, so repeated calls do not pay again and again.
pub fn keep_until<K: IntoVal<Env, Val>>(env: &Env, key: &K, until: u64) {
    let to = ledgers_until(env, until);
    env.storage()
        .persistent()
        .extend_ttl(key, to - TTL_THRESHOLD, to);
}

/// Extends a persistent entry when it is close to expiry.
pub fn bump_persistent<K: IntoVal<Env, Val>>(env: &Env, key: &K) {
    env.storage()
        .persistent()
        .extend_ttl(key, TTL_THRESHOLD, TTL_EXTEND_TO);
}

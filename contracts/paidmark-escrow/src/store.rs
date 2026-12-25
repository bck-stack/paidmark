//! Storage access and the books of what the escrow holds.

use paidmark_types::{checked_add, checked_sub, PaidmarkError};
use soroban_sdk::{token, Address, Env, IntoVal, Symbol, Val};

use crate::types::*;
use crate::{FIRST_INVOICE_ID, KEEP_AFTER_EXPIRY_SECS};

pub(crate) fn bump_instance(env: &Env) {
    paidmark_types::ttl::bump_instance(env);
}

pub(crate) fn load_config(env: &Env) -> Result<EscrowConfig, PaidmarkError> {
    env.storage()
        .instance()
        .get(&DataKey::Config)
        .ok_or(PaidmarkError::NotInitialized)
}

pub(crate) fn load_stats(env: &Env) -> EscrowStats {
    env.storage()
        .instance()
        .get(&DataKey::Stats)
        .unwrap_or(EscrowStats {
            total_invoices: 0,
            funded_invoices: 0,
            completed_invoices: 0,
            refunded_invoices: 0,
            milestones_released: 0,
            direct_reconciliations: 0,
            total_funded_usd_e7: 0,
            next_invoice_id: FIRST_INVOICE_ID,
        })
}

pub(crate) fn save_stats(env: &Env, stats: &EscrowStats) {
    env.storage().instance().set(&DataKey::Stats, stats);
    bump_instance(env);
}

pub(crate) fn load_invoice(env: &Env, id: u64) -> Result<Invoice, PaidmarkError> {
    env.storage()
        .persistent()
        .get(&DataKey::Invoice(id))
        .ok_or(PaidmarkError::InvoiceNotFound)
}

pub(crate) fn save_invoice(env: &Env, invoice: &Invoice) {
    keep(env, invoice, &DataKey::Invoice(invoice.id), invoice);
}

/// Writes one entry that belongs to `invoice` and keeps it on the ledger until
/// the invoice has run its course, disputes included.
pub(crate) fn keep<V: IntoVal<Env, Val>>(env: &Env, invoice: &Invoice, key: &DataKey, value: &V) {
    env.storage().persistent().set(key, value);
    let until = invoice.expiry_ts.saturating_add(KEEP_AFTER_EXPIRY_SECS);
    paidmark_types::ttl::keep_until(env, key, until);
}

pub(crate) fn tracked(env: &Env, token: &Address) -> i128 {
    env.storage()
        .persistent()
        .get(&DataKey::Tracked(token.clone()))
        .unwrap_or(0)
}

pub(crate) fn set_tracked(env: &Env, token: &Address, value: i128) {
    let key = DataKey::Tracked(token.clone());
    env.storage().persistent().set(&key, &value);
    paidmark_types::ttl::bump_persistent(env, &key);
}

pub(crate) fn add_tracked(env: &Env, token: &Address, delta: i128) -> Result<(), PaidmarkError> {
    let v = checked_add(tracked(env, token), delta)?;
    set_tracked(env, token, v);
    Ok(())
}

pub(crate) fn sub_tracked(env: &Env, token: &Address, delta: i128) -> Result<(), PaidmarkError> {
    let v = checked_sub(tracked(env, token), delta)?;
    if v < 0 {
        return Err(PaidmarkError::MathOverflow);
    }
    set_tracked(env, token, v);
    Ok(())
}

pub(crate) fn held_share(env: &Env, recipient: &Address, token: &Address) -> i128 {
    env.storage()
        .persistent()
        .get(&DataKey::HeldShare(recipient.clone(), token.clone()))
        .unwrap_or(0)
}

pub(crate) fn held_total(env: &Env, token: &Address) -> i128 {
    env.storage()
        .persistent()
        .get(&DataKey::HeldTotal(token.clone()))
        .unwrap_or(0)
}

/// Adds `delta` to what the escrow keeps for `recipient` and to the token's total.
pub(crate) fn change_held_share(
    env: &Env,
    recipient: &Address,
    token: &Address,
    delta: i128,
) -> Result<(), PaidmarkError> {
    let share_key = DataKey::HeldShare(recipient.clone(), token.clone());
    let share = checked_add(held_share(env, recipient, token), delta)?;
    if share == 0 {
        env.storage().persistent().remove(&share_key);
    } else {
        env.storage().persistent().set(&share_key, &share);
        paidmark_types::ttl::bump_persistent(env, &share_key);
    }
    let total_key = DataKey::HeldTotal(token.clone());
    let total = checked_add(held_total(env, token), delta)?;
    env.storage().persistent().set(&total_key, &total);
    paidmark_types::ttl::bump_persistent(env, &total_key);
    Ok(())
}

/// Escrow balance of `token` that no invoice has locked.
pub(crate) fn unallocated_balance(env: &Env, token: &Address) -> Result<i128, PaidmarkError> {
    let balance = token::Client::new(env, token).balance(&env.current_contract_address());
    checked_sub(balance, tracked(env, token))
}

pub(crate) fn registered_token(env: &Env, symbol: &Symbol) -> Option<Address> {
    env.storage()
        .instance()
        .get(&DataKey::PayToken(symbol.clone()))
}

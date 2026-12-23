//! `paidmark-deposit-box`: the contract behind an invoice's deposit address.
//!
//! `paidmark-escrow` derives one box address per invoice and payer with
//! `salt = sha256(invoice id || payer)`, so the address itself says which
//! invoice the money is for and who gets it back. Tokens can be sent there
//! before the box exists; the escrow deploys it when it first moves the
//! money. Only the escrow can deploy at that address, because a contract
//! address is derived from its deployer and the salt.
//!
//! The box has no upgrade path and one entry point, which only its owner
//! (the escrow) can call.
#![no_std]

use soroban_sdk::{contract, contractimpl, contracttype, token, Address, Env, MuxedAddress};

#[cfg(test)]
mod test;

#[contracttype]
enum DataKey {
    Owner,
}

#[contract]
pub struct DepositBox;

#[contractimpl]
impl DepositBox {
    pub fn __constructor(env: Env, owner: Address) {
        env.storage().instance().set(&DataKey::Owner, &owner);
    }

    /// Owner-only: sends `amount` of `token` out of the box.
    pub fn pay(env: Env, token: Address, to: MuxedAddress, amount: i128) {
        Self::owner(env.clone()).require_auth();
        token::Client::new(&env, &token).transfer(&env.current_contract_address(), &to, &amount);
    }

    pub fn owner(env: Env) -> Address {
        // The constructor always sets it, atomically with the deployment.
        env.storage().instance().get(&DataKey::Owner).unwrap()
    }
}

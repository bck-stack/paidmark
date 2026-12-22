//! `waybill-account-factory`: deploys `waybill-passkey-account` instances at
//! deterministic addresses derived from the passkey credential id AND its
//! public key, so a relayer can create a user's smart account in one
//! sponsored transaction and nobody can squat that address with another key.
#![no_std]

use soroban_sdk::{
    contract, contractevent, contractimpl, contracttype, Address, Bytes, BytesN,
    ContractExecutable, Env,
};
use waybill_types::{verify_webauthn_assertion, WaybillError, WebAuthnSigData};

#[cfg(test)]
mod test;

#[contracttype]
enum DataKey {
    Admin,
    AccountWasm,
    Total,
    /// Deployed account by `sha256(credential_id || public_key)`.
    AccountBySalt(BytesN<32>),
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PasskeyAccountDeployed {
    #[topic]
    pub account: Address,
    pub account_salt: BytesN<32>,
    pub guardian: Option<Address>,
    pub rp_id_hash: Option<BytesN<32>>,
    pub index: u32,
}

#[contract]
pub struct AccountFactory;

/// Deployment salt `sha256(credential_id || public_key)`.
///
/// Binding the public key into the salt means the address of an account is a
/// commitment to the key that controls it. Someone who learns a victim's
/// credential id before deployment can only deploy at the address of
/// `(credential_id, attacker_key)`, never at the victim's address.
pub fn account_salt(env: &Env, credential_id: &Bytes, public_key: &BytesN<65>) -> BytesN<32> {
    let mut preimage = credential_id.clone();
    preimage.extend_from_array(&public_key.to_array());
    env.crypto().sha256(&preimage).to_bytes()
}

fn bump_instance(env: &Env) {
    waybill_types::ttl::bump_instance(env);
}

fn validate(credential_id: &Bytes, public_key: &BytesN<65>) -> Result<(), WaybillError> {
    if public_key.get(0) != Some(0x04) {
        return Err(WaybillError::InvalidPublicKey);
    }
    if credential_id.is_empty() {
        return Err(WaybillError::InvalidPublicKey);
    }
    Ok(())
}

#[contractimpl]
impl AccountFactory {
    pub fn __constructor(env: Env, admin: Address, account_wasm_hash: BytesN<32>) {
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage()
            .instance()
            .set(&DataKey::AccountWasm, &account_wasm_hash);
        env.storage().instance().set(&DataKey::Total, &0u32);
    }

    /// Deploys a passkey account for `(credential_id, public_key)` with salt
    /// `sha256(credential_id || public_key)`. Permissionless so a fee sponsor
    /// can submit it on the user's behalf; the user never needs XLM.
    ///
    /// `rp_id_hash` (`SHA-256(rpId)`) pins the account to one WebAuthn
    /// relying party; `None` accepts assertions from any origin.
    pub fn deploy_passkey_account(
        env: Env,
        credential_id: Bytes,
        public_key: BytesN<65>,
        guardian: Option<Address>,
        rp_id_hash: Option<BytesN<32>>,
    ) -> Result<Address, WaybillError> {
        validate(&credential_id, &public_key)?;
        let salt = account_salt(&env, &credential_id, &public_key);
        let key = DataKey::AccountBySalt(salt.clone());
        if env.storage().persistent().has(&key) {
            return Err(WaybillError::AccountAlreadyExists);
        }
        let wasm_hash: BytesN<32> = env
            .storage()
            .instance()
            .get(&DataKey::AccountWasm)
            .ok_or(WaybillError::NotInitialized)?;

        // `deploy_contract(ContractExecutable::Wasm(..))` is the SDK 30
        // replacement for the deprecated `deploy_v2`; it creates the contract
        // and runs its constructor atomically.
        let account = env
            .deployer()
            .with_current_contract(salt.clone())
            .deploy_contract(
                ContractExecutable::Wasm(wasm_hash),
                (
                    credential_id,
                    public_key,
                    guardian.clone(),
                    rp_id_hash.clone(),
                ),
            );

        env.storage().persistent().set(&key, &account);
        waybill_types::ttl::bump_persistent(&env, &key);
        let total: u32 = env.storage().instance().get(&DataKey::Total).unwrap_or(0);
        let total = total.checked_add(1).ok_or(WaybillError::MathOverflow)?;
        env.storage().instance().set(&DataKey::Total, &total);
        bump_instance(&env);

        PasskeyAccountDeployed {
            account: account.clone(),
            account_salt: salt,
            guardian,
            rp_id_hash,
            index: total,
        }
        .publish(&env);
        Ok(account)
    }

    /// The account deployed for `(credential_id, public_key)`, if any.
    pub fn get_account(env: Env, credential_id: Bytes, public_key: BytesN<65>) -> Option<Address> {
        let key = DataKey::AccountBySalt(account_salt(&env, &credential_id, &public_key));
        env.storage().persistent().get(&key)
    }

    /// The address a passkey account for `(credential_id, public_key)` has
    /// or will have.
    pub fn predict_address(env: Env, credential_id: Bytes, public_key: BytesN<65>) -> Address {
        let salt = account_salt(&env, &credential_id, &public_key);
        env.deployer()
            .with_current_contract(salt)
            .deployed_address()
    }

    /// Stateless WebAuthn check of an assertion against any P-256 key, using
    /// the same verifier as `PasskeyAccount::__check_auth` (including the
    /// optional RP ID hash pin). Lets a client prove a freshly generated
    /// passkey verifies on-chain in a zero-fee simulation, before any
    /// account exists.
    pub fn verify_assertion(
        env: Env,
        public_key: BytesN<65>,
        challenge: BytesN<32>,
        sig: WebAuthnSigData,
        rp_id_hash: Option<BytesN<32>>,
    ) -> Result<bool, WaybillError> {
        verify_webauthn_assertion(&env, &public_key, &challenge, &sig, rp_id_hash.as_ref())?;
        Ok(true)
    }

    pub fn total_accounts(env: Env) -> u32 {
        env.storage().instance().get(&DataKey::Total).unwrap_or(0)
    }

    pub fn account_wasm_hash(env: Env) -> Result<BytesN<32>, WaybillError> {
        env.storage()
            .instance()
            .get(&DataKey::AccountWasm)
            .ok_or(WaybillError::NotInitialized)
    }

    /// Admin-only update of the account Wasm used for future deployments.
    pub fn set_account_wasm(env: Env, account_wasm_hash: BytesN<32>) -> Result<(), WaybillError> {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(WaybillError::NotInitialized)?;
        admin.require_auth();
        env.storage()
            .instance()
            .set(&DataKey::AccountWasm, &account_wasm_hash);
        bump_instance(&env);
        Ok(())
    }
}

//! `paidmark-account-factory`: deploys `paidmark-passkey-account` instances at
//! deterministic addresses derived from the passkey credential id, its
//! public key, the pinned RP ID hash and the recovery guardian, so a relayer
//! can create a user's smart account in one sponsored transaction and nobody
//! can squat that address with another key, another guardian or another
//! relying party.
#![no_std]

use paidmark_types::{verify_webauthn_assertion, PaidmarkError, WebAuthnSigData};
use soroban_sdk::{
    contract, contractevent, contractimpl, contracttype, xdr::ToXdr, Address, Bytes, BytesN,
    ContractExecutable, Env,
};

#[cfg(test)]
mod test;

#[contracttype]
enum DataKey {
    Admin,
    AccountWasm,
    Total,
    /// Deployed account by `account_salt(..)`.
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

/// Deployment salt over every value that defines who controls the account:
///
/// ```text
/// sha256( u32_be(len(credential_id)) || credential_id
///      || public_key (65 bytes)
///      || 0x00                                   if rp_id_hash is None
///       | 0x01 || rp_id_hash (32 bytes)          if Some
///      || 0x00                                   if guardian is None
///       | 0x01 || u32_be(len(x)) || x            if Some, x = XDR(guardian) )
/// ```
///
/// The length prefixes and `None` / `Some` tags keep the encoding
/// injective, so no two different parameter sets share a preimage. An
/// address is then a commitment to its key, its RP ID pin and its guardian:
/// someone who learns a victim's public `(credential_id, public_key)` can
/// only deploy it with their own guardian or RP ID at a different address,
/// never at the victim's.
pub fn account_salt(
    env: &Env,
    credential_id: &Bytes,
    public_key: &BytesN<65>,
    guardian: &Option<Address>,
    rp_id_hash: &Option<BytesN<32>>,
) -> BytesN<32> {
    let mut preimage = Bytes::new(env);
    preimage.extend_from_array(&credential_id.len().to_be_bytes());
    preimage.append(credential_id);
    preimage.extend_from_array(&public_key.to_array());
    match rp_id_hash {
        None => preimage.push_back(0),
        Some(h) => {
            preimage.push_back(1);
            preimage.extend_from_array(&h.to_array());
        }
    }
    match guardian {
        None => preimage.push_back(0),
        Some(g) => {
            let x = g.clone().to_xdr(env);
            preimage.push_back(1);
            preimage.extend_from_array(&x.len().to_be_bytes());
            preimage.append(&x);
        }
    }
    env.crypto().sha256(&preimage).to_bytes()
}

fn bump_instance(env: &Env) {
    paidmark_types::ttl::bump_instance(env);
}

fn validate(credential_id: &Bytes, public_key: &BytesN<65>) -> Result<(), PaidmarkError> {
    if public_key.get(0) != Some(0x04) {
        return Err(PaidmarkError::InvalidPublicKey);
    }
    if credential_id.is_empty() {
        return Err(PaidmarkError::InvalidPublicKey);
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

    /// Deploys a passkey account for `(credential_id, public_key, guardian,
    /// rp_id_hash)` at the address derived from `account_salt` over all four.
    /// Permissionless so a fee sponsor can submit it on the user's behalf;
    /// the user never needs XLM.
    ///
    /// `rp_id_hash` (`SHA-256(rpId)`) pins the account to one WebAuthn
    /// relying party; `None` accepts assertions from any origin.
    pub fn deploy_passkey_account(
        env: Env,
        credential_id: Bytes,
        public_key: BytesN<65>,
        guardian: Option<Address>,
        rp_id_hash: Option<BytesN<32>>,
    ) -> Result<Address, PaidmarkError> {
        validate(&credential_id, &public_key)?;
        let salt = account_salt(&env, &credential_id, &public_key, &guardian, &rp_id_hash);
        let key = DataKey::AccountBySalt(salt.clone());
        if env.storage().persistent().has(&key) {
            return Err(PaidmarkError::AccountAlreadyExists);
        }
        let wasm_hash: BytesN<32> = env
            .storage()
            .instance()
            .get(&DataKey::AccountWasm)
            .ok_or(PaidmarkError::NotInitialized)?;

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
        paidmark_types::ttl::bump_persistent(&env, &key);
        let total: u32 = env.storage().instance().get(&DataKey::Total).unwrap_or(0);
        let total = total.checked_add(1).ok_or(PaidmarkError::MathOverflow)?;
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

    /// The account deployed for `(credential_id, public_key, guardian,
    /// rp_id_hash)`, if any.
    pub fn get_account(
        env: Env,
        credential_id: Bytes,
        public_key: BytesN<65>,
        guardian: Option<Address>,
        rp_id_hash: Option<BytesN<32>>,
    ) -> Option<Address> {
        let salt = account_salt(&env, &credential_id, &public_key, &guardian, &rp_id_hash);
        env.storage()
            .persistent()
            .get(&DataKey::AccountBySalt(salt))
    }

    /// The address a passkey account for `(credential_id, public_key,
    /// guardian, rp_id_hash)` has or will have.
    pub fn predict_address(
        env: Env,
        credential_id: Bytes,
        public_key: BytesN<65>,
        guardian: Option<Address>,
        rp_id_hash: Option<BytesN<32>>,
    ) -> Address {
        let salt = account_salt(&env, &credential_id, &public_key, &guardian, &rp_id_hash);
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
    ) -> Result<bool, PaidmarkError> {
        verify_webauthn_assertion(&env, &public_key, &challenge, &sig, rp_id_hash.as_ref())?;
        Ok(true)
    }

    pub fn total_accounts(env: Env) -> u32 {
        env.storage().instance().get(&DataKey::Total).unwrap_or(0)
    }

    pub fn account_wasm_hash(env: Env) -> Result<BytesN<32>, PaidmarkError> {
        env.storage()
            .instance()
            .get(&DataKey::AccountWasm)
            .ok_or(PaidmarkError::NotInitialized)
    }

    /// Admin-only update of the account Wasm used for future deployments.
    pub fn set_account_wasm(env: Env, account_wasm_hash: BytesN<32>) -> Result<(), PaidmarkError> {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(PaidmarkError::NotInitialized)?;
        admin.require_auth();
        env.storage()
            .instance()
            .set(&DataKey::AccountWasm, &account_wasm_hash);
        bump_instance(&env);
        Ok(())
    }
}

//! `paidmark-passkey-account`: a seed-free smart account controlled by a
//! WebAuthn ES256 (P-256) passkey.
//!
//! `__check_auth` verifies a full W3C WebAuthn assertion whose challenge is
//! the Soroban authorization payload, using the native `secp256r1_verify`
//! host function (CAP-51). When the account was created with an
//! `rp_id_hash`, the assertion's authenticator data must also start with
//! exactly that hash, so a signature produced for another relying party
//! (a phishing origin) is rejected with `RpIdMismatch`. An optional recovery
//! guardian may authorize `rotate_passkey` only, through CAP-71 delegated
//! signers.
#![no_std]

use paidmark_types::{verify_webauthn_assertion, PaidmarkError, WebAuthnSigData};
use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contractevent, contractimpl, contracttype,
    crypto::Hash,
    Address, Bytes, BytesN, Env, Symbol, Vec,
};

#[cfg(test)]
mod test;

/// Maximum WebAuthn credential id length accepted (W3C allows up to 1023).
pub const MAX_CREDENTIAL_ID_LEN: u32 = 1023;

/// Signer metadata stored by the account.
///
/// `rp_id_hash` is `SHA-256(rpId)` of the relying party the passkey belongs
/// to. `Some` pins every assertion to that relying party; `None` accepts
/// assertions from any origin (multi-origin demo and CLI use).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PasskeySignerInfo {
    pub credential_id: Bytes,
    pub public_key: BytesN<65>,
    pub created_ledger: u32,
    pub auth_count: u32,
    pub rotation_count: u32,
    pub guardian: Option<Address>,
    pub rp_id_hash: Option<BytesN<32>>,
}

#[contracttype]
enum DataKey {
    Signer,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PasskeyRotated {
    #[topic]
    pub account: Address,
    pub public_key: BytesN<65>,
    pub rotation_count: u32,
}

#[contract]
pub struct PasskeyAccount;

fn validate_signer(credential_id: &Bytes, public_key: &BytesN<65>) -> Result<(), PaidmarkError> {
    if public_key.get(0) != Some(0x04) {
        return Err(PaidmarkError::InvalidPublicKey);
    }
    let len = credential_id.len();
    if len == 0 || len > MAX_CREDENTIAL_ID_LEN {
        return Err(PaidmarkError::InvalidPublicKey);
    }
    Ok(())
}

fn load_signer(env: &Env) -> Result<PasskeySignerInfo, PaidmarkError> {
    env.storage()
        .instance()
        .get(&DataKey::Signer)
        .ok_or(PaidmarkError::NotInitialized)
}

fn save_signer(env: &Env, info: &PasskeySignerInfo) {
    env.storage().instance().set(&DataKey::Signer, info);
    paidmark_types::ttl::bump_instance(env);
}

/// The guardian may only approve a call to this account's own
/// `rotate_passkey`.
fn contexts_are_recovery_only(env: &Env, auth_contexts: &Vec<Context>) -> bool {
    if auth_contexts.is_empty() {
        return false;
    }
    let me = env.current_contract_address();
    auth_contexts.iter().all(|ctx| match ctx {
        Context::Contract(c) => c.contract == me && c.fn_name == Symbol::new(env, "rotate_passkey"),
        _ => false,
    })
}

#[contractimpl]
impl PasskeyAccount {
    pub fn __constructor(
        env: Env,
        credential_id: Bytes,
        public_key: BytesN<65>,
        guardian: Option<Address>,
        rp_id_hash: Option<BytesN<32>>,
    ) -> Result<(), PaidmarkError> {
        if env.storage().instance().has(&DataKey::Signer) {
            return Err(PaidmarkError::AlreadyInitialized);
        }
        validate_signer(&credential_id, &public_key)?;
        save_signer(
            &env,
            &PasskeySignerInfo {
                credential_id,
                public_key,
                created_ledger: env.ledger().sequence(),
                auth_count: 0,
                rotation_count: 0,
                guardian,
                rp_id_hash,
            },
        );
        Ok(())
    }

    pub fn get_signer(env: Env) -> Result<PasskeySignerInfo, PaidmarkError> {
        load_signer(&env)
    }

    /// Verifies a WebAuthn assertion over `challenge` against the stored
    /// passkey (and the pinned RP ID hash, if any) without changing state.
    /// Intended for zero-fee simulation.
    pub fn verify_assertion_preview(
        env: Env,
        challenge: BytesN<32>,
        sig: WebAuthnSigData,
    ) -> Result<bool, PaidmarkError> {
        let info = load_signer(&env)?;
        verify_webauthn_assertion(
            &env,
            &info.public_key,
            &challenge,
            &sig,
            info.rp_id_hash.as_ref(),
        )?;
        Ok(true)
    }

    /// Replaces the passkey. Must be authorized by this account itself, so
    /// either by the current passkey or by the guardian through delegation.
    /// The pinned RP ID hash is kept: the new passkey must belong to the same
    /// relying party.
    pub fn rotate_passkey(
        env: Env,
        new_credential_id: Bytes,
        new_public_key: BytesN<65>,
    ) -> Result<PasskeySignerInfo, PaidmarkError> {
        env.current_contract_address().require_auth();
        validate_signer(&new_credential_id, &new_public_key)?;
        let mut info = load_signer(&env)?;
        info.credential_id = new_credential_id;
        info.public_key = new_public_key.clone();
        info.rotation_count = info
            .rotation_count
            .checked_add(1)
            .ok_or(PaidmarkError::MathOverflow)?;
        save_signer(&env, &info);
        PasskeyRotated {
            account: env.current_contract_address(),
            public_key: new_public_key,
            rotation_count: info.rotation_count,
        }
        .publish(&env);
        Ok(info)
    }
}

#[contractimpl]
impl CustomAccountInterface for PasskeyAccount {
    type Signature = Option<WebAuthnSigData>;
    type Error = PaidmarkError;

    fn __check_auth(
        env: Env,
        signature_payload: Hash<32>,
        signature: Option<WebAuthnSigData>,
        auth_contexts: Vec<Context>,
    ) -> Result<(), PaidmarkError> {
        let mut info = load_signer(&env)?;

        // CAP-71 delegated signer path: only the registered guardian, and
        // only for recovery.
        let delegates = env.custom_account().get_delegated_signers();
        if !delegates.is_empty() {
            let guardian = info.guardian.clone().ok_or(PaidmarkError::Unauthorized)?;
            if delegates.len() != 1
                || delegates.get_unchecked(0) != guardian
                || !contexts_are_recovery_only(&env, &auth_contexts)
            {
                return Err(PaidmarkError::Unauthorized);
            }
            env.custom_account().delegate_auth(&guardian);
            return Ok(());
        }

        // Passkey path: the WebAuthn challenge must be the auth payload and,
        // when pinned, the authenticator must have signed for the pinned RP ID.
        let sig = signature.ok_or(PaidmarkError::Unauthorized)?;
        let challenge: BytesN<32> = signature_payload.to_bytes();
        verify_webauthn_assertion(
            &env,
            &info.public_key,
            &challenge,
            &sig,
            info.rp_id_hash.as_ref(),
        )?;
        info.auth_count = info
            .auth_count
            .checked_add(1)
            .ok_or(PaidmarkError::MathOverflow)?;
        save_signer(&env, &info);
        Ok(())
    }
}

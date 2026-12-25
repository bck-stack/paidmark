//! `paidmark-passkey-account`: a seed-free smart account controlled by a
//! WebAuthn ES256 (P-256) passkey.
//!
//! `__check_auth` verifies a full W3C WebAuthn assertion whose challenge is
//! the Soroban authorization payload, using the native `secp256r1_verify`
//! host function (CAP-51). When the account was created with an
//! `rp_id_hash`, the assertion's authenticator data must also start with
//! exactly that hash, so a signature produced for another relying party
//! (a phishing origin) is rejected with `RpIdMismatch`.
//!
//! An optional recovery guardian may authorize `propose_recovery` only, through
//! CAP-71 delegated signers. The proposed passkey takes over after
//! `recovery_delay_secs`; until then the passkey in use can stop it
//! (`cancel_recovery`) and name another guardian (`set_guardian`), so a stolen
//! recovery key cannot take the account at once.
#![no_std]

use paidmark_types::{
    p256::is_on_curve, signature_count, user_verified, verify_webauthn_assertion, AccountRules,
    PaidmarkError, WebAuthnSigData,
};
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

/// Signer metadata stored by the account; the last four fields are the account's
/// `AccountRules`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PasskeySignerInfo {
    pub credential_id: Bytes,
    pub public_key: BytesN<65>,
    pub created_ledger: u32,
    pub auth_count: u32,
    pub rotation_count: u32,
    /// Highest signature counter an authenticator has reported so far.
    pub sign_count: u32,
    pub guardian: Option<Address>,
    pub recovery_delay_secs: u32,
    pub rp_id_hash: Option<BytesN<32>>,
    pub require_verification: bool,
}

/// A passkey the guardian proposed. It takes over at `ready_at`, not before.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Recovery {
    pub credential_id: Bytes,
    pub public_key: BytesN<65>,
    pub ready_at: u64,
}

#[contracttype]
enum DataKey {
    Signer,
    Recovery,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PasskeyRotated {
    #[topic]
    pub account: Address,
    pub public_key: BytesN<65>,
    pub rotation_count: u32,
}

/// Somebody asked for another passkey on this account. The owner has until
/// `ready_at` to stop it.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RecoveryProposed {
    #[topic]
    pub account: Address,
    pub public_key: BytesN<65>,
    pub ready_at: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RecoveryCancelled {
    #[topic]
    pub account: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GuardianChanged {
    #[topic]
    pub account: Address,
    pub guardian: Option<Address>,
}

/// An authenticator reported a lower signature counter than before. Two
/// signatures that cross on their way do this too, so it stops nothing; a copy
/// of the key would show up here.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SignCountWentBack {
    #[topic]
    pub account: Address,
    pub last: u32,
    pub reported: u32,
}

#[contract]
pub struct PasskeyAccount;

fn validate_signer(credential_id: &Bytes, public_key: &BytesN<65>) -> Result<(), PaidmarkError> {
    if !is_on_curve(&public_key.to_array()) {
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

/// Checks an assertion against the passkey and the account's rules.
fn verify(
    env: &Env,
    info: &PasskeySignerInfo,
    challenge: &BytesN<32>,
    sig: &WebAuthnSigData,
) -> Result<(), PaidmarkError> {
    if info.require_verification && !user_verified(sig) {
        return Err(PaidmarkError::UserVerificationMissing);
    }
    verify_webauthn_assertion(
        env,
        &info.public_key,
        challenge,
        sig,
        info.rp_id_hash.as_ref(),
    )
}

/// Puts another passkey on the account and drops every open proposal.
fn install(
    env: &Env,
    credential_id: Bytes,
    public_key: BytesN<65>,
) -> Result<PasskeySignerInfo, PaidmarkError> {
    let mut info = load_signer(env)?;
    info.credential_id = credential_id;
    info.public_key = public_key.clone();
    info.sign_count = 0;
    info.rotation_count = info
        .rotation_count
        .checked_add(1)
        .ok_or(PaidmarkError::MathOverflow)?;
    env.storage().instance().remove(&DataKey::Recovery);
    save_signer(env, &info);
    PasskeyRotated {
        account: env.current_contract_address(),
        public_key,
        rotation_count: info.rotation_count,
    }
    .publish(env);
    Ok(info)
}

/// The guardian may only approve a call to this account's own
/// `propose_recovery`.
fn contexts_are_recovery_only(env: &Env, auth_contexts: &Vec<Context>) -> bool {
    if auth_contexts.is_empty() {
        return false;
    }
    let me = env.current_contract_address();
    auth_contexts.iter().all(|ctx| match ctx {
        Context::Contract(c) => {
            c.contract == me && c.fn_name == Symbol::new(env, "propose_recovery")
        }
        _ => false,
    })
}

#[contractimpl]
impl PasskeyAccount {
    pub fn __constructor(
        env: Env,
        credential_id: Bytes,
        public_key: BytesN<65>,
        rules: AccountRules,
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
                sign_count: 0,
                guardian: rules.guardian,
                recovery_delay_secs: rules.recovery_delay_secs,
                rp_id_hash: rules.rp_id_hash,
                require_verification: rules.require_verification,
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
        verify(&env, &info, &challenge, &sig)?;
        Ok(true)
    }

    /// Replaces the passkey at once. Authorized by the passkey in use. The
    /// pinned RP ID hash is kept: the new passkey must belong to the same
    /// relying party.
    pub fn rotate_passkey(
        env: Env,
        new_credential_id: Bytes,
        new_public_key: BytesN<65>,
    ) -> Result<PasskeySignerInfo, PaidmarkError> {
        env.current_contract_address().require_auth();
        validate_signer(&new_credential_id, &new_public_key)?;
        install(&env, new_credential_id, new_public_key)
    }

    /// Proposes another passkey for an account whose own is lost. The one
    /// call the guardian can authorize. Returns when `finish_recovery` can
    /// put it on the account; a new proposal starts the wait again.
    pub fn propose_recovery(
        env: Env,
        credential_id: Bytes,
        public_key: BytesN<65>,
    ) -> Result<u64, PaidmarkError> {
        env.current_contract_address().require_auth();
        validate_signer(&credential_id, &public_key)?;
        let delay = u64::from(load_signer(&env)?.recovery_delay_secs);
        let ready_at = env
            .ledger()
            .timestamp()
            .checked_add(delay)
            .ok_or(PaidmarkError::MathOverflow)?;
        env.storage().instance().set(
            &DataKey::Recovery,
            &Recovery {
                credential_id,
                public_key: public_key.clone(),
                ready_at,
            },
        );
        paidmark_types::ttl::bump_instance(&env);
        RecoveryProposed {
            account: env.current_contract_address(),
            public_key,
            ready_at,
        }
        .publish(&env);
        Ok(ready_at)
    }

    /// Permissionless once the wait is over: the proposed passkey takes over.
    pub fn finish_recovery(env: Env) -> Result<PasskeySignerInfo, PaidmarkError> {
        let recovery = Self::get_recovery(env.clone()).ok_or(PaidmarkError::RecoveryNotReady)?;
        if env.ledger().timestamp() < recovery.ready_at {
            return Err(PaidmarkError::RecoveryNotReady);
        }
        install(&env, recovery.credential_id, recovery.public_key)
    }

    /// Stops a proposed recovery. Authorized by the passkey in use.
    pub fn cancel_recovery(env: Env) -> Result<(), PaidmarkError> {
        env.current_contract_address().require_auth();
        if !env.storage().instance().has(&DataKey::Recovery) {
            return Err(PaidmarkError::RecoveryNotReady);
        }
        env.storage().instance().remove(&DataKey::Recovery);
        RecoveryCancelled {
            account: env.current_contract_address(),
        }
        .publish(&env);
        Ok(())
    }

    /// Names another guardian, or none, and drops what the old one proposed.
    /// Authorized by the passkey in use.
    pub fn set_guardian(env: Env, guardian: Option<Address>) -> Result<(), PaidmarkError> {
        env.current_contract_address().require_auth();
        let mut info = load_signer(&env)?;
        info.guardian = guardian.clone();
        env.storage().instance().remove(&DataKey::Recovery);
        save_signer(&env, &info);
        GuardianChanged {
            account: env.current_contract_address(),
            guardian,
        }
        .publish(&env);
        Ok(())
    }

    /// The proposed recovery, if there is one.
    pub fn get_recovery(env: Env) -> Option<Recovery> {
        env.storage().instance().get(&DataKey::Recovery)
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
        verify(&env, &info, &challenge, &sig)?;
        let reported = signature_count(&sig);
        if reported > 0 && reported <= info.sign_count {
            SignCountWentBack {
                account: env.current_contract_address(),
                last: info.sign_count,
                reported,
            }
            .publish(&env);
        }
        info.sign_count = info.sign_count.max(reported);
        info.auth_count = info
            .auth_count
            .checked_add(1)
            .ok_or(PaidmarkError::MathOverflow)?;
        save_signer(&env, &info);
        Ok(())
    }
}

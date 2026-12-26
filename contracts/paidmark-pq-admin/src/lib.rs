//! `paidmark-pq-admin`: post-quantum (ML-DSA-65) timelocked admin smart account
//! prepared for the next deployment of `paidmark-escrow` and `paidmark-fx-guard`.
//!
//! Existing deployed contracts have no `set_admin` method, so this contract is
//! meant to be passed as `admin` in `__constructor` on the next deployment.
//!
//! Governance flow:
//! 1. Admin signs `propose(target, fn_name, args_hash, nonce, pq_sig)` with
//!    FIPS 204 ML-DSA-65 (verified natively via `env.crypto().ml_dsa_65_verify`).
//! 2. The proposal waits at least `MIN_TIMELOCK_SECS` (48 hours). During that
//!    window the admin can stop it with `cancel(proposal_id, nonce, pq_sig)`.
//! 3. Once `ledger.timestamp() >= ready_at`, the target admin call
//!    (`escrow.set_pay_token`, `escrow.set_arbiter`, `fx_guard.set_config`, ...)
//!    invokes `admin.require_auth()`, which enters `__check_auth` with
//!    `signature = proposal_id`. `__check_auth` checks the exact `(target,
//!    fn_name, sha256(XDR(args)))` binding and marks the proposal executed.
#![no_std]

use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contracterror, contractevent, contractimpl, contracttype,
    crypto::Hash,
    xdr::ToXdr,
    Address, Bytes, BytesN, Env, Symbol, Val, Vec,
};

#[cfg(test)]
mod test;

/// FIPS 204 ML-DSA-65 raw public key length in bytes.
pub const MLDSA65_PK_LEN: u32 = 1_952;
/// FIPS 204 ML-DSA-65 raw signature length in bytes.
pub const MLDSA65_SIG_LEN: u32 = 3_309;
/// Domain separation context passed to `ml_dsa_65_verify`.
pub const PAIDMARK_PQ_CONTEXT: &[u8] = b"paidmark/pq-admin/v1";
/// Minimum timelock delay enforced on every admin action and key rotation (48 hours).
pub const MIN_TIMELOCK_SECS: u64 = 48 * 3_600;
/// Maximum configurable timelock delay (30 days).
pub const MAX_TIMELOCK_SECS: u64 = 30 * 86_400;

/// Post-quantum signature supplied at proposal, cancel, or key rotation time.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PqSignaturePayload {
    pub public_key: Bytes,
    pub signature: Bytes,
}

/// Core admin configuration stored in instance storage.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdminState {
    pub pk_hash: BytesN<32>,
    pub pq_nonce: u64,
    pub timelock_secs: u64,
    pub next_proposal_id: u64,
}

/// A queued admin contract invocation bound to exact target, function, and arguments.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Proposal {
    pub id: u64,
    pub target: Address,
    pub fn_name: Symbol,
    pub args_hash: BytesN<32>,
    pub ready_at: u64,
    pub executed: bool,
    pub cancelled: bool,
}

/// A queued ML-DSA-65 public key commitment rotation waiting out the timelock.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct KeyRotation {
    pub new_pk_hash: BytesN<32>,
    pub ready_at: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
enum DataKey {
    State,
    Proposal(u64),
    PendingRotation,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum PqAdminError {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    InvalidTimelock = 3,
    InvalidNonce = 4,
    InvalidPublicKeyLength = 5,
    InvalidSignatureLength = 6,
    KeyCommitmentMismatch = 7,
    ProposalNotFound = 8,
    ProposalAlreadyExecuted = 9,
    ProposalCancelled = 10,
    TimelockActive = 11,
    InvalidAuthContext = 12,
    ProposalMismatch = 13,
    NoPendingRotation = 14,
    ArithmeticOverflow = 15,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProposalCreated {
    #[topic]
    pub proposal_id: u64,
    #[topic]
    pub target: Address,
    pub fn_name: Symbol,
    pub args_hash: BytesN<32>,
    pub ready_at: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProposalCancelled {
    #[topic]
    pub proposal_id: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProposalExecuted {
    #[topic]
    pub proposal_id: u64,
    #[topic]
    pub target: Address,
    pub fn_name: Symbol,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct KeyRotationProposed {
    pub new_pk_hash: BytesN<32>,
    pub ready_at: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct KeyRotationCompleted {
    pub new_pk_hash: BytesN<32>,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct KeyRotationCancelled {
    pub cancelled_pk_hash: BytesN<32>,
}

fn load_state(env: &Env) -> Result<AdminState, PqAdminError> {
    env.storage()
        .instance()
        .get(&DataKey::State)
        .ok_or(PqAdminError::NotInitialized)
}

fn save_state(env: &Env, state: &AdminState) {
    env.storage().instance().set(&DataKey::State, state);
    paidmark_types::ttl::bump_instance(env);
}

fn build_action_message(env: &Env, tag: &[u8], nonce: u64, payload_hash: &BytesN<32>) -> Bytes {
    let mut msg = Bytes::from_slice(env, PAIDMARK_PQ_CONTEXT);
    msg.append(&Bytes::from_array(
        env,
        &env.ledger().network_id().to_array(),
    ));
    msg.append(&env.current_contract_address().to_xdr(env));
    msg.append(&Bytes::from_slice(env, tag));
    msg.append(&Bytes::from_array(env, &nonce.to_be_bytes()));
    msg.append(&Bytes::from_array(env, &payload_hash.to_array()));
    msg
}

fn verify_mldsa65(
    env: &Env,
    expected_pk_hash: &BytesN<32>,
    msg: &Bytes,
    pq_sig: &PqSignaturePayload,
) -> Result<(), PqAdminError> {
    if pq_sig.public_key.len() != MLDSA65_PK_LEN {
        return Err(PqAdminError::InvalidPublicKeyLength);
    }
    if pq_sig.signature.len() != MLDSA65_SIG_LEN {
        return Err(PqAdminError::InvalidSignatureLength);
    }
    let pk_hash: BytesN<32> = env.crypto().sha256(&pq_sig.public_key).into();
    if pk_hash != *expected_pk_hash {
        return Err(PqAdminError::KeyCommitmentMismatch);
    }
    let mut pk_buf = [0u8; MLDSA65_PK_LEN as usize];
    let mut sig_buf = [0u8; MLDSA65_SIG_LEN as usize];
    pq_sig.public_key.copy_into_slice(&mut pk_buf);
    pq_sig.signature.copy_into_slice(&mut sig_buf);
    let pk = BytesN::<{ MLDSA65_PK_LEN as usize }>::from_array(env, &pk_buf);
    let sig = BytesN::<{ MLDSA65_SIG_LEN as usize }>::from_array(env, &sig_buf);
    let ctx = Bytes::from_slice(env, PAIDMARK_PQ_CONTEXT);
    // Traps the host transaction if the signature is invalid.
    env.crypto().ml_dsa_65_verify(&pk, msg, &sig, &ctx);
    Ok(())
}

#[contract]
pub struct PaidmarkPqAdmin;

#[contractimpl]
impl PaidmarkPqAdmin {
    /// Initializes the post-quantum admin account with an ML-DSA-65 key hash
    /// and a timelock of at least 48 hours (`MIN_TIMELOCK_SECS`).
    pub fn __constructor(
        env: Env,
        pk_hash: BytesN<32>,
        timelock_secs: u64,
    ) -> Result<(), PqAdminError> {
        if env.storage().instance().has(&DataKey::State) {
            return Err(PqAdminError::AlreadyInitialized);
        }
        if !(MIN_TIMELOCK_SECS..=MAX_TIMELOCK_SECS).contains(&timelock_secs) {
            return Err(PqAdminError::InvalidTimelock);
        }
        save_state(
            &env,
            &AdminState {
                pk_hash,
                pq_nonce: 0,
                timelock_secs,
                next_proposal_id: 1,
            },
        );
        Ok(())
    }

    /// Computes the exact `args_hash` checked by `__check_auth` for a call's
    /// argument vector.
    pub fn hash_args(env: Env, args: Vec<Val>) -> BytesN<32> {
        env.crypto().sha256(&args.to_xdr(&env)).into()
    }

    /// Queues an admin invocation on `target` after verifying an ML-DSA-65
    /// signature. The proposal becomes executable at `now + timelock_secs`.
    pub fn propose(
        env: Env,
        target: Address,
        fn_name: Symbol,
        args_hash: BytesN<32>,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<u64, PqAdminError> {
        let mut state = load_state(&env)?;
        if nonce != state.pq_nonce {
            return Err(PqAdminError::InvalidNonce);
        }
        let mut payload = target.clone().to_xdr(&env);
        payload.append(&fn_name.clone().to_xdr(&env));
        payload.append(&Bytes::from_array(&env, &args_hash.to_array()));
        let payload_hash: BytesN<32> = env.crypto().sha256(&payload).into();
        let msg = build_action_message(&env, b"propose", nonce, &payload_hash);
        verify_mldsa65(&env, &state.pk_hash, &msg, &pq_sig)?;

        let id = state.next_proposal_id;
        state.next_proposal_id = id.checked_add(1).ok_or(PqAdminError::ArithmeticOverflow)?;
        state.pq_nonce = nonce
            .checked_add(1)
            .ok_or(PqAdminError::ArithmeticOverflow)?;
        let ready_at = env
            .ledger()
            .timestamp()
            .checked_add(state.timelock_secs)
            .ok_or(PqAdminError::ArithmeticOverflow)?;

        let proposal = Proposal {
            id,
            target: target.clone(),
            fn_name: fn_name.clone(),
            args_hash: args_hash.clone(),
            ready_at,
            executed: false,
            cancelled: false,
        };
        let key = DataKey::Proposal(id);
        env.storage().persistent().set(&key, &proposal);
        paidmark_types::ttl::bump_persistent(&env, &key);
        save_state(&env, &state);

        ProposalCreated {
            proposal_id: id,
            target,
            fn_name,
            args_hash,
            ready_at,
        }
        .publish(&env);

        Ok(id)
    }

    /// Cancels an unexecuted proposal before it executes.
    pub fn cancel(
        env: Env,
        proposal_id: u64,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), PqAdminError> {
        let mut state = load_state(&env)?;
        if nonce != state.pq_nonce {
            return Err(PqAdminError::InvalidNonce);
        }
        let payload_hash: BytesN<32> = env
            .crypto()
            .sha256(&Bytes::from_array(&env, &proposal_id.to_be_bytes()))
            .into();
        let msg = build_action_message(&env, b"cancel", nonce, &payload_hash);
        verify_mldsa65(&env, &state.pk_hash, &msg, &pq_sig)?;

        let key = DataKey::Proposal(proposal_id);
        let mut proposal: Proposal = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(PqAdminError::ProposalNotFound)?;
        if proposal.executed {
            return Err(PqAdminError::ProposalAlreadyExecuted);
        }
        if proposal.cancelled {
            return Err(PqAdminError::ProposalCancelled);
        }
        proposal.cancelled = true;
        env.storage().persistent().set(&key, &proposal);
        paidmark_types::ttl::bump_persistent(&env, &key);

        state.pq_nonce = nonce
            .checked_add(1)
            .ok_or(PqAdminError::ArithmeticOverflow)?;
        save_state(&env, &state);

        ProposalCancelled { proposal_id }.publish(&env);
        Ok(())
    }

    /// Queues a replacement ML-DSA-65 public key commitment with the same
    /// timelock delay.
    pub fn propose_key_rotation(
        env: Env,
        new_pk_hash: BytesN<32>,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<u64, PqAdminError> {
        let mut state = load_state(&env)?;
        if nonce != state.pq_nonce {
            return Err(PqAdminError::InvalidNonce);
        }
        let payload_hash: BytesN<32> = env
            .crypto()
            .sha256(&Bytes::from_array(&env, &new_pk_hash.to_array()))
            .into();
        let msg = build_action_message(&env, b"rotate_key", nonce, &payload_hash);
        verify_mldsa65(&env, &state.pk_hash, &msg, &pq_sig)?;

        let ready_at = env
            .ledger()
            .timestamp()
            .checked_add(state.timelock_secs)
            .ok_or(PqAdminError::ArithmeticOverflow)?;
        let rotation = KeyRotation {
            new_pk_hash: new_pk_hash.clone(),
            ready_at,
        };
        env.storage()
            .instance()
            .set(&DataKey::PendingRotation, &rotation);
        state.pq_nonce = nonce
            .checked_add(1)
            .ok_or(PqAdminError::ArithmeticOverflow)?;
        save_state(&env, &state);

        KeyRotationProposed {
            new_pk_hash,
            ready_at,
        }
        .publish(&env);
        Ok(ready_at)
    }

    /// Cancels a pending ML-DSA-65 key rotation.
    pub fn cancel_key_rotation(
        env: Env,
        nonce: u64,
        pq_sig: PqSignaturePayload,
    ) -> Result<(), PqAdminError> {
        let mut state = load_state(&env)?;
        if nonce != state.pq_nonce {
            return Err(PqAdminError::InvalidNonce);
        }
        let pending: KeyRotation = env
            .storage()
            .instance()
            .get(&DataKey::PendingRotation)
            .ok_or(PqAdminError::NoPendingRotation)?;
        let payload_hash: BytesN<32> = env
            .crypto()
            .sha256(&Bytes::from_array(&env, &pending.new_pk_hash.to_array()))
            .into();
        let msg = build_action_message(&env, b"cancel_rotate", nonce, &payload_hash);
        verify_mldsa65(&env, &state.pk_hash, &msg, &pq_sig)?;

        env.storage().instance().remove(&DataKey::PendingRotation);
        state.pq_nonce = nonce
            .checked_add(1)
            .ok_or(PqAdminError::ArithmeticOverflow)?;
        save_state(&env, &state);

        KeyRotationCancelled {
            cancelled_pk_hash: pending.new_pk_hash,
        }
        .publish(&env);
        Ok(())
    }

    /// Finalizes a pending ML-DSA-65 key rotation once its timelock expires.
    pub fn finish_key_rotation(env: Env) -> Result<(), PqAdminError> {
        let mut state = load_state(&env)?;
        let pending: KeyRotation = env
            .storage()
            .instance()
            .get(&DataKey::PendingRotation)
            .ok_or(PqAdminError::NoPendingRotation)?;
        if env.ledger().timestamp() < pending.ready_at {
            return Err(PqAdminError::TimelockActive);
        }
        state.pk_hash = pending.new_pk_hash.clone();
        env.storage().instance().remove(&DataKey::PendingRotation);
        save_state(&env, &state);

        KeyRotationCompleted {
            new_pk_hash: pending.new_pk_hash,
        }
        .publish(&env);
        Ok(())
    }

    pub fn get_state(env: Env) -> Result<AdminState, PqAdminError> {
        load_state(&env)
    }

    pub fn get_proposal(env: Env, proposal_id: u64) -> Option<Proposal> {
        env.storage()
            .persistent()
            .get(&DataKey::Proposal(proposal_id))
    }

    pub fn get_pending_rotation(env: Env) -> Option<KeyRotation> {
        env.storage().instance().get(&DataKey::PendingRotation)
    }
}

#[contractimpl]
impl CustomAccountInterface for PaidmarkPqAdmin {
    type Signature = u64;
    type Error = PqAdminError;

    #[allow(non_snake_case)]
    fn __check_auth(
        env: Env,
        _signature_payload: Hash<32>,
        proposal_id: u64,
        auth_contexts: Vec<Context>,
    ) -> Result<(), PqAdminError> {
        if auth_contexts.len() != 1 {
            return Err(PqAdminError::InvalidAuthContext);
        }
        let ctx = match auth_contexts.get(0) {
            Some(Context::Contract(c)) => c,
            _ => return Err(PqAdminError::InvalidAuthContext),
        };

        let key = DataKey::Proposal(proposal_id);
        let mut proposal: Proposal = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(PqAdminError::ProposalNotFound)?;
        if proposal.cancelled {
            return Err(PqAdminError::ProposalCancelled);
        }
        if proposal.executed {
            return Err(PqAdminError::ProposalAlreadyExecuted);
        }
        if env.ledger().timestamp() < proposal.ready_at {
            return Err(PqAdminError::TimelockActive);
        }

        let actual_hash: BytesN<32> = env.crypto().sha256(&ctx.args.to_xdr(&env)).into();
        if ctx.contract != proposal.target
            || ctx.fn_name != proposal.fn_name
            || actual_hash != proposal.args_hash
        {
            return Err(PqAdminError::ProposalMismatch);
        }

        proposal.executed = true;
        env.storage().persistent().set(&key, &proposal);
        paidmark_types::ttl::bump_persistent(&env, &key);

        ProposalExecuted {
            proposal_id,
            target: ctx.contract,
            fn_name: ctx.fn_name,
        }
        .publish(&env);

        Ok(())
    }
}

#![cfg(test)]

use super::*;
use ml_dsa::{ExpandedSigningKey, MlDsa65};
use paidmark_escrow::{Escrow, EscrowClient};
use paidmark_fx_guard::{FxConfig, FxGuard, FxGuardClient};
use soroban_sdk::{
    symbol_short,
    testutils::{Address as _, EnvTestConfig, Ledger as _},
    vec,
    xdr::{
        InvokeContractArgs, ScAddress, ScSymbol, ScVal, SorobanAddressCredentials,
        SorobanAuthorizationEntry, SorobanAuthorizedFunction, SorobanAuthorizedInvocation,
        SorobanCredentials, VecM,
    },
    IntoVal, TryFromVal,
};

const NOW: u64 = 1_800_000_000;

struct PqSigner {
    sk: ExpandedSigningKey<MlDsa65>,
}

impl PqSigner {
    fn from_seed(seed: [u8; 32]) -> Self {
        Self {
            sk: ExpandedSigningKey::<MlDsa65>::from_seed(&seed.into()),
        }
    }

    fn pk_bytes(&self, env: &Env) -> Bytes {
        Bytes::from_array(env, &self.sk.verifying_key().encode().into())
    }

    fn pk_hash(&self, env: &Env) -> BytesN<32> {
        env.crypto().sha256(&self.pk_bytes(env)).into()
    }

    fn sign_action(
        &self,
        env: &Env,
        admin_addr: &Address,
        tag: &[u8],
        nonce: u64,
        payload_hash: &BytesN<32>,
    ) -> PqSignaturePayload {
        let mut msg = Bytes::from_slice(env, PAIDMARK_PQ_CONTEXT);
        msg.append(&Bytes::from_array(
            env,
            &env.ledger().network_id().to_array(),
        ));
        msg.append(&admin_addr.to_xdr(env));
        msg.append(&Bytes::from_slice(env, tag));
        msg.append(&Bytes::from_array(env, &nonce.to_be_bytes()));
        msg.append(&Bytes::from_array(env, &payload_hash.to_array()));

        let mut msg_vec = alloc::vec![0u8; msg.len() as usize];
        msg.copy_into_slice(&mut msg_vec);
        let sig_raw = self
            .sk
            .sign_deterministic(&msg_vec, PAIDMARK_PQ_CONTEXT)
            .unwrap();
        PqSignaturePayload {
            public_key: self.pk_bytes(env),
            signature: Bytes::from_array(env, &sig_raw.encode().into()),
        }
    }
}

extern crate alloc;

fn proposal_payload_hash(
    env: &Env,
    target: &Address,
    fn_name: &Symbol,
    args_hash: &BytesN<32>,
) -> BytesN<32> {
    let mut payload = target.to_xdr(env);
    payload.append(&fn_name.to_xdr(env));
    payload.append(&Bytes::from_array(env, &args_hash.to_array()));
    env.crypto().sha256(&payload).into()
}

fn build_proposal_auth(
    env: &Env,
    admin_addr: &Address,
    target: &Address,
    fn_name: &str,
    args: Vec<Val>,
    proposal_id: u64,
    nonce: i64,
) -> SorobanAuthorizationEntry {
    let contract_addr: ScAddress = target.into();
    let admin_sc: ScAddress = admin_addr.into();
    let mut xdr_args = alloc::vec::Vec::new();
    for a in args.iter() {
        xdr_args.push(ScVal::try_from_val(env, &a).unwrap());
    }
    let root_invocation = SorobanAuthorizedInvocation {
        function: SorobanAuthorizedFunction::ContractFn(InvokeContractArgs {
            contract_address: contract_addr,
            function_name: ScSymbol::try_from(fn_name).unwrap(),
            args: VecM::try_from(xdr_args).unwrap(),
        }),
        sub_invocations: VecM::default(),
    };
    let expiration = env.ledger().sequence() + 1000;
    SorobanAuthorizationEntry {
        credentials: SorobanCredentials::Address(SorobanAddressCredentials {
            address: admin_sc,
            nonce,
            signature_expiration_ledger: expiration,
            signature: ScVal::U64(proposal_id),
        }),
        root_invocation,
    }
}

fn test_env() -> Env {
    let env = Env::new_with_config(EnvTestConfig {
        capture_snapshot_at_drop: false,
    });
    env.ledger().with_mut(|l| {
        l.timestamp = NOW;
        l.sequence_number = 500;
    });
    env
}

fn setup() -> (
    Env,
    PqSigner,
    Address,
    PaidmarkPqAdminClient<'static>,
    Address,
    EscrowClient<'static>,
    Address,
    FxGuardClient<'static>,
) {
    let env = test_env();
    let signer = PqSigner::from_seed([0x42u8; 32]);
    let admin_addr = env.register(PaidmarkPqAdmin, (signer.pk_hash(&env), MIN_TIMELOCK_SECS));
    let admin_client = PaidmarkPqAdminClient::new(&env, &admin_addr);

    let dummy_oracle = Address::generate(&env);
    let fx_cfg = FxConfig {
        admin: admin_addr.clone(),
        crypto_oracle: dummy_oracle.clone(),
        fiat_oracle: dummy_oracle.clone(),
        secondary_oracle: dummy_oracle.clone(),
        eur_secondary_oracle: dummy_oracle,
        max_staleness_secs: 900,
        fiat_max_staleness_secs: 3_600,
        secondary_max_staleness_secs: 43_200,
        eur_secondary_window_secs: 90_000,
        depeg_tolerance_bps: 200,
        max_deviation_bps: 200,
    };
    let fx_addr = env.register(FxGuard, (fx_cfg,));
    let fx_client = FxGuardClient::new(&env, &fx_addr);
    let arbiter = Address::generate(&env);
    let box_wasm = BytesN::from_array(&env, &[0x11u8; 32]);
    let escrow_addr = env.register(
        Escrow,
        (admin_addr.clone(), fx_addr.clone(), arbiter, box_wasm),
    );
    let escrow_client = EscrowClient::new(&env, &escrow_addr);
    (
        env,
        signer,
        admin_addr,
        admin_client,
        escrow_addr,
        escrow_client,
        fx_addr,
        fx_client,
    )
}

#[test]
#[should_panic(expected = "Error(Contract, #3)")]
fn constructor_rejects_timelock_under_48_hours() {
    let env = test_env();
    let signer = PqSigner::from_seed([0x01u8; 32]);
    let _ = env.register(
        PaidmarkPqAdmin,
        (signer.pk_hash(&env), MIN_TIMELOCK_SECS - 1),
    );
}

#[test]
fn propose_timelock_execute_and_replay_protection_on_escrow_set_arbiter() {
    let (env, signer, admin_addr, admin, escrow_addr, escrow, _fx_addr, _fx) = setup();
    let new_arbiter = Address::generate(&env);
    let fn_name = Symbol::new(&env, "set_arbiter");
    let args: Vec<Val> = vec![&env, new_arbiter.into_val(&env)];
    let args_hash = admin.hash_args(&args);
    let payload_hash = proposal_payload_hash(&env, &escrow_addr, &fn_name, &args_hash);
    let sig = signer.sign_action(&env, &admin_addr, b"propose", 0, &payload_hash);

    let proposal_id = admin.propose(&escrow_addr, &fn_name, &args_hash, &0, &sig);
    assert_eq!(proposal_id, 1);

    // 1. Before 48 hours: execution must fail with TimelockActive.
    env.ledger()
        .with_mut(|l| l.timestamp = NOW + MIN_TIMELOCK_SECS - 1);
    let auth_early = build_proposal_auth(
        &env,
        &admin_addr,
        &escrow_addr,
        "set_arbiter",
        args.clone(),
        proposal_id,
        101,
    );
    env.set_auths(&[auth_early]);
    assert!(escrow.try_set_arbiter(&new_arbiter).is_err());

    // 2. After 48 hours, tampering with argument (attacker address) must fail.
    env.ledger()
        .with_mut(|l| l.timestamp = NOW + MIN_TIMELOCK_SECS);
    let attacker = Address::generate(&env);
    let bad_args: Vec<Val> = vec![&env, attacker.into_val(&env)];
    let auth_tampered = build_proposal_auth(
        &env,
        &admin_addr,
        &escrow_addr,
        "set_arbiter",
        bad_args,
        proposal_id,
        102,
    );
    env.set_auths(&[auth_tampered]);
    assert!(escrow.try_set_arbiter(&attacker).is_err());

    // 3. Exact proposed call after 48 hours succeeds!
    let auth_ok = build_proposal_auth(
        &env,
        &admin_addr,
        &escrow_addr,
        "set_arbiter",
        args.clone(),
        proposal_id,
        103,
    );
    env.set_auths(&[auth_ok]);
    escrow.set_arbiter(&new_arbiter);
    assert_eq!(escrow.get_config().arbiter, new_arbiter);
    assert!(admin.get_proposal(&proposal_id).unwrap().executed);

    // 4. Replaying the executed proposal_id must fail.
    let auth_replay = build_proposal_auth(
        &env,
        &admin_addr,
        &escrow_addr,
        "set_arbiter",
        args,
        proposal_id,
        104,
    );
    env.set_auths(&[auth_replay]);
    assert!(escrow.try_set_arbiter(&new_arbiter).is_err());
}

#[test]
fn cancel_blocks_execution_even_after_timelock_expires() {
    let (env, signer, admin_addr, admin, escrow_addr, escrow, _fx_addr, _fx) = setup();
    let token_addr = Address::generate(&env);
    let sym = symbol_short!("USDC");
    let fn_name = Symbol::new(&env, "set_pay_token");
    let args: Vec<Val> = vec![&env, sym.into_val(&env), token_addr.into_val(&env)];
    let args_hash = admin.hash_args(&args);
    let payload_hash = proposal_payload_hash(&env, &escrow_addr, &fn_name, &args_hash);
    let sig0 = signer.sign_action(&env, &admin_addr, b"propose", 0, &payload_hash);

    let proposal_id = admin.propose(&escrow_addr, &fn_name, &args_hash, &0, &sig0);

    // Cancel during the 48-hour window.
    let cancel_hash: BytesN<32> = env
        .crypto()
        .sha256(&Bytes::from_array(&env, &proposal_id.to_be_bytes()))
        .into();
    let sig1 = signer.sign_action(&env, &admin_addr, b"cancel", 1, &cancel_hash);
    admin.cancel(&proposal_id, &1, &sig1);
    assert!(admin.get_proposal(&proposal_id).unwrap().cancelled);

    // Even after 48 hours, the cancelled proposal cannot authorize set_pay_token.
    env.ledger()
        .with_mut(|l| l.timestamp = NOW + MIN_TIMELOCK_SECS + 10);
    let auth = build_proposal_auth(
        &env,
        &admin_addr,
        &escrow_addr,
        "set_pay_token",
        args,
        proposal_id,
        201,
    );
    env.set_auths(&[auth]);
    assert!(escrow.try_set_pay_token(&sym, &token_addr).is_err());
    assert_eq!(escrow.get_pay_token(&sym), None);
}

#[test]
fn wrong_pq_key_or_replayed_nonce_is_rejected() {
    let (env, signer, admin_addr, admin, escrow_addr, _escrow, _fx_addr, _fx) = setup();
    let wrong_signer = PqSigner::from_seed([0x99u8; 32]);
    let fn_name = Symbol::new(&env, "set_arbiter");
    let new_arbiter = Address::generate(&env);
    let args: Vec<Val> = vec![&env, new_arbiter.into_val(&env)];
    let args_hash = admin.hash_args(&args);
    let payload_hash = proposal_payload_hash(&env, &escrow_addr, &fn_name, &args_hash);

    let wrong_sig = wrong_signer.sign_action(&env, &admin_addr, b"propose", 0, &payload_hash);
    assert_eq!(
        admin.try_propose(&escrow_addr, &fn_name, &args_hash, &0, &wrong_sig),
        Err(Ok(PqAdminError::KeyCommitmentMismatch))
    );

    // Valid proposal consumes nonce 0; reusing nonce 0 fails.
    let ok_sig = signer.sign_action(&env, &admin_addr, b"propose", 0, &payload_hash);
    admin.propose(&escrow_addr, &fn_name, &args_hash, &0, &ok_sig);
    assert_eq!(
        admin.try_propose(&escrow_addr, &fn_name, &args_hash, &0, &ok_sig),
        Err(Ok(PqAdminError::InvalidNonce))
    );
}

#[test]
fn key_rotation_waits_48_hours_and_switches_active_mldsa65_key() {
    let (env, signer, admin_addr, admin, escrow_addr, _escrow, _fx_addr, _fx) = setup();
    let next_signer = PqSigner::from_seed([0x77u8; 32]);
    let next_hash = next_signer.pk_hash(&env);
    let rot_payload: BytesN<32> = env
        .crypto()
        .sha256(&Bytes::from_array(&env, &next_hash.to_array()))
        .into();
    let sig0 = signer.sign_action(&env, &admin_addr, b"rotate_key", 0, &rot_payload);
    let ready_at = admin.propose_key_rotation(&next_hash, &0, &sig0);
    assert_eq!(ready_at, NOW + MIN_TIMELOCK_SECS);

    // Too early to finish rotation.
    assert_eq!(
        admin.try_finish_key_rotation(),
        Err(Ok(PqAdminError::TimelockActive))
    );

    // Advance 48 hours and finish rotation.
    env.ledger().with_mut(|l| l.timestamp = ready_at);
    admin.finish_key_rotation();
    assert_eq!(admin.get_state().pk_hash, next_hash);

    // Old key can no longer propose; new key can.
    let fn_name = Symbol::new(&env, "set_arbiter");
    let args: Vec<Val> = vec![&env, Address::generate(&env).into_val(&env)];
    let args_hash = admin.hash_args(&args);
    let payload_hash = proposal_payload_hash(&env, &escrow_addr, &fn_name, &args_hash);

    let old_sig = signer.sign_action(&env, &admin_addr, b"propose", 1, &payload_hash);
    assert_eq!(
        admin.try_propose(&escrow_addr, &fn_name, &args_hash, &1, &old_sig),
        Err(Ok(PqAdminError::KeyCommitmentMismatch))
    );

    let new_sig = next_signer.sign_action(&env, &admin_addr, b"propose", 1, &payload_hash);
    assert_eq!(
        admin.propose(&escrow_addr, &fn_name, &args_hash, &1, &new_sig),
        1
    );
}

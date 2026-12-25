//! A lost passkey comes back slowly, and its owner can stop it.

use super::*;
use soroban_sdk::testutils::{Address as _, Events as _, Ledger as _};

/// An account with a guardian contract, its owner's key and a new one.
fn setup(
    env: &Env,
) -> (
    PasskeyAccountClient<'static>,
    Address,
    SoftPasskey,
    SoftPasskey,
) {
    let guardian = env.register(ApprovingGuardian, ());
    let old = SoftPasskey::from_seed(10);
    let acct = deploy(env, &old, Some(guardian.clone()));
    (acct, guardian, old, SoftPasskey::from_seed(11))
}

/// Lets `delegate` sign for the account's own function `name`.
fn delegate_signs(env: &Env, acct: &Address, delegate: &Address, name: &str, new: &SoftPasskey) {
    let args = [
        new.credential_id(env).into_val(env),
        new.public_key(env).into_val(env),
    ];
    let args = args.map(|v: Val| ScVal::try_from_val(env, &v).unwrap());
    let inv = invocation(acct, name, args.to_vec());
    env.set_auths(&[delegated_entry(acct, delegate, inv)]);
}

#[test]
fn a_proposed_passkey_takes_over_only_after_the_wait() {
    let env = Env::default();
    let (acct, guardian, old, new) = setup(&env);
    let start = env.ledger().timestamp();
    delegate_signs(&env, &acct.address, &guardian, "propose_recovery", &new);
    let ready_at = acct.propose_recovery(&new.credential_id(&env), &new.public_key(&env));
    assert_eq!(ready_at, start + DELAY);
    assert_eq!(acct.get_signer().public_key, old.public_key(&env));
    assert_eq!(acct.get_recovery().unwrap().ready_at, ready_at);

    env.set_auths(&[]);
    env.ledger().set_timestamp(ready_at - 1);
    assert_eq!(
        acct.try_finish_recovery(),
        Err(Ok(PaidmarkError::RecoveryNotReady))
    );
    env.ledger().set_timestamp(ready_at);
    let info = acct.finish_recovery();
    assert_eq!(info.public_key, new.public_key(&env));
    assert_eq!(info.rotation_count, 1);
    assert_eq!(info.guardian, Some(guardian));
    assert_eq!(acct.get_recovery(), None);
    assert_eq!(
        acct.try_finish_recovery(),
        Err(Ok(PaidmarkError::RecoveryNotReady))
    );
}

#[test]
fn a_guardian_can_do_nothing_but_propose() {
    let env = Env::default();
    let (acct, guardian, old, new) = setup(&env);
    delegate_signs(&env, &acct.address, &guardian, "rotate_passkey", &new);
    assert!(acct
        .try_rotate_passkey(&new.credential_id(&env), &new.public_key(&env))
        .is_err());
    for name in ["cancel_recovery", "set_guardian"] {
        let args = if name == "set_guardian" {
            std::vec![ScVal::Void]
        } else {
            std::vec![]
        };
        let inv = invocation(&acct.address, name, args);
        env.set_auths(&[delegated_entry(&acct.address, &guardian, inv)]);
        assert!(acct.try_cancel_recovery().is_err());
        assert!(acct.try_set_guardian(&None).is_err());
    }
    let intruder = env.register(ApprovingGuardian, ());
    delegate_signs(&env, &acct.address, &intruder, "propose_recovery", &new);
    assert!(acct
        .try_propose_recovery(&new.credential_id(&env), &new.public_key(&env))
        .is_err());
    assert_eq!(acct.get_signer().public_key, old.public_key(&env));
}

#[test]
fn the_owner_stops_a_recovery_and_changes_the_guardian() {
    let env = Env::default();
    let (acct, guardian, old, new) = setup(&env);
    env.mock_all_auths();
    let propose = || acct.propose_recovery(&new.credential_id(&env), &new.public_key(&env));
    propose();
    acct.cancel_recovery();
    env.ledger().set_timestamp(10 * DELAY);
    assert!(acct.try_finish_recovery().is_err());

    propose();
    let other = Address::generate(&env);
    acct.set_guardian(&Some(other.clone()));
    assert_eq!(acct.get_recovery(), None);
    assert_eq!(acct.get_signer().guardian, Some(other));
    delegate_signs(&env, &acct.address, &guardian, "propose_recovery", &new);
    assert!(acct
        .try_propose_recovery(&new.credential_id(&env), &new.public_key(&env))
        .is_err());
    assert_eq!(acct.get_signer().public_key, old.public_key(&env));
}

#[test]
fn an_owner_who_changes_the_passkey_ends_a_recovery() {
    let env = Env::default();
    let (acct, _, _, new) = setup(&env);
    env.mock_all_auths();
    acct.propose_recovery(&new.credential_id(&env), &new.public_key(&env));
    let third = SoftPasskey::from_seed(12);
    acct.rotate_passkey(&third.credential_id(&env), &third.public_key(&env));
    env.ledger().set_timestamp(10 * DELAY);
    assert!(acct.try_finish_recovery().is_err());
    assert_eq!(acct.get_signer().public_key, third.public_key(&env));
}

#[test]
fn a_key_beside_the_curve_is_refused_everywhere() {
    let env = Env::default();
    let (acct, _, _, new) = setup(&env);
    env.mock_all_auths();
    let mut raw = new.public_key_bytes();
    raw[64] ^= 1;
    let bent = BytesN::from_array(&env, &raw);
    let id = new.credential_id(&env);
    assert_eq!(
        acct.try_rotate_passkey(&id, &bent).err(),
        Some(Ok(PaidmarkError::InvalidPublicKey))
    );
    assert_eq!(
        acct.try_propose_recovery(&id, &bent).err(),
        Some(Ok(PaidmarkError::InvalidPublicKey))
    );
}

#[test]
fn an_account_can_ask_for_a_fingerprint_every_time() {
    let env = Env::default();
    let pk = SoftPasskey::from_seed(14);
    let id = env.register(
        PasskeyAccount,
        (
            pk.credential_id(&env),
            pk.public_key(&env),
            AccountRules {
                require_verification: true,
                ..rules(None, None)
            },
        ),
    );
    let acct = PasskeyAccountClient::new(&env, &id);
    let challenge = [9; 32];
    let touch_only = AssertionOptions {
        flags: 0x01,
        ..Default::default()
    };
    let preview = |sig: &WebAuthnSigData| {
        acct.try_verify_assertion_preview(&BytesN::from_array(&env, &challenge), sig)
    };
    assert_eq!(
        preview(&pk.sign_with(&env, &challenge, &touch_only)),
        Err(Ok(PaidmarkError::UserVerificationMissing))
    );
    assert_eq!(preview(&pk.sign(&env, &challenge)), Ok(Ok(true)));
}

#[test]
fn a_signature_counter_that_goes_back_is_reported_and_stops_nothing() {
    let env = Env::default();
    let pk = SoftPasskey::from_seed(15);
    let acct = deploy(&env, &pk, None);
    let mut events = std::vec![];
    for (n, count) in [(1u8, 5u32), (2, 9), (3, 9), (4, 0)] {
        let payload = [n; 32];
        let options = AssertionOptions {
            sign_count: count,
            ..Default::default()
        };
        let sig = Some(pk.sign_with(&env, &payload, &options));
        env.try_invoke_contract_check_auth::<PaidmarkError>(
            &acct.address,
            &BytesN::from_array(&env, &payload),
            sig.into_val(&env),
            &Vec::new(&env),
        )
        .unwrap();
        events.push(env.events().all().events().len());
    }
    assert_eq!(events, [0, 0, 1, 0]);
    assert_eq!(acct.get_signer().sign_count, 9);
    assert_eq!(acct.get_signer().auth_count, 4);
}

extern crate std;

use soroban_sdk::{testutils::Address as _, Address, Bytes, BytesN, Env};
use waybill_passkey_account::{PasskeyAccount, PasskeyAccountClient};
use waybill_types::test_support::{rp_id_hash, AssertionOptions, SoftPasskey, TEST_RP_ID};
use waybill_types::WaybillError;

use crate::{account_salt, AccountFactory, AccountFactoryClient};

fn setup() -> (Env, AccountFactoryClient<'static>, Address) {
    let env = Env::default();
    let wasm_hash = env.upload(PasskeyAccount);
    let admin = Address::generate(&env);
    let id = env.register(AccountFactory, (admin.clone(), wasm_hash));
    (env.clone(), AccountFactoryClient::new(&env, &id), admin)
}

fn evil_origin() -> AssertionOptions {
    AssertionOptions {
        rp_id: "waybill-login.evil",
        origin: "https://waybill-login.evil",
        ..Default::default()
    }
}

#[test]
fn deploys_account_at_predicted_address() {
    let (env, factory, _) = setup();
    let pk = SoftPasskey::from_seed(1);
    let predicted = factory.predict_address(&pk.credential_id(&env), &pk.public_key(&env));
    let account =
        factory.deploy_passkey_account(&pk.credential_id(&env), &pk.public_key(&env), &None, &None);
    assert_eq!(account, predicted);
    assert_eq!(
        factory.get_account(&pk.credential_id(&env), &pk.public_key(&env)),
        Some(account.clone())
    );
    assert_eq!(factory.total_accounts(), 1);
    let info = PasskeyAccountClient::new(&env, &account).get_signer();
    assert_eq!(info.public_key, pk.public_key(&env));
    assert_eq!(info.rp_id_hash, None);
}

#[test]
fn deployed_account_verifies_its_passkey() {
    let (env, factory, _) = setup();
    let pk = SoftPasskey::from_seed(2);
    let account =
        factory.deploy_passkey_account(&pk.credential_id(&env), &pk.public_key(&env), &None, &None);
    let challenge = [5u8; 32];
    let sig = pk.sign(&env, &challenge);
    assert!(PasskeyAccountClient::new(&env, &account)
        .verify_assertion_preview(&BytesN::from_array(&env, &challenge), &sig));
}

#[test]
fn duplicate_credential_is_rejected() {
    let (env, factory, _) = setup();
    let pk = SoftPasskey::from_seed(3);
    factory.deploy_passkey_account(&pk.credential_id(&env), &pk.public_key(&env), &None, &None);
    assert_eq!(
        factory.try_deploy_passkey_account(
            &pk.credential_id(&env),
            &pk.public_key(&env),
            &None,
            &None
        ),
        Err(Ok(WaybillError::AccountAlreadyExists))
    );
}

#[test]
fn invalid_key_and_empty_credential_are_rejected() {
    let (env, factory, _) = setup();
    let pk = SoftPasskey::from_seed(4);
    let mut raw = pk.public_key_bytes();
    raw[0] = 0x02;
    assert_eq!(
        factory.try_deploy_passkey_account(
            &pk.credential_id(&env),
            &BytesN::from_array(&env, &raw),
            &None,
            &None
        ),
        Err(Ok(WaybillError::InvalidPublicKey))
    );
    assert_eq!(
        factory.try_deploy_passkey_account(&Bytes::new(&env), &pk.public_key(&env), &None, &None),
        Err(Ok(WaybillError::InvalidPublicKey))
    );
}

#[test]
fn multiple_accounts_get_distinct_addresses() {
    let (env, factory, _) = setup();
    let a = SoftPasskey::from_seed(5);
    let b = SoftPasskey::from_seed(6);
    let guardian = Address::generate(&env);
    let addr_a =
        factory.deploy_passkey_account(&a.credential_id(&env), &a.public_key(&env), &None, &None);
    let addr_b = factory.deploy_passkey_account(
        &b.credential_id(&env),
        &b.public_key(&env),
        &Some(guardian.clone()),
        &None,
    );
    assert_ne!(addr_a, addr_b);
    assert_eq!(factory.total_accounts(), 2);
    assert_eq!(
        PasskeyAccountClient::new(&env, &addr_b)
            .get_signer()
            .guardian,
        Some(guardian)
    );
    assert_eq!(
        factory.get_account(&Bytes::from_array(&env, &[1, 2, 3]), &a.public_key(&env)),
        None
    );
}

#[test]
fn salt_binds_credential_id_and_public_key() {
    let env = Env::default();
    let victim = SoftPasskey::from_seed(40);
    let attacker = SoftPasskey::from_seed(41);
    let cid = victim.credential_id(&env);
    let mut preimage = std::vec::Vec::from(victim.credential_id);
    preimage.extend_from_slice(&victim.public_key_bytes());
    let expected = env.crypto().sha256(&Bytes::from_slice(&env, &preimage));
    assert_eq!(
        account_salt(&env, &cid, &victim.public_key(&env)),
        expected.to_bytes()
    );
    assert_ne!(
        account_salt(&env, &cid, &victim.public_key(&env)),
        account_salt(&env, &cid, &attacker.public_key(&env))
    );
}

#[test]
fn same_credential_with_different_key_cannot_squat_victim_address() {
    let (env, factory, _) = setup();
    let victim = SoftPasskey::from_seed(42);
    let attacker = SoftPasskey::from_seed(43);
    // The attacker learned the victim's (still unused) credential id.
    let cid = victim.credential_id(&env);
    let victim_predicted = factory.predict_address(&cid, &victim.public_key(&env));
    let attacker_predicted = factory.predict_address(&cid, &attacker.public_key(&env));
    assert_ne!(victim_predicted, attacker_predicted);

    // Front-run: the attacker deploys first with the victim's credential id.
    let squat = factory.deploy_passkey_account(&cid, &attacker.public_key(&env), &None, &None);
    assert_eq!(squat, attacker_predicted);
    assert_ne!(squat, victim_predicted);

    // The victim still gets the address bound to their own key.
    let account = factory.deploy_passkey_account(&cid, &victim.public_key(&env), &None, &None);
    assert_eq!(account, victim_predicted);
    assert_eq!(
        PasskeyAccountClient::new(&env, &account)
            .get_signer()
            .public_key,
        victim.public_key(&env)
    );
    assert_eq!(
        factory.get_account(&cid, &victim.public_key(&env)),
        Some(account)
    );
    assert_eq!(
        factory.get_account(&cid, &attacker.public_key(&env)),
        Some(squat)
    );
    assert_eq!(factory.total_accounts(), 2);
}

#[test]
fn factory_passes_rp_id_hash_to_account_and_it_is_enforced() {
    let (env, factory, _) = setup();
    let pk = SoftPasskey::from_seed(44);
    let pinned = rp_id_hash(&env, TEST_RP_ID);
    let account = factory.deploy_passkey_account(
        &pk.credential_id(&env),
        &pk.public_key(&env),
        &None,
        &Some(pinned.clone()),
    );
    let client = PasskeyAccountClient::new(&env, &account);
    assert_eq!(client.get_signer().rp_id_hash, Some(pinned));
    let challenge = [7u8; 32];
    assert!(client.verify_assertion_preview(
        &BytesN::from_array(&env, &challenge),
        &pk.sign(&env, &challenge)
    ));
    assert_eq!(
        client.try_verify_assertion_preview(
            &BytesN::from_array(&env, &challenge),
            &pk.sign_with(&env, &challenge, &evil_origin())
        ),
        Err(Ok(WaybillError::RpIdMismatch))
    );
}

#[test]
fn set_account_wasm_requires_admin() {
    let (env, factory, admin) = setup();
    env.mock_all_auths();
    let new_hash = env.upload(PasskeyAccount);
    factory.set_account_wasm(&new_hash);
    let auths = env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, admin);
    assert_eq!(factory.account_wasm_hash(), new_hash);
}

#[test]
#[should_panic]
fn set_account_wasm_without_auth_fails() {
    let (env, factory, _) = setup();
    factory.set_account_wasm(&BytesN::from_array(&env, &[0u8; 32]));
}

#[test]
fn stateless_verify_accepts_fresh_key_and_rejects_bad_challenge() {
    let (env, factory, _) = setup();
    let pk = SoftPasskey::from_seed(9);
    let challenge = [6u8; 32];
    let sig = pk.sign(&env, &challenge);
    assert!(factory.verify_assertion(
        &pk.public_key(&env),
        &BytesN::from_array(&env, &challenge),
        &sig,
        &None
    ));
    assert_eq!(
        factory.try_verify_assertion(
            &pk.public_key(&env),
            &BytesN::from_array(&env, &[1u8; 32]),
            &sig,
            &None
        ),
        Err(Ok(WaybillError::ChallengeMismatch))
    );
    let other = SoftPasskey::from_seed(10);
    assert!(factory
        .try_verify_assertion(
            &other.public_key(&env),
            &BytesN::from_array(&env, &challenge),
            &sig,
            &None
        )
        .is_err());
}

#[test]
fn stateless_verify_enforces_pinned_rp_id_hash() {
    let (env, factory, _) = setup();
    let pk = SoftPasskey::from_seed(11);
    let challenge = [6u8; 32];
    let pinned = Some(rp_id_hash(&env, TEST_RP_ID));
    assert!(factory.verify_assertion(
        &pk.public_key(&env),
        &BytesN::from_array(&env, &challenge),
        &pk.sign(&env, &challenge),
        &pinned
    ));
    assert_eq!(
        factory.try_verify_assertion(
            &pk.public_key(&env),
            &BytesN::from_array(&env, &challenge),
            &pk.sign_with(&env, &challenge, &evil_origin()),
            &pinned
        ),
        Err(Ok(WaybillError::RpIdMismatch))
    );
}

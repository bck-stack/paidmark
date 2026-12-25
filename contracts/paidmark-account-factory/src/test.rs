extern crate std;

use paidmark_passkey_account::{PasskeyAccount, PasskeyAccountClient};
use paidmark_types::test_support::{rp_id_hash, AssertionOptions, SoftPasskey, TEST_RP_ID};
use paidmark_types::{AccountRules, PaidmarkError};
use soroban_sdk::{testutils::Address as _, Address, Bytes, BytesN, Env};

use crate::{account_salt, AccountFactory, AccountFactoryClient};

fn setup() -> (Env, AccountFactoryClient<'static>, Address) {
    let env = Env::default();
    let wasm_hash = env.upload(PasskeyAccount);
    let admin = Address::generate(&env);
    let id = env.register(AccountFactory, (admin.clone(), wasm_hash));
    (env.clone(), AccountFactoryClient::new(&env, &id), admin)
}

fn rules(guardian: Option<Address>, rp_id_hash: Option<BytesN<32>>) -> AccountRules {
    AccountRules {
        guardian,
        recovery_delay_secs: 86_400,
        rp_id_hash,
        require_verification: true,
    }
}

fn evil_origin() -> AssertionOptions {
    AssertionOptions {
        rp_id: "paidmark-login.evil",
        origin: "https://paidmark-login.evil",
        ..Default::default()
    }
}

#[test]
fn deploys_account_at_predicted_address() {
    let (env, factory, _) = setup();
    let pk = SoftPasskey::from_seed(1);
    let predicted = factory.predict_address(
        &pk.credential_id(&env),
        &pk.public_key(&env),
        &rules(None, None),
    );
    let account = factory.deploy_passkey_account(
        &pk.credential_id(&env),
        &pk.public_key(&env),
        &rules(None, None),
    );
    assert_eq!(account, predicted);
    assert_eq!(
        factory.get_account(
            &pk.credential_id(&env),
            &pk.public_key(&env),
            &rules(None, None)
        ),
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
    let account = factory.deploy_passkey_account(
        &pk.credential_id(&env),
        &pk.public_key(&env),
        &rules(None, None),
    );
    let challenge = [5u8; 32];
    let sig = pk.sign(&env, &challenge);
    assert!(PasskeyAccountClient::new(&env, &account)
        .verify_assertion_preview(&BytesN::from_array(&env, &challenge), &sig));
}

#[test]
fn duplicate_credential_is_rejected() {
    let (env, factory, _) = setup();
    let pk = SoftPasskey::from_seed(3);
    factory.deploy_passkey_account(
        &pk.credential_id(&env),
        &pk.public_key(&env),
        &rules(None, None),
    );
    assert_eq!(
        factory.try_deploy_passkey_account(
            &pk.credential_id(&env),
            &pk.public_key(&env),
            &rules(None, None)
        ),
        Err(Ok(PaidmarkError::AccountAlreadyExists))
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
            &rules(None, None)
        ),
        Err(Ok(PaidmarkError::InvalidPublicKey))
    );
    assert_eq!(
        factory.try_deploy_passkey_account(
            &Bytes::new(&env),
            &pk.public_key(&env),
            &rules(None, None)
        ),
        Err(Ok(PaidmarkError::InvalidPublicKey))
    );
}

#[test]
fn multiple_accounts_get_distinct_addresses() {
    let (env, factory, _) = setup();
    let a = SoftPasskey::from_seed(5);
    let b = SoftPasskey::from_seed(6);
    let guardian = Address::generate(&env);
    let addr_a = factory.deploy_passkey_account(
        &a.credential_id(&env),
        &a.public_key(&env),
        &rules(None, None),
    );
    let addr_b = factory.deploy_passkey_account(
        &b.credential_id(&env),
        &b.public_key(&env),
        &rules(Some(guardian.clone()), None),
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
        factory.get_account(
            &Bytes::from_array(&env, &[1, 2, 3]),
            &a.public_key(&env),
            &rules(None, None)
        ),
        None
    );
}

#[test]
fn salt_binds_credential_id_and_public_key() {
    let env = Env::default();
    let victim = SoftPasskey::from_seed(40);
    let attacker = SoftPasskey::from_seed(41);
    let cid = victim.credential_id(&env);
    // u32_be(len) || credential_id || public_key || 0x00 (no RP ID) || 0x00 (no guardian)
    // || u32_be(86,400 seconds) || 0x01 (every signature needs verification)
    let mut preimage = std::vec::Vec::from((victim.credential_id.len() as u32).to_be_bytes());
    preimage.extend_from_slice(&victim.credential_id);
    preimage.extend_from_slice(&victim.public_key_bytes());
    preimage.extend_from_slice(&[0, 0, 0, 1, 0x51, 0x80, 1]);
    let expected = env.crypto().sha256(&Bytes::from_slice(&env, &preimage));
    assert_eq!(
        account_salt(&env, &cid, &victim.public_key(&env), &rules(None, None)),
        expected.to_bytes()
    );
    assert_ne!(
        account_salt(&env, &cid, &victim.public_key(&env), &rules(None, None)),
        account_salt(&env, &cid, &attacker.public_key(&env), &rules(None, None))
    );

    // With an RP ID pin: 0x01 || rp_id_hash replaces the first 0x00.
    let pinned = rp_id_hash(&env, TEST_RP_ID);
    let mut pinned_pre = std::vec::Vec::from((victim.credential_id.len() as u32).to_be_bytes());
    pinned_pre.extend_from_slice(&victim.credential_id);
    pinned_pre.extend_from_slice(&victim.public_key_bytes());
    pinned_pre.push(1);
    pinned_pre.extend_from_slice(&pinned.to_array());
    pinned_pre.push(0);
    pinned_pre.extend_from_slice(&[0, 1, 0x51, 0x80, 1]);
    assert_eq!(
        account_salt(
            &env,
            &cid,
            &victim.public_key(&env),
            &rules(None, Some(pinned.clone()))
        ),
        env.crypto()
            .sha256(&Bytes::from_slice(&env, &pinned_pre))
            .to_bytes()
    );
    // A zero RP ID hash is still distinct from no pin at all.
    assert_ne!(
        account_salt(
            &env,
            &cid,
            &victim.public_key(&env),
            &rules(None, Some(BytesN::from_array(&env, &[0u8; 32])))
        ),
        account_salt(&env, &cid, &victim.public_key(&env), &rules(None, None))
    );
}

#[test]
fn different_guardian_or_rp_id_derives_different_address() {
    let (env, factory, _) = setup();
    let victim = SoftPasskey::from_seed(45);
    let cid = victim.credential_id(&env);
    let pk = victim.public_key(&env);
    let pinned = Some(rp_id_hash(&env, TEST_RP_ID));
    let evil_rp = Some(rp_id_hash(&env, "paidmark-login.evil"));
    let victim_guardian = Some(Address::generate(&env));
    let attacker_guardian = Some(Address::generate(&env));

    let wanted =
        factory.predict_address(&cid, &pk, &rules(victim_guardian.clone(), pinned.clone()));
    let variants = [
        factory.predict_address(&cid, &pk, &rules(attacker_guardian.clone(), pinned.clone())),
        factory.predict_address(&cid, &pk, &rules(None, pinned.clone())),
        factory.predict_address(&cid, &pk, &rules(victim_guardian.clone(), evil_rp.clone())),
        factory.predict_address(&cid, &pk, &rules(victim_guardian.clone(), None)),
        factory.predict_address(&cid, &pk, &rules(None, None)),
    ];
    for (i, v) in variants.iter().enumerate() {
        assert_ne!(*v, wanted, "variant {i} collides with the victim address");
        for w in variants.iter().skip(i + 1) {
            assert_ne!(v, w);
        }
    }

    // The attacker front-runs with the victim's public (credential_id,
    // public_key), their own guardian and a phishing RP ID.
    let squat = factory.deploy_passkey_account(
        &cid,
        &pk,
        &rules(attacker_guardian.clone(), evil_rp.clone()),
    );
    assert_ne!(squat, wanted);
    assert_eq!(
        PasskeyAccountClient::new(&env, &squat)
            .get_signer()
            .guardian,
        attacker_guardian
    );
    let squat2 = factory.deploy_passkey_account(
        &cid,
        &pk,
        &rules(attacker_guardian.clone(), pinned.clone()),
    );
    assert_ne!(squat2, wanted);
    // The victim's address is still free and is not reported as existing.
    assert_eq!(
        factory.get_account(&cid, &pk, &rules(victim_guardian.clone(), pinned.clone())),
        None
    );

    // The victim deploys at exactly the predicted address with their own
    // guardian and RP ID pin.
    let account =
        factory.deploy_passkey_account(&cid, &pk, &rules(victim_guardian.clone(), pinned.clone()));
    assert_eq!(account, wanted);
    let signer = PasskeyAccountClient::new(&env, &account).get_signer();
    assert_eq!(signer.guardian, victim_guardian);
    assert_eq!(signer.rp_id_hash, pinned);
    assert_eq!(
        factory.get_account(&cid, &pk, &rules(victim_guardian.clone(), pinned.clone())),
        Some(account)
    );
    assert_eq!(
        factory.get_account(&cid, &pk, &rules(attacker_guardian.clone(), pinned.clone())),
        Some(squat2)
    );
    assert_eq!(factory.total_accounts(), 3);
}
#[test]
fn same_credential_with_different_key_cannot_squat_victim_address() {
    let (env, factory, _) = setup();
    let victim = SoftPasskey::from_seed(42);
    let attacker = SoftPasskey::from_seed(43);
    // The attacker learned the victim's (still unused) credential id.
    let cid = victim.credential_id(&env);
    let victim_predicted =
        factory.predict_address(&cid, &victim.public_key(&env), &rules(None, None));
    let attacker_predicted =
        factory.predict_address(&cid, &attacker.public_key(&env), &rules(None, None));
    assert_ne!(victim_predicted, attacker_predicted);

    // Front-run: the attacker deploys first with the victim's credential id.
    let squat =
        factory.deploy_passkey_account(&cid, &attacker.public_key(&env), &rules(None, None));
    assert_eq!(squat, attacker_predicted);
    assert_ne!(squat, victim_predicted);

    // The victim still gets the address bound to their own key.
    let account =
        factory.deploy_passkey_account(&cid, &victim.public_key(&env), &rules(None, None));
    assert_eq!(account, victim_predicted);
    assert_eq!(
        PasskeyAccountClient::new(&env, &account)
            .get_signer()
            .public_key,
        victim.public_key(&env)
    );
    assert_eq!(
        factory.get_account(&cid, &victim.public_key(&env), &rules(None, None)),
        Some(account)
    );
    assert_eq!(
        factory.get_account(&cid, &attacker.public_key(&env), &rules(None, None)),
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
        &rules(None, Some(pinned.clone())),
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
        Err(Ok(PaidmarkError::RpIdMismatch))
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
        Err(Ok(PaidmarkError::ChallengeMismatch))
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
        Err(Ok(PaidmarkError::RpIdMismatch))
    );
}

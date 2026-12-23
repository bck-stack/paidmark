extern crate std;

use paidmark_types::test_support::{rp_id_hash, AssertionOptions, SoftPasskey, TEST_RP_ID};
use paidmark_types::{PaidmarkError, WebAuthnSigData};
use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contracterror, contractimpl,
    crypto::Hash,
    xdr::{
        HashIdPreimage, HashIdPreimageSorobanAuthorization, InvokeContractArgs, Limits, ScAddress,
        ScVal, SorobanAddressCredentials, SorobanAddressCredentialsWithDelegates,
        SorobanAuthorizationEntry, SorobanAuthorizedFunction, SorobanAuthorizedInvocation,
        SorobanCredentials, SorobanDelegateSignature, StringM, VecM, WriteXdr,
    },
    Address, Bytes, BytesN, Env, IntoVal, TryFromVal, Val, Vec,
};

use crate::{PasskeyAccount, PasskeyAccountClient};

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum GuardianError {
    Never = 1,
}

/// A guardian contract that approves any request delegated to it.
#[contract]
pub struct ApprovingGuardian;

#[contractimpl]
impl CustomAccountInterface for ApprovingGuardian {
    type Signature = ();
    type Error = GuardianError;
    fn __check_auth(
        _env: Env,
        _signature_payload: Hash<32>,
        _signatures: (),
        _auth_contexts: Vec<Context>,
    ) -> Result<(), GuardianError> {
        Ok(())
    }
}

/// A contract with a function that requires the account's authorization.
#[contract]
pub struct Protected;

#[contractimpl]
impl Protected {
    pub fn protected(account: Address) {
        account.require_auth();
    }
}

fn deploy(env: &Env, pk: &SoftPasskey, guardian: Option<Address>) -> PasskeyAccountClient<'static> {
    deploy_with_rp(env, pk, guardian, None)
}

fn deploy_with_rp(
    env: &Env,
    pk: &SoftPasskey,
    guardian: Option<Address>,
    rp_id_hash: Option<BytesN<32>>,
) -> PasskeyAccountClient<'static> {
    let id = env.register(
        PasskeyAccount,
        (
            pk.credential_id(env),
            pk.public_key(env),
            guardian,
            rp_id_hash,
        ),
    );
    PasskeyAccountClient::new(env, &id)
}

#[test]
fn constructor_stores_signer() {
    let env = Env::default();
    let pk = SoftPasskey::from_seed(1);
    let acct = deploy(&env, &pk, None);
    let info = acct.get_signer();
    assert_eq!(info.public_key, pk.public_key(&env));
    assert_eq!(info.credential_id, pk.credential_id(&env));
    assert_eq!(info.auth_count, 0);
    assert_eq!(info.guardian, None);
}

#[test]
fn constructor_rejects_compressed_key() {
    let env = Env::default();
    let pk = SoftPasskey::from_seed(1);
    let mut raw = pk.public_key_bytes();
    raw[0] = 0x03;
    let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        env.register(
            PasskeyAccount,
            (
                pk.credential_id(&env),
                BytesN::from_array(&env, &raw),
                None::<Address>,
                None::<BytesN<32>>,
            ),
        );
    }));
    assert!(res.is_err());
}

#[test]
fn constructor_rejects_empty_credential_id() {
    let env = Env::default();
    let pk = SoftPasskey::from_seed(1);
    let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        env.register(
            PasskeyAccount,
            (
                Bytes::new(&env),
                pk.public_key(&env),
                None::<Address>,
                None::<BytesN<32>>,
            ),
        );
    }));
    assert!(res.is_err());
}

#[test]
fn preview_verifies_real_assertion() {
    let env = Env::default();
    let pk = SoftPasskey::from_seed(3);
    let acct = deploy(&env, &pk, None);
    let challenge = [42u8; 32];
    let sig = pk.sign(&env, &challenge);
    assert!(acct.verify_assertion_preview(&BytesN::from_array(&env, &challenge), &sig));
}

#[test]
fn preview_rejects_wrong_challenge() {
    let env = Env::default();
    let pk = SoftPasskey::from_seed(3);
    let acct = deploy(&env, &pk, None);
    let sig = pk.sign(&env, &[1u8; 32]);
    assert_eq!(
        acct.try_verify_assertion_preview(&BytesN::from_array(&env, &[2u8; 32]), &sig),
        Err(Ok(PaidmarkError::ChallengeMismatch))
    );
}

/// Calls `Protected.protected(account)` with a real signed auth entry. The
/// passkey signs `signed_for`, which is the true payload unless overridden.
fn call_with_assertion(
    env: &Env,
    acct: &PasskeyAccountClient,
    signer: &SoftPasskey,
    opts: &AssertionOptions,
    wrong_payload: bool,
    omit_signature: bool,
) -> bool {
    let protected = env.register(Protected, ());
    let account_sc: ScAddress = acct.address.clone().into();
    let inv = invocation(
        &protected,
        "protected",
        std::vec![ScVal::Address(account_sc.clone())],
    );
    let mut payload = auth_payload(env, 31, 1_000, &inv);
    if wrong_payload {
        payload[0] ^= 0xff;
    }
    let sig: Option<WebAuthnSigData> = if omit_signature {
        None
    } else {
        Some(signer.sign_with(env, &payload, opts))
    };
    let sig_val: Val = sig.into_val(env);
    env.set_auths(&[SorobanAuthorizationEntry {
        credentials: SorobanCredentials::Address(SorobanAddressCredentials {
            address: account_sc,
            nonce: 31,
            signature_expiration_ledger: 1_000,
            signature: ScVal::try_from_val(env, &sig_val).unwrap(),
        }),
        root_invocation: inv,
    }]);
    ProtectedClient::new(env, &protected)
        .try_protected(&acct.address)
        .is_ok()
}

#[test]
fn check_auth_accepts_valid_passkey_and_counts() {
    let env = Env::default();
    let pk = SoftPasskey::from_seed(4);
    let acct = deploy(&env, &pk, None);
    assert!(call_with_assertion(
        &env,
        &acct,
        &pk,
        &AssertionOptions::default(),
        false,
        false
    ));
    assert_eq!(acct.get_signer().auth_count, 1);
}

#[test]
fn check_auth_rejects_missing_signature() {
    let env = Env::default();
    let pk = SoftPasskey::from_seed(4);
    let acct = deploy(&env, &pk, None);
    assert!(!call_with_assertion(
        &env,
        &acct,
        &pk,
        &AssertionOptions::default(),
        false,
        true
    ));
    assert_eq!(acct.get_signer().auth_count, 0);
}

#[test]
fn check_auth_rejects_assertion_for_other_payload() {
    let env = Env::default();
    let pk = SoftPasskey::from_seed(4);
    let acct = deploy(&env, &pk, None);
    assert!(!call_with_assertion(
        &env,
        &acct,
        &pk,
        &AssertionOptions::default(),
        true,
        false
    ));
    assert_eq!(acct.get_signer().auth_count, 0);
}

#[test]
fn check_auth_rejects_missing_user_presence() {
    let env = Env::default();
    let pk = SoftPasskey::from_seed(4);
    let acct = deploy(&env, &pk, None);
    let opts = AssertionOptions {
        flags: 0x04,
        ..Default::default()
    };
    assert!(!call_with_assertion(&env, &acct, &pk, &opts, false, false));
}

#[test]
fn check_auth_rejects_create_assertion_type() {
    let env = Env::default();
    let pk = SoftPasskey::from_seed(4);
    let acct = deploy(&env, &pk, None);
    let opts = AssertionOptions {
        assertion_type: "webauthn.create",
        ..Default::default()
    };
    assert!(!call_with_assertion(&env, &acct, &pk, &opts, false, false));
}

#[test]
fn check_auth_rejects_other_passkey() {
    let env = Env::default();
    let owner = SoftPasskey::from_seed(4);
    let attacker = SoftPasskey::from_seed(5);
    let acct = deploy(&env, &owner, None);
    assert!(!call_with_assertion(
        &env,
        &acct,
        &attacker,
        &AssertionOptions::default(),
        false,
        false
    ));
    assert_eq!(acct.get_signer().auth_count, 0);
}

#[test]
fn check_auth_rejects_high_s() {
    let env = Env::default();
    let pk = SoftPasskey::from_seed(4);
    let acct = deploy(&env, &pk, None);
    let opts = AssertionOptions {
        high_s: true,
        ..Default::default()
    };
    assert!(!call_with_assertion(&env, &acct, &pk, &opts, false, false));
}

#[test]
fn preview_high_s_traps() {
    let env = Env::default();
    let pk = SoftPasskey::from_seed(4);
    let acct = deploy(&env, &pk, None);
    let opts = AssertionOptions {
        high_s: true,
        ..Default::default()
    };
    let challenge = [3u8; 32];
    let sig = pk.sign_with(&env, &challenge, &opts);
    assert!(acct
        .try_verify_assertion_preview(&BytesN::from_array(&env, &challenge), &sig)
        .is_err());
}
#[test]
fn rotate_passkey_with_mocked_self_auth() {
    let env = Env::default();
    env.mock_all_auths();
    let old = SoftPasskey::from_seed(6);
    let new = SoftPasskey::from_seed(7);
    let acct = deploy(&env, &old, None);
    let info = acct.rotate_passkey(&new.credential_id(&env), &new.public_key(&env));
    assert_eq!(info.public_key, new.public_key(&env));
    assert_eq!(info.rotation_count, 1);
}

#[test]
#[should_panic]
fn rotate_passkey_without_auth_fails() {
    let env = Env::default();
    let old = SoftPasskey::from_seed(6);
    let new = SoftPasskey::from_seed(7);
    let acct = deploy(&env, &old, None);
    acct.rotate_passkey(&new.credential_id(&env), &new.public_key(&env));
}

fn invocation(
    contract: &Address,
    fn_name: &str,
    args: std::vec::Vec<ScVal>,
) -> SorobanAuthorizedInvocation {
    SorobanAuthorizedInvocation {
        function: SorobanAuthorizedFunction::ContractFn(InvokeContractArgs {
            contract_address: contract.clone().into(),
            function_name: StringM::try_from(fn_name).unwrap().into(),
            args: args.try_into().unwrap(),
        }),
        sub_invocations: VecM::default(),
    }
}

/// Computes the Soroban authorization payload the host passes to
/// `__check_auth`, the same way wallets do.
fn auth_payload(
    env: &Env,
    nonce: i64,
    expiration: u32,
    inv: &SorobanAuthorizedInvocation,
) -> [u8; 32] {
    let preimage = HashIdPreimage::SorobanAuthorization(HashIdPreimageSorobanAuthorization {
        network_id: env.ledger().network_id().to_array().into(),
        nonce,
        signature_expiration_ledger: expiration,
        invocation: inv.clone(),
    });
    let bytes = preimage.to_xdr(Limits::none()).unwrap();
    env.crypto()
        .sha256(&Bytes::from_slice(env, &bytes))
        .to_array()
}

#[test]
fn real_signed_auth_entry_passes_require_auth() {
    let env = Env::default();
    let pk = SoftPasskey::from_seed(8);
    let acct = deploy(&env, &pk, None);
    let protected = env.register(Protected, ());
    let account_sc: ScAddress = acct.address.clone().into();
    let inv = invocation(
        &protected,
        "protected",
        std::vec![ScVal::Address(account_sc.clone())],
    );
    let payload = auth_payload(&env, 77, 1_000, &inv);
    let sig = pk.sign(&env, &payload);
    let sig_val: Val = Some(sig).into_val(&env);
    let sig_sc = ScVal::try_from_val(&env, &sig_val).unwrap();
    env.set_auths(&[SorobanAuthorizationEntry {
        credentials: SorobanCredentials::Address(SorobanAddressCredentials {
            address: account_sc,
            nonce: 77,
            signature_expiration_ledger: 1_000,
            signature: sig_sc,
        }),
        root_invocation: inv,
    }]);
    ProtectedClient::new(&env, &protected).protected(&acct.address);
    assert_eq!(acct.get_signer().auth_count, 1);
}

#[test]
#[should_panic]
fn signed_auth_entry_with_wrong_nonce_fails() {
    let env = Env::default();
    let pk = SoftPasskey::from_seed(8);
    let acct = deploy(&env, &pk, None);
    let protected = env.register(Protected, ());
    let account_sc: ScAddress = acct.address.clone().into();
    let inv = invocation(
        &protected,
        "protected",
        std::vec![ScVal::Address(account_sc.clone())],
    );
    // Signed for nonce 1, submitted with nonce 2.
    let payload = auth_payload(&env, 1, 1_000, &inv);
    let sig_val: Val = Some(pk.sign(&env, &payload)).into_val(&env);
    let sig_sc = ScVal::try_from_val(&env, &sig_val).unwrap();
    env.set_auths(&[SorobanAuthorizationEntry {
        credentials: SorobanCredentials::Address(SorobanAddressCredentials {
            address: account_sc,
            nonce: 2,
            signature_expiration_ledger: 1_000,
            signature: sig_sc,
        }),
        root_invocation: inv,
    }]);
    ProtectedClient::new(&env, &protected).protected(&acct.address);
}

fn delegated_entry(
    account: &Address,
    delegate: &Address,
    inv: SorobanAuthorizedInvocation,
) -> SorobanAuthorizationEntry {
    SorobanAuthorizationEntry {
        credentials: SorobanCredentials::AddressWithDelegates(
            SorobanAddressCredentialsWithDelegates {
                address_credentials: SorobanAddressCredentials {
                    address: account.clone().into(),
                    nonce: 5,
                    signature_expiration_ledger: 1_000,
                    signature: ScVal::Void,
                },
                delegates: std::vec![SorobanDelegateSignature {
                    address: delegate.clone().into(),
                    signature: ScVal::Void,
                    nested_delegates: VecM::default(),
                }]
                .try_into()
                .unwrap(),
            },
        ),
        root_invocation: inv,
    }
}

fn rotate_invocation(env: &Env, acct: &Address, new: &SoftPasskey) -> SorobanAuthorizedInvocation {
    let cid: Val = new.credential_id(env).into_val(env);
    let pkv: Val = new.public_key(env).into_val(env);
    invocation(
        acct,
        "rotate_passkey",
        std::vec![
            ScVal::try_from_val(env, &cid).unwrap(),
            ScVal::try_from_val(env, &pkv).unwrap()
        ],
    )
}

#[test]
fn guardian_can_rotate_via_delegation() {
    let env = Env::default();
    let guardian = env.register(ApprovingGuardian, ());
    let old = SoftPasskey::from_seed(10);
    let new = SoftPasskey::from_seed(11);
    let acct = deploy(&env, &old, Some(guardian.clone()));
    let inv = rotate_invocation(&env, &acct.address, &new);
    env.set_auths(&[delegated_entry(&acct.address, &guardian, inv)]);
    let info = acct.rotate_passkey(&new.credential_id(&env), &new.public_key(&env));
    assert_eq!(info.public_key, new.public_key(&env));
}

#[test]
#[should_panic]
fn unknown_delegate_cannot_rotate() {
    let env = Env::default();
    let guardian = env.register(ApprovingGuardian, ());
    let intruder = env.register(ApprovingGuardian, ());
    let old = SoftPasskey::from_seed(10);
    let new = SoftPasskey::from_seed(11);
    let acct = deploy(&env, &old, Some(guardian));
    let inv = rotate_invocation(&env, &acct.address, &new);
    env.set_auths(&[delegated_entry(&acct.address, &intruder, inv)]);
    acct.rotate_passkey(&new.credential_id(&env), &new.public_key(&env));
}

#[test]
#[should_panic]
fn guardian_cannot_authorize_payments() {
    let env = Env::default();
    let guardian = env.register(ApprovingGuardian, ());
    let pk = SoftPasskey::from_seed(12);
    let acct = deploy(&env, &pk, Some(guardian.clone()));
    let protected = env.register(Protected, ());
    let account_sc: ScAddress = acct.address.clone().into();
    let inv = invocation(
        &protected,
        "protected",
        std::vec![ScVal::Address(account_sc)],
    );
    env.set_auths(&[delegated_entry(&acct.address, &guardian, inv)]);
    ProtectedClient::new(&env, &protected).protected(&acct.address);
}

/* ---------------- RP ID hash pinning ---------------- */

fn evil_origin() -> AssertionOptions {
    AssertionOptions {
        rp_id: "paidmark-login.evil",
        origin: "https://paidmark-login.evil",
        ..Default::default()
    }
}

#[test]
fn constructor_stores_pinned_rp_id_hash() {
    let env = Env::default();
    let pk = SoftPasskey::from_seed(30);
    let pinned = rp_id_hash(&env, TEST_RP_ID);
    let acct = deploy_with_rp(&env, &pk, None, Some(pinned.clone()));
    assert_eq!(acct.get_signer().rp_id_hash, Some(pinned));
    assert_eq!(
        deploy(&env, &SoftPasskey::from_seed(31), None)
            .get_signer()
            .rp_id_hash,
        None
    );
}

#[test]
fn pinned_preview_accepts_matching_rp_id() {
    let env = Env::default();
    let pk = SoftPasskey::from_seed(32);
    let acct = deploy_with_rp(&env, &pk, None, Some(rp_id_hash(&env, TEST_RP_ID)));
    let challenge = [8u8; 32];
    let sig = pk.sign(&env, &challenge);
    assert!(acct.verify_assertion_preview(&BytesN::from_array(&env, &challenge), &sig));
}

#[test]
fn pinned_preview_rejects_wrong_origin_with_rp_id_mismatch() {
    let env = Env::default();
    let pk = SoftPasskey::from_seed(33);
    let acct = deploy_with_rp(&env, &pk, None, Some(rp_id_hash(&env, TEST_RP_ID)));
    let challenge = [8u8; 32];
    let sig = pk.sign_with(&env, &challenge, &evil_origin());
    assert_eq!(
        acct.try_verify_assertion_preview(&BytesN::from_array(&env, &challenge), &sig),
        Err(Ok(PaidmarkError::RpIdMismatch))
    );
}

#[test]
fn pinned_signed_auth_entry_with_matching_rp_id_passes() {
    let env = Env::default();
    let pk = SoftPasskey::from_seed(34);
    let acct = deploy_with_rp(&env, &pk, None, Some(rp_id_hash(&env, TEST_RP_ID)));
    assert!(call_with_assertion(
        &env,
        &acct,
        &pk,
        &AssertionOptions::default(),
        false,
        false
    ));
    assert_eq!(acct.get_signer().auth_count, 1);
}

#[test]
fn pinned_signed_auth_entry_from_wrong_origin_is_rejected() {
    let env = Env::default();
    let pk = SoftPasskey::from_seed(35);
    let acct = deploy_with_rp(&env, &pk, None, Some(rp_id_hash(&env, TEST_RP_ID)));
    // Correct key, correct payload, valid signature, but signed for a
    // different relying party: require_auth must fail.
    assert!(!call_with_assertion(
        &env,
        &acct,
        &pk,
        &evil_origin(),
        false,
        false
    ));
    assert_eq!(acct.get_signer().auth_count, 0);
}

#[test]
fn pinned_check_auth_returns_rp_id_mismatch_code() {
    let env = Env::default();
    let pk = SoftPasskey::from_seed(36);
    let acct = deploy_with_rp(&env, &pk, None, Some(rp_id_hash(&env, TEST_RP_ID)));
    let protected = env.register(Protected, ());
    let account_sc: ScAddress = acct.address.clone().into();
    let inv = invocation(
        &protected,
        "protected",
        std::vec![ScVal::Address(account_sc.clone())],
    );
    let payload = auth_payload(&env, 41, 1_000, &inv);
    let sig_val: Val = Some(pk.sign_with(&env, &payload, &evil_origin())).into_val(&env);
    env.set_auths(&[SorobanAuthorizationEntry {
        credentials: SorobanCredentials::Address(SorobanAddressCredentials {
            address: account_sc,
            nonce: 41,
            signature_expiration_ledger: 1_000,
            signature: ScVal::try_from_val(&env, &sig_val).unwrap(),
        }),
        root_invocation: inv,
    }]);
    let res = ProtectedClient::new(&env, &protected).try_protected(&acct.address);
    // The host reports a failed custom-account auth as an auth error; the
    // account's own error code is recorded in the diagnostic events.
    assert!(res.is_err());
    let diagnostics = std::format!("{:?}", env.host().get_diagnostic_events().unwrap());
    let code = std::format!("Contract({})", PaidmarkError::RpIdMismatch as u32);
    assert!(
        diagnostics.contains(&code),
        "__check_auth did not fail with RpIdMismatch"
    );
    assert_eq!(acct.get_signer().auth_count, 0);
}
#[test]
fn unpinned_account_accepts_assertions_from_multiple_origins() {
    let env = Env::default();
    let pk = SoftPasskey::from_seed(37);
    let acct = deploy(&env, &pk, None);
    let challenge = [4u8; 32];
    for opts in [AssertionOptions::default(), evil_origin()] {
        let sig = pk.sign_with(&env, &challenge, &opts);
        assert!(acct.verify_assertion_preview(&BytesN::from_array(&env, &challenge), &sig));
    }
    assert!(call_with_assertion(
        &env,
        &acct,
        &pk,
        &evil_origin(),
        false,
        false
    ));
}

#[test]
fn rotation_keeps_rp_id_pin() {
    let env = Env::default();
    env.mock_all_auths();
    let old = SoftPasskey::from_seed(38);
    let new = SoftPasskey::from_seed(39);
    let pinned = rp_id_hash(&env, TEST_RP_ID);
    let acct = deploy_with_rp(&env, &old, None, Some(pinned.clone()));
    let info = acct.rotate_passkey(&new.credential_id(&env), &new.public_key(&env));
    assert_eq!(info.rp_id_hash, Some(pinned));
    let challenge = [2u8; 32];
    let sig = new.sign_with(&env, &challenge, &evil_origin());
    assert_eq!(
        acct.try_verify_assertion_preview(&BytesN::from_array(&env, &challenge), &sig),
        Err(Ok(PaidmarkError::RpIdMismatch))
    );
}

use soroban_sdk::{testutils::Address as _, vec, Address, Bytes, BytesN, Env, String};

use crate::test_support::{rp_id_hash, AssertionOptions, SoftPasskey, TEST_RP_ID};
use crate::*;

const CHALLENGE: [u8; 32] = [7u8; 32];

fn challenge(env: &Env) -> BytesN<32> {
    BytesN::from_array(env, &CHALLENGE)
}

#[test]
fn base64url_matches_rfc4648_vectors() {
    let zero = base64url_encode_32(&[0u8; 32]);
    assert_eq!(&zero, b"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
    let ff = base64url_encode_32(&[0xffu8; 32]);
    assert_eq!(&ff, b"__________________________________________8");
    let mut seq = [0u8; 32];
    for (i, b) in seq.iter_mut().enumerate() {
        *b = i as u8;
    }
    let enc = base64url_encode_32(&seq);
    assert_eq!(&enc, b"AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8");
}

#[test]
fn webauthn_valid_assertion_verifies() {
    let env = Env::default();
    let pk = SoftPasskey::from_seed(1);
    let sig = pk.sign(&env, &CHALLENGE);
    assert_eq!(
        verify_webauthn_assertion(&env, &pk.public_key(&env), &challenge(&env), &sig, None),
        Ok(())
    );
}

#[test]
fn webauthn_rejects_bad_public_key_prefix() {
    let env = Env::default();
    let pk = SoftPasskey::from_seed(1);
    let sig = pk.sign(&env, &CHALLENGE);
    let mut raw = pk.public_key_bytes();
    raw[0] = 0x02;
    let bad = BytesN::from_array(&env, &raw);
    assert_eq!(
        precheck_webauthn_assertion(&bad, &challenge(&env), &sig, None),
        Err(PaidmarkError::InvalidPublicKey)
    );
}

#[test]
fn webauthn_rejects_short_authenticator_data() {
    let env = Env::default();
    let pk = SoftPasskey::from_seed(1);
    let opts = AssertionOptions {
        auth_data_len: 36,
        ..Default::default()
    };
    let sig = pk.sign_with(&env, &CHALLENGE, &opts);
    assert_eq!(
        verify_webauthn_assertion(&env, &pk.public_key(&env), &challenge(&env), &sig, None),
        Err(PaidmarkError::InvalidAuthenticatorData)
    );
}

#[test]
fn webauthn_rejects_missing_user_presence() {
    let env = Env::default();
    let pk = SoftPasskey::from_seed(1);
    let opts = AssertionOptions {
        flags: 0x04,
        ..Default::default()
    };
    let sig = pk.sign_with(&env, &CHALLENGE, &opts);
    assert_eq!(
        verify_webauthn_assertion(&env, &pk.public_key(&env), &challenge(&env), &sig, None),
        Err(PaidmarkError::UserPresenceFlagMissing)
    );
}

#[test]
fn webauthn_rejects_create_type() {
    let env = Env::default();
    let pk = SoftPasskey::from_seed(1);
    let opts = AssertionOptions {
        assertion_type: "webauthn.create",
        ..Default::default()
    };
    let sig = pk.sign_with(&env, &CHALLENGE, &opts);
    assert_eq!(
        verify_webauthn_assertion(&env, &pk.public_key(&env), &challenge(&env), &sig, None),
        Err(PaidmarkError::InvalidClientDataType)
    );
}

#[test]
fn webauthn_rejects_wrong_challenge() {
    let env = Env::default();
    let pk = SoftPasskey::from_seed(1);
    let sig = pk.sign(&env, &[9u8; 32]);
    assert_eq!(
        verify_webauthn_assertion(&env, &pk.public_key(&env), &challenge(&env), &sig, None),
        Err(PaidmarkError::ChallengeMismatch)
    );
}

#[test]
fn webauthn_rejects_empty_and_oversized_client_data() {
    let env = Env::default();
    let pk = SoftPasskey::from_seed(1);
    let mut sig = pk.sign(&env, &CHALLENGE);
    sig.client_data_json = Bytes::new(&env);
    assert_eq!(
        precheck_webauthn_assertion(&pk.public_key(&env), &challenge(&env), &sig, None),
        Err(PaidmarkError::InvalidClientDataType)
    );
    sig.client_data_json = Bytes::from_slice(&env, &[b'a'; 1025]);
    assert_eq!(
        precheck_webauthn_assertion(&pk.public_key(&env), &challenge(&env), &sig, None),
        Err(PaidmarkError::InvalidClientDataType)
    );
}

#[test]
#[should_panic]
fn webauthn_high_s_signature_traps_in_host() {
    let env = Env::default();
    let pk = SoftPasskey::from_seed(1);
    let opts = AssertionOptions {
        high_s: true,
        ..Default::default()
    };
    let sig = pk.sign_with(&env, &CHALLENGE, &opts);
    let _ = verify_webauthn_assertion(&env, &pk.public_key(&env), &challenge(&env), &sig, None);
}

#[test]
#[should_panic]
fn webauthn_wrong_public_key_traps_in_host() {
    let env = Env::default();
    let signer = SoftPasskey::from_seed(1);
    let other = SoftPasskey::from_seed(2);
    let sig = signer.sign(&env, &CHALLENGE);
    let _ = verify_webauthn_assertion(&env, &other.public_key(&env), &challenge(&env), &sig, None);
}

#[test]
#[should_panic]
fn webauthn_tampered_authenticator_data_traps_in_host() {
    let env = Env::default();
    let pk = SoftPasskey::from_seed(1);
    let mut sig = pk.sign(&env, &CHALLENGE);
    let mut data = sig.authenticator_data.clone();
    data.set(36, 0x09);
    sig.authenticator_data = data;
    let _ = verify_webauthn_assertion(&env, &pk.public_key(&env), &challenge(&env), &sig, None);
}

#[test]
fn webauthn_pinned_rp_id_hash_accepts_matching_assertion() {
    let env = Env::default();
    let pk = SoftPasskey::from_seed(1);
    let sig = pk.sign(&env, &CHALLENGE);
    let pinned = rp_id_hash(&env, TEST_RP_ID);
    assert_eq!(
        precheck_webauthn_assertion(&pk.public_key(&env), &challenge(&env), &sig, Some(&pinned)),
        Ok(())
    );
    assert_eq!(
        verify_webauthn_assertion(
            &env,
            &pk.public_key(&env),
            &challenge(&env),
            &sig,
            Some(&pinned)
        ),
        Ok(())
    );
}

#[test]
fn webauthn_pinned_rp_id_hash_rejects_wrong_origin_with_rp_id_mismatch() {
    let env = Env::default();
    let pk = SoftPasskey::from_seed(1);
    // A validly signed assertion made for a phishing relying party.
    let opts = AssertionOptions {
        rp_id: "paidmark-login.evil",
        origin: "https://paidmark-login.evil",
        ..Default::default()
    };
    let sig = pk.sign_with(&env, &CHALLENGE, &opts);
    let pinned = rp_id_hash(&env, TEST_RP_ID);
    assert_eq!(
        precheck_webauthn_assertion(&pk.public_key(&env), &challenge(&env), &sig, Some(&pinned)),
        Err(PaidmarkError::RpIdMismatch)
    );
    // Returned as a clean error before the trapping host signature check.
    assert_eq!(
        verify_webauthn_assertion(
            &env,
            &pk.public_key(&env),
            &challenge(&env),
            &sig,
            Some(&pinned)
        ),
        Err(PaidmarkError::RpIdMismatch)
    );
    // A single flipped byte of the RP ID hash is also rejected.
    let mut bytes = pinned.to_array();
    bytes[31] ^= 0x01;
    let off_by_one = BytesN::from_array(&env, &bytes);
    let good = pk.sign(&env, &CHALLENGE);
    assert_eq!(
        precheck_webauthn_assertion(
            &pk.public_key(&env),
            &challenge(&env),
            &good,
            Some(&off_by_one)
        ),
        Err(PaidmarkError::RpIdMismatch)
    );
}

#[test]
fn webauthn_unpinned_accepts_assertions_from_any_origin() {
    let env = Env::default();
    let pk = SoftPasskey::from_seed(1);
    for (rp_id, origin) in [
        ("paidmark.example", "https://paidmark.example"),
        ("localhost", "http://localhost:8788"),
        ("paidmark.local", "https://paidmark.local"),
    ] {
        let opts = AssertionOptions {
            rp_id,
            origin,
            ..Default::default()
        };
        let sig = pk.sign_with(&env, &CHALLENGE, &opts);
        assert_eq!(
            verify_webauthn_assertion(&env, &pk.public_key(&env), &challenge(&env), &sig, None),
            Ok(())
        );
    }
}

#[test]
fn normalize_price_handles_reflector_14_decimals() {
    assert_eq!(normalize_price_e7(107_018_192_146_599, 14), Ok(10_701_819));
    assert_eq!(normalize_price_e7(99_973_684_170_687, 14), Ok(9_997_368));
    assert_eq!(normalize_price_e7(12_345, 3), Ok(123_450_000));
    assert_eq!(
        normalize_price_e7(0, 14),
        Err(PaidmarkError::OracleUnavailable)
    );
    assert_eq!(
        normalize_price_e7(-5, 14),
        Err(PaidmarkError::OracleUnavailable)
    );
    // Too small to represent at 7 decimals.
    assert_eq!(
        normalize_price_e7(1, 14),
        Err(PaidmarkError::OracleUnavailable)
    );
}

#[test]
fn pay_amount_rounds_up_one_stroop() {
    // 100 EUR at 1.0700000 USD paid in XLM at 0.3000000 USD.
    // 100e7 * 1.07e7 / 0.3e7 = 3_566_666_666.67 -> 3_566_666_667.
    assert_eq!(
        compute_pay_amount(1_000_000_000, 10_700_000, 3_000_000),
        Ok(3_566_666_667)
    );
    // Exact division does not round.
    assert_eq!(
        compute_pay_amount(1_000_000_000, 10_000_000, 10_000_000),
        Ok(1_000_000_000)
    );
    assert_eq!(
        compute_pay_amount(0, 1, 1),
        Err(PaidmarkError::AmountTooLow)
    );
    assert_eq!(
        compute_pay_amount(1, 0, 1),
        Err(PaidmarkError::OracleUnavailable)
    );
}

#[test]
fn fx_math_overflow_is_reported() {
    assert_eq!(
        compute_pay_amount(i128::MAX, 10_000_000, 1),
        Err(PaidmarkError::MathOverflow)
    );
    assert_eq!(checked_add(i128::MAX, 1), Err(PaidmarkError::MathOverflow));
    assert_eq!(checked_div(1, 0), Err(PaidmarkError::MathOverflow));
    assert_eq!(pow10(40), Err(PaidmarkError::MathOverflow));
}

#[test]
fn slippage_is_symmetric_and_inclusive() {
    assert_eq!(within_slippage(10_000, 10_150, 150), Ok(true));
    assert_eq!(within_slippage(10_000, 9_850, 150), Ok(true));
    assert_eq!(within_slippage(10_000, 10_151, 150), Ok(false));
    assert_eq!(within_slippage(10_000, 9_849, 150), Ok(false));
    assert_eq!(within_slippage(0, 1, 150), Err(PaidmarkError::AmountTooLow));
}

#[test]
fn peg_guard_uses_tolerance_band() {
    assert_eq!(is_peg_healthy(9_997_368, 200), Ok(true));
    assert_eq!(is_peg_healthy(9_800_000, 200), Ok(true));
    assert_eq!(is_peg_healthy(10_200_000, 200), Ok(true));
    assert_eq!(is_peg_healthy(9_799_999, 200), Ok(false));
    assert_eq!(is_peg_healthy(10_200_001, 200), Ok(false));
}

#[test]
fn staleness_rule() {
    assert!(!is_stale(1_000, 1_000, 60));
    assert!(!is_stale(1_060, 1_000, 60));
    assert!(is_stale(1_061, 1_000, 60));
    // Oracle clock slightly ahead of ledger clock is never stale.
    assert!(!is_stale(1_000, 1_005, 60));
}

#[test]
fn future_skew_guard_rejects_plus_61s_and_accepts_plus_30s() {
    let now = 1_800_000_000u64;
    assert_eq!(MAX_FUTURE_SKEW_SECS, 60);
    // +30 s and exactly +60 s are normal clock drift.
    assert!(!is_future_skewed(now, now + 30));
    assert!(!is_future_skewed(now, now + MAX_FUTURE_SKEW_SECS));
    assert_eq!(check_price_timestamp(now, now + 30, 900), Ok(()));
    assert_eq!(check_price_timestamp(now, now + 60, 900), Ok(()));
    // +61 s is rejected with a dedicated error, not treated as fresh.
    assert!(is_future_skewed(now, now + 61));
    assert_eq!(
        check_price_timestamp(now, now + 61, 900),
        Err(PaidmarkError::FuturePriceTimestamp)
    );
    assert_eq!(
        check_price_timestamp(now, u64::MAX, 900),
        Err(PaidmarkError::FuturePriceTimestamp)
    );
    // The past side keeps the staleness window.
    assert_eq!(check_price_timestamp(now, now - 900, 900), Ok(()));
    assert_eq!(
        check_price_timestamp(now, now - 901, 900),
        Err(PaidmarkError::StaleOraclePrice)
    );
    assert_eq!(PaidmarkError::FuturePriceTimestamp as u32, 27);
}

#[test]
fn round_two_error_codes_are_appended_after_27() {
    assert_eq!(PaidmarkError::NotInitialized as u32, 1);
    assert_eq!(PaidmarkError::FuturePriceTimestamp as u32, 27);
    assert_eq!(PaidmarkError::TxAlreadyReconciled as u32, 28);
    assert_eq!(PaidmarkError::MilestonePendingReview as u32, 29);
    assert_eq!(PaidmarkError::MilestoneDisputed as u32, 30);
    assert_eq!(PaidmarkError::MilestoneNotDelivered as u32, 31);
    assert_eq!(PaidmarkError::ReviewWindowClosed as u32, 32);
}

#[test]
fn bps_share_and_rate() {
    assert_eq!(bps_share(1_000_001, 5_000), Ok(500_000));
    assert_eq!(fx_rate_e7(10_700_000, 3_000_000), Ok(35_666_666));
    assert_eq!(usd_value_e7(3_566_666_667, 3_000_000), Ok(1_070_000_000));
}

#[test]
fn split_validation() {
    let env = Env::default();
    let a = Address::generate(&env);
    let b = Address::generate(&env);
    let c = Address::generate(&env);
    let ok = vec![
        &env,
        SplitRule {
            recipient: a.clone(),
            bps: 8_000,
        },
        SplitRule {
            recipient: b.clone(),
            bps: 1_500,
        },
        SplitRule {
            recipient: c.clone(),
            bps: 500,
        },
    ];
    assert_eq!(validate_splits(&ok), Ok(()));
    let short = vec![
        &env,
        SplitRule {
            recipient: a.clone(),
            bps: 8_000,
        },
        SplitRule {
            recipient: b.clone(),
            bps: 1_000,
        },
    ];
    assert_eq!(validate_splits(&short), Err(PaidmarkError::InvalidSplitBps));
    let dup = vec![
        &env,
        SplitRule {
            recipient: a.clone(),
            bps: 5_000,
        },
        SplitRule {
            recipient: a.clone(),
            bps: 5_000,
        },
    ];
    assert_eq!(validate_splits(&dup), Err(PaidmarkError::InvalidSplitBps));
    let zero = vec![
        &env,
        SplitRule {
            recipient: a.clone(),
            bps: 10_000,
        },
        SplitRule {
            recipient: b.clone(),
            bps: 0,
        },
    ];
    assert_eq!(validate_splits(&zero), Err(PaidmarkError::InvalidSplitBps));
    assert_eq!(
        validate_splits(&soroban_sdk::Vec::new(&env)),
        Err(PaidmarkError::InvalidSplitBps)
    );
    let mut six = soroban_sdk::Vec::new(&env);
    for _ in 0..6 {
        six.push_back(SplitRule {
            recipient: Address::generate(&env),
            bps: 1_000,
        });
    }
    assert_eq!(validate_splits(&six), Err(PaidmarkError::InvalidSplitBps));
}

#[test]
fn milestone_validation() {
    let env = Env::default();
    let ok = vec![
        &env,
        MilestoneSpec {
            label: String::from_str(&env, "Delivery"),
            bps: 5_000,
        },
        MilestoneSpec {
            label: String::from_str(&env, "Sign-off"),
            bps: 5_000,
        },
    ];
    assert_eq!(validate_milestones(&ok), Ok(()));
    let over = vec![
        &env,
        MilestoneSpec {
            label: String::from_str(&env, "A"),
            bps: 6_000,
        },
        MilestoneSpec {
            label: String::from_str(&env, "B"),
            bps: 5_000,
        },
    ];
    assert_eq!(
        validate_milestones(&over),
        Err(PaidmarkError::InvalidMilestoneBps)
    );
    let empty_label = vec![
        &env,
        MilestoneSpec {
            label: String::from_str(&env, ""),
            bps: 10_000,
        },
    ];
    assert_eq!(
        validate_milestones(&empty_label),
        Err(PaidmarkError::InvalidMilestoneBps)
    );
}

#[test]
fn currency_symbol_roundtrip() {
    for c in [Currency::Usd, Currency::Eur, Currency::Xlm] {
        assert_eq!(Currency::from_symbol(&c.symbol()), Some(c));
    }
    assert_eq!(Currency::Eur.symbol(), soroban_sdk::symbol_short!("EUR"));
    // Invoices created before the fiat feed carried the EURC ticker.
    assert_eq!(
        Currency::from_symbol(&soroban_sdk::symbol_short!("EURC")),
        Some(Currency::Eur)
    );
    assert_eq!(
        Currency::from_symbol(&soroban_sdk::symbol_short!("BTC")),
        None
    );
}

//! W3C WebAuthn (ES256 / P-256) assertion verification on Soroban.
//!
//! The signed message of a WebAuthn assertion is
//! `authenticatorData || SHA-256(clientDataJSON)`. ES256 signs the SHA-256
//! digest of that message, so the contract hashes it once more and hands the
//! digest to the native `secp256r1_verify` host function.
//!
//! `secp256r1_verify` traps (it does not return an error) when the signature
//! is invalid or not low-S normalized. Structural checks run first so that
//! malformed input fails with a readable `PaidmarkError` code.

use soroban_sdk::{Bytes, BytesN, Env};

use crate::{PaidmarkError, WebAuthnSigData};

/// Largest `clientDataJSON` the verifier accepts, in bytes.
pub const CLIENT_DATA_JSON_MAX_LEN: u32 = 1024;
/// Length of the SHA-256 RP ID hash at the start of the authenticator data.
pub const RP_ID_HASH_LEN: u32 = 32;
/// Minimum authenticator data length: rpIdHash (32) + flags (1) + counter (4).
pub const AUTH_DATA_MIN_LEN: u32 = 37;
/// User Present flag bit in the authenticator data flags byte.
pub const FLAG_USER_PRESENT: u8 = 0x01;
/// User Verified flag bit: a fingerprint, a face or a PIN.
pub const FLAG_USER_VERIFIED: u8 = 0x04;

const TYPE_NEEDLE: &[u8] = b"\"type\":\"webauthn.get\"";
const CHALLENGE_PREFIX: &[u8] = b"\"challenge\":\"";
const B64URL: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/// RFC 4648 base64url (URL-safe alphabet, no padding) of 32 bytes, which is
/// always exactly 43 ASCII characters.
pub fn base64url_encode_32(input: &[u8; 32]) -> [u8; 43] {
    let mut out = [0u8; 43];
    let mut o = 0usize;
    let mut i = 0usize;
    // 30 bytes form 10 full 3-byte groups (40 characters).
    while i + 3 <= 30 {
        let n = ((input[i] as u32) << 16) | ((input[i + 1] as u32) << 8) | (input[i + 2] as u32);
        out[o] = B64URL[((n >> 18) & 63) as usize];
        out[o + 1] = B64URL[((n >> 12) & 63) as usize];
        out[o + 2] = B64URL[((n >> 6) & 63) as usize];
        out[o + 3] = B64URL[(n & 63) as usize];
        o += 4;
        i += 3;
    }
    // The last 2 bytes form 3 characters.
    let n = ((input[30] as u32) << 16) | ((input[31] as u32) << 8);
    out[40] = B64URL[((n >> 18) & 63) as usize];
    out[41] = B64URL[((n >> 12) & 63) as usize];
    out[42] = B64URL[((n >> 6) & 63) as usize];
    out
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    if needle.is_empty() || needle.len() > haystack.len() {
        return false;
    }
    haystack.windows(needle.len()).any(|w| w == needle)
}

/// Structural WebAuthn checks that return clean error codes: public key
/// format, authenticator data length, optional RP ID hash pin, User Present
/// flag, assertion type and challenge binding. Does not check the signature.
///
/// When `expected_rp_id_hash` is `Some`, the first 32 bytes of the
/// authenticator data (the authenticator's `SHA-256(rpId)`) must equal it
/// byte for byte, otherwise `RpIdMismatch` is returned. An assertion made
/// for another relying party (a phishing origin) is therefore rejected even
/// when it carries a valid signature. `None` accepts any RP ID, which keeps
/// one account usable from several demo origins and from the CLI.
pub fn precheck_webauthn_assertion(
    pk: &BytesN<65>,
    expected_challenge: &BytesN<32>,
    sig_data: &WebAuthnSigData,
    expected_rp_id_hash: Option<&BytesN<32>>,
) -> Result<(), PaidmarkError> {
    if pk.get(0) != Some(0x04) {
        return Err(PaidmarkError::InvalidPublicKey);
    }
    let auth_data = &sig_data.authenticator_data;
    if auth_data.len() < AUTH_DATA_MIN_LEN {
        return Err(PaidmarkError::InvalidAuthenticatorData);
    }
    if let Some(expected) = expected_rp_id_hash {
        let mut rp_id_hash = [0u8; RP_ID_HASH_LEN as usize];
        auth_data
            .slice(0..RP_ID_HASH_LEN)
            .copy_into_slice(&mut rp_id_hash);
        if rp_id_hash != expected.to_array() {
            return Err(PaidmarkError::RpIdMismatch);
        }
    }
    let flags = auth_data
        .get(32)
        .ok_or(PaidmarkError::InvalidAuthenticatorData)?;
    if flags & FLAG_USER_PRESENT == 0 {
        return Err(PaidmarkError::UserPresenceFlagMissing);
    }

    let cdj = &sig_data.client_data_json;
    let len = cdj.len();
    if len == 0 || len > CLIENT_DATA_JSON_MAX_LEN {
        return Err(PaidmarkError::InvalidClientDataType);
    }
    let mut buf = [0u8; CLIENT_DATA_JSON_MAX_LEN as usize];
    let hay = &mut buf[..len as usize];
    cdj.copy_into_slice(hay);
    if !contains(hay, TYPE_NEEDLE) {
        return Err(PaidmarkError::InvalidClientDataType);
    }

    let encoded = base64url_encode_32(&expected_challenge.to_array());
    let mut needle = [0u8; 57];
    needle[..13].copy_from_slice(CHALLENGE_PREFIX);
    needle[13..56].copy_from_slice(&encoded);
    needle[56] = b'"';
    if !contains(hay, &needle) {
        return Err(PaidmarkError::ChallengeMismatch);
    }
    Ok(())
}

/// Whether the authenticator checked a fingerprint, a face or a PIN.
pub fn user_verified(sig_data: &WebAuthnSigData) -> bool {
    sig_data
        .authenticator_data
        .get(32)
        .is_some_and(|flags| flags & FLAG_USER_VERIFIED != 0)
}

/// The authenticator's own signature counter; 0 when it keeps none.
pub fn signature_count(sig_data: &WebAuthnSigData) -> u32 {
    let mut count = [0u8; 4];
    if sig_data.authenticator_data.len() >= AUTH_DATA_MIN_LEN {
        sig_data
            .authenticator_data
            .slice(33..AUTH_DATA_MIN_LEN)
            .copy_into_slice(&mut count);
    }
    u32::from_be_bytes(count)
}

/// Full WebAuthn assertion verification against `pk` for `expected_challenge`,
/// optionally pinned to `expected_rp_id_hash`.
///
/// Runs `precheck_webauthn_assertion`, then computes
/// `digest = SHA-256(authenticatorData || SHA-256(clientDataJSON))` and calls
/// `secp256r1_verify`, which traps on a bad or high-S signature.
pub fn verify_webauthn_assertion(
    env: &Env,
    pk: &BytesN<65>,
    expected_challenge: &BytesN<32>,
    sig_data: &WebAuthnSigData,
    expected_rp_id_hash: Option<&BytesN<32>>,
) -> Result<(), PaidmarkError> {
    precheck_webauthn_assertion(pk, expected_challenge, sig_data, expected_rp_id_hash)?;
    let client_hash = env.crypto().sha256(&sig_data.client_data_json);
    let mut signed_payload: Bytes = sig_data.authenticator_data.clone();
    signed_payload.extend_from_array(&client_hash.to_array());
    let digest = env.crypto().sha256(&signed_payload);
    env.crypto()
        .secp256r1_verify(pk, &digest, &sig_data.signature);
    Ok(())
}

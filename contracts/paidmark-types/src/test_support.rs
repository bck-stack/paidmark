//! Test helpers shared by every Paidmark contract test suite: a software
//! P-256 passkey that produces genuine W3C WebAuthn assertions, and a mock
//! SEP-40 oracle with Reflector's interface, plus a mock RedStone adapter
//! and a mock Chainlink Data Feeds proxy.

use p256::ecdsa::{signature::Signer, Signature, SigningKey};
use sha2::{Digest, Sha256};
use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, Bytes, BytesN, Env,
    String as SorobanString, Symbol, I256, U256,
};
use std::format;
use std::string::String;
use std::vec::Vec as StdVec;

use crate::{
    base64url_encode_32, Asset, PriceData, RedStonePriceData, Round, WebAuthnSigData,
    CHAINLINK_EURC_USD,
};

/// Controls how a test assertion is built, to produce negative cases.
#[derive(Clone, Debug)]
pub struct AssertionOptions {
    pub assertion_type: &'static str,
    pub flags: u8,
    pub high_s: bool,
    pub origin: &'static str,
    pub auth_data_len: usize,
    /// Relying party id whose SHA-256 starts the authenticator data.
    pub rp_id: &'static str,
    /// The authenticator's signature counter.
    pub sign_count: u32,
}

/// RP ID used by default test assertions.
pub const TEST_RP_ID: &str = "paidmark.example";

impl Default for AssertionOptions {
    fn default() -> Self {
        AssertionOptions {
            assertion_type: "webauthn.get",
            // User Present (0x01) and User Verified (0x04).
            flags: 0x05,
            high_s: false,
            origin: "https://paidmark.example",
            auth_data_len: 37,
            rp_id: TEST_RP_ID,
            sign_count: 0,
        }
    }
}

/// `SHA-256(rp_id)`, the value an account pins with `rp_id_hash`.
pub fn rp_id_hash(env: &Env, rp_id: &str) -> BytesN<32> {
    let digest: [u8; 32] = Sha256::digest(rp_id.as_bytes()).into();
    BytesN::from_array(env, &digest)
}

/// Deterministic software P-256 passkey for tests.
pub struct SoftPasskey {
    key: SigningKey,
    pub credential_id: [u8; 16],
}

impl SoftPasskey {
    /// Creates a passkey whose private scalar is derived from `seed`.
    pub fn from_seed(seed: u8) -> Self {
        let scalar: [u8; 32] = Sha256::digest([b'w', b'a', b'y', seed]).into();
        let key = SigningKey::from_bytes((&scalar).into()).expect("valid scalar");
        let mut credential_id = [0u8; 16];
        credential_id.copy_from_slice(&Sha256::digest([b'c', b'i', b'd', seed])[..16]);
        SoftPasskey { key, credential_id }
    }

    /// Uncompressed SEC1 public key `0x04 || X || Y`.
    pub fn public_key_bytes(&self) -> [u8; 65] {
        let point = self.key.verifying_key().to_encoded_point(false);
        let mut out = [0u8; 65];
        out.copy_from_slice(point.as_bytes());
        out
    }

    pub fn public_key(&self, env: &Env) -> BytesN<65> {
        BytesN::from_array(env, &self.public_key_bytes())
    }

    pub fn credential_id(&self, env: &Env) -> Bytes {
        Bytes::from_array(env, &self.credential_id)
    }

    /// A valid assertion over `challenge`.
    pub fn sign(&self, env: &Env, challenge: &[u8; 32]) -> WebAuthnSigData {
        self.sign_with(env, challenge, &AssertionOptions::default())
    }

    /// An assertion over `challenge` built with `opts`.
    pub fn sign_with(
        &self,
        env: &Env,
        challenge: &[u8; 32],
        opts: &AssertionOptions,
    ) -> WebAuthnSigData {
        let mut auth_data = authenticator_data_for(opts.rp_id, opts.flags, opts.auth_data_len);
        if let Some(counter) = auth_data.get_mut(33..37) {
            counter.copy_from_slice(&opts.sign_count.to_be_bytes());
        }
        let cdj = client_data_json(opts.assertion_type, challenge, opts.origin);
        let sig = self.sign_raw(&auth_data, cdj.as_bytes(), opts.high_s);
        WebAuthnSigData {
            signature: BytesN::from_array(env, &sig),
            authenticator_data: Bytes::from_slice(env, &auth_data),
            client_data_json: Bytes::from_slice(env, cdj.as_bytes()),
        }
    }

    /// Signs `auth_data || SHA-256(client_data_json)` the way an ES256
    /// authenticator does, returning `r || s`.
    pub fn sign_raw(&self, auth_data: &[u8], client_data_json: &[u8], high_s: bool) -> [u8; 64] {
        let client_hash = Sha256::digest(client_data_json);
        let mut message = StdVec::with_capacity(auth_data.len() + 32);
        message.extend_from_slice(auth_data);
        message.extend_from_slice(&client_hash);
        let sig: Signature = self.key.sign(&message);
        let low = sig.normalize_s().unwrap_or(sig);
        let chosen = if high_s {
            let (r, s) = low.split_scalars();
            let neg_s = -*s.as_ref();
            Signature::from_scalars(r.to_bytes(), neg_s.to_bytes()).expect("high-s signature")
        } else {
            low
        };
        let mut out = [0u8; 64];
        out.copy_from_slice(&chosen.to_bytes());
        out
    }
}

/// Authenticator data for the default test RP ID: SHA-256 rpIdHash, flags
/// byte, 4-byte sign counter, padded or truncated to `len` bytes.
pub fn authenticator_data(flags: u8, len: usize) -> StdVec<u8> {
    authenticator_data_for(TEST_RP_ID, flags, len)
}

/// Authenticator data for `rp_id`: `SHA-256(rp_id) || flags || counter`,
/// padded or truncated to `len` bytes.
pub fn authenticator_data_for(rp_id: &str, flags: u8, len: usize) -> StdVec<u8> {
    let mut data = StdVec::with_capacity(37);
    data.extend_from_slice(&Sha256::digest(rp_id.as_bytes()));
    data.push(flags);
    data.extend_from_slice(&[0, 0, 0, 1]);
    data.resize(len, 0);
    data
}

/// A W3C `clientDataJSON` document.
pub fn client_data_json(assertion_type: &str, challenge: &[u8; 32], origin: &str) -> String {
    let encoded = base64url_encode_32(challenge);
    let challenge_str = core::str::from_utf8(&encoded).expect("ascii");
    format!(
        "{{\"type\":\"{assertion_type}\",\"challenge\":\"{challenge_str}\",\"origin\":\"{origin}\",\"crossOrigin\":false}}"
    )
}

#[contracttype]
enum MockKey {
    Decimals,
    Price(Symbol),
}

/// Mock SEP-40 oracle with Reflector's `decimals` and `lastprice` interface.
#[contract]
pub struct MockReflector;

#[contractimpl]
impl MockReflector {
    pub fn set_decimals(env: Env, decimals: u32) {
        env.storage().instance().set(&MockKey::Decimals, &decimals);
    }

    pub fn set_price(env: Env, symbol: Symbol, price: i128, timestamp: u64) {
        env.storage()
            .instance()
            .set(&MockKey::Price(symbol), &PriceData { price, timestamp });
    }

    pub fn remove_price(env: Env, symbol: Symbol) {
        env.storage().instance().remove(&MockKey::Price(symbol));
    }

    pub fn decimals(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&MockKey::Decimals)
            .unwrap_or(14)
    }

    pub fn lastprice(env: Env, asset: Asset) -> Option<PriceData> {
        match asset {
            Asset::Other(symbol) => env.storage().instance().get(&MockKey::Price(symbol)),
            Asset::Stellar(_) => None,
        }
    }
}

/// Reflector-style 14-decimal price from a dollar figure in 1e-4 units,
/// for example `price14(10702)` is 1.0702 USD.
pub fn price14(usd_e4: i128) -> i128 {
    usd_e4 * 10_000_000_000
}

#[contracttype]
enum RedStoneKey {
    Price(SorobanString),
}

/// Mock RedStone multi-feed adapter: `read_price_data_for_feed(feed_id)`
/// returns an 8-decimal `U256` price with millisecond timestamps, and traps
/// for an unknown feed like the real adapter.
#[contract]
pub struct MockRedStone;

#[contractimpl]
impl MockRedStone {
    /// `price_e8` has 8 decimals; `timestamp_secs` is stored in milliseconds.
    pub fn set_price(env: Env, feed_id: SorobanString, price_e8: u128, timestamp_secs: u64) {
        let ms = timestamp_secs * 1_000;
        env.storage().instance().set(
            &RedStoneKey::Price(feed_id),
            &RedStonePriceData {
                package_timestamp: ms,
                price: U256::from_u128(&env, price_e8),
                write_timestamp: ms + 18_000,
            },
        );
    }

    pub fn remove_price(env: Env, feed_id: SorobanString) {
        env.storage()
            .instance()
            .remove(&RedStoneKey::Price(feed_id));
    }

    pub fn read_price_data_for_feed(env: Env, feed_id: SorobanString) -> RedStonePriceData {
        env.storage()
            .instance()
            .get(&RedStoneKey::Price(feed_id))
            .expect("unknown feed")
    }
}

#[contracttype]
enum ChainlinkKey {
    Round(BytesN<32>),
}

/// Mock Chainlink Data Feeds proxy: `latest_round(data_id, decimals)` with
/// the real proxy's error codes for a missing round and for a precision
/// below the feed's minimum of 8.
#[contract]
pub struct MockChainlink;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum ProxyReadError {
    NoDataPresent = 50,
    InvalidDecimals = 51,
}

#[contractimpl]
impl MockChainlink {
    /// Sets the EURC/USD round. `price_e8` has 8 decimals.
    pub fn set_eurc(env: Env, price_e8: i128, timestamp: u64) {
        env.storage().instance().set(
            &ChainlinkKey::Round(BytesN::from_array(&env, &CHAINLINK_EURC_USD)),
            &Round {
                answer: I256::from_i128(&env, price_e8),
                round_id: 113,
                timestamp,
            },
        );
    }

    pub fn latest_round(
        env: Env,
        data_id: BytesN<32>,
        decimals: u32,
    ) -> Result<Round, ProxyReadError> {
        if decimals != 8 {
            return Err(ProxyReadError::InvalidDecimals);
        }
        env.storage()
            .instance()
            .get(&ChainlinkKey::Round(data_id))
            .ok_or(ProxyReadError::NoDataPresent)
    }
}

/// RedStone-style 8-decimal price from a dollar figure in 1e-4 units, for
/// example `price8(1137)` is 0.1137 USD.
pub fn price8(usd_e4: u128) -> u128 {
    usd_e4 * 10_000
}

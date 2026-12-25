//! Shared Paidmark types used by every Paidmark contract.
//!
//! This crate holds:
//! - the shared `PaidmarkError` contract error enum,
//! - the W3C WebAuthn (ES256 / P-256) assertion verifier built on the native
//!   `secp256r1_verify` host function, with optional RP ID hash pinning,
//! - the SEP-40 oracle trait used to read Reflector prices (crypto and fiat
//!   FX feeds) and the RedStone and Chainlink interfaces for the second
//!   sources,
//! - checked `i128` FX math, split and milestone validation,
//! - the cross-contract client for `paidmark-fx-guard`.
#![no_std]

#[cfg(any(test, feature = "testutils"))]
extern crate std;

pub mod error;
pub mod fx;
pub mod oracle;
pub mod p256;
pub mod ttl;
pub mod types;
pub mod validate;
pub mod webauthn;

#[cfg(any(test, feature = "testutils"))]
pub mod test_support;

#[cfg(test)]
mod test;

pub use error::PaidmarkError;
pub use fx::*;
pub use oracle::{
    Asset, ChainlinkProxyClient, PriceData, RedStoneAdapterClient, RedStonePriceData, Round,
    Sep40OracleClient, CHAINLINK_DECIMALS, CHAINLINK_EURC_USD, REDSTONE_DECIMALS,
};
pub use types::*;
pub use validate::{validate_milestones, validate_splits};
pub use webauthn::{
    base64url_encode_32, precheck_webauthn_assertion, signature_count, user_verified,
    verify_webauthn_assertion, CLIENT_DATA_JSON_MAX_LEN, RP_ID_HASH_LEN,
};

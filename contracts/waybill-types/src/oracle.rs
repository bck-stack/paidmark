//! SEP-40 price feed oracle interface, compatible with Reflector.

use soroban_sdk::{contractclient, contracttype, Address, Env, Symbol};

/// SEP-40 asset identifier. Reflector's external CEX and DEX feed keys
/// assets by ticker using `Other(Symbol)`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

/// SEP-40 price record. `price` uses `decimals()` fixed-point precision and
/// `timestamp` is Unix seconds.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

/// The subset of SEP-40 Waybill reads.
#[contractclient(name = "Sep40OracleClient")]
pub trait Sep40Oracle {
    fn decimals(env: Env) -> u32;
    fn lastprice(env: Env, asset: Asset) -> Option<PriceData>;
}

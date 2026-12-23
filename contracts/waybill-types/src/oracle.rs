//! Oracle interfaces Waybill reads:
//! - SEP-40 price feeds, compatible with Reflector (crypto CEX/DEX feed and
//!   the fiat FX feed),
//! - the RedStone multi-feed adapter on Soroban, used as an independent
//!   second source for the XLM and USDC prices.

use soroban_sdk::{contractclient, contracttype, Address, Env, String, Symbol, U256};

/// SEP-40 asset identifier. Reflector's external CEX and fiat feeds key
/// assets by ticker using `Other(Symbol)`, for example `Other("XLM")` or
/// `Other("EUR")`.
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

/// Fixed-point precision of RedStone prices on Soroban.
pub const REDSTONE_DECIMALS: u32 = 8;

/// Price record of the RedStone adapter (`read_price_data_for_feed`).
/// `price` has [`REDSTONE_DECIMALS`] decimals; both timestamps are Unix
/// milliseconds.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RedStonePriceData {
    pub package_timestamp: u64,
    pub price: U256,
    pub write_timestamp: u64,
}

/// The subset of the RedStone multi-feed adapter Waybill reads. Feed ids are
/// plain tickers such as `"XLM"` or `"USDC"`.
#[contractclient(name = "RedStoneAdapterClient")]
pub trait RedStoneAdapter {
    fn read_price_data_for_feed(
        env: Env,
        feed_id: String,
    ) -> Result<RedStonePriceData, soroban_sdk::Error>;
}

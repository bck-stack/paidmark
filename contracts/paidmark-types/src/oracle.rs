//! Oracle interfaces Paidmark reads:
//! - SEP-40 price feeds, compatible with Reflector (crypto CEX/DEX feed and
//!   the fiat FX feed),
//! - the RedStone multi-feed adapter on Soroban, used as an independent
//!   second source for the XLM and USDC prices,
//! - the Chainlink Data Feeds proxy, used as an independent second source
//!   for the EUR price through its EURC/USD feed.

use soroban_sdk::{contractclient, contracttype, Address, BytesN, Env, String, Symbol, I256, U256};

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

/// The subset of SEP-40 Paidmark reads.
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

/// The subset of the RedStone multi-feed adapter Paidmark reads. Feed ids are
/// plain tickers such as `"XLM"` or `"USDC"`.
#[contractclient(name = "RedStoneAdapterClient")]
pub trait RedStoneAdapter {
    fn read_price_data_for_feed(
        env: Env,
        feed_id: String,
    ) -> Result<RedStonePriceData, soroban_sdk::Error>;
}

/// Precision Paidmark asks the Chainlink proxy for. It is the smallest one
/// the proxy serves for the EURC/USD feed (`get_min_decimals`).
pub const CHAINLINK_DECIMALS: u32 = 8;

/// Chainlink feed id (`data_id`) of EURC/USD on Stellar, the same on Testnet
/// and Mainnet. Chainlink publishes no plain EUR/USD feed on Stellar.
pub const CHAINLINK_EURC_USD: [u8; 32] = [
    0x01, 0x96, 0x26, 0x15, 0xc3, 0x00, 0x03, 0x32, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    0, 0, 0, 0, 0, 0, 0, 0,
];

/// Round record of the Chainlink Data Feeds proxy. `timestamp` is Unix
/// seconds.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Round {
    pub answer: I256,
    pub round_id: u64,
    pub timestamp: u64,
}

/// The subset of the Chainlink Data Feeds proxy Paidmark reads. One proxy
/// serves every feed, selected by its 32-byte `data_id`.
#[contractclient(name = "ChainlinkProxyClient")]
pub trait ChainlinkProxy {
    fn latest_round(
        env: Env,
        data_id: BytesN<32>,
        decimals: u32,
    ) -> Result<Round, soroban_sdk::Error>;
}

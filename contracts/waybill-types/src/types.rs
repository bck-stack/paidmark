use soroban_sdk::{
    contractclient, contracttype, symbol_short, Address, Bytes, BytesN, Env, String, Symbol,
};

use crate::WaybillError;

/// A W3C WebAuthn assertion as produced by `navigator.credentials.get` (or
/// the WebCrypto P-256 software fallback). `signature` is the raw 64-byte
/// `r || s` form with low-S normalization applied by the client.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WebAuthnSigData {
    pub signature: BytesN<64>,
    pub authenticator_data: Bytes,
    pub client_data_json: Bytes,
}

/// Invoice and settlement currencies supported by Waybill. Each maps to the
/// Reflector ticker used to price it.
#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum Currency {
    Usd,
    Eur,
    Xlm,
}

impl Currency {
    /// Reflector ticker for this currency.
    pub fn symbol(&self) -> Symbol {
        match self {
            Currency::Usd => symbol_short!("USDC"),
            Currency::Eur => symbol_short!("EURC"),
            Currency::Xlm => symbol_short!("XLM"),
        }
    }

    /// Parses a Reflector ticker back into a `Currency`.
    pub fn from_symbol(symbol: &Symbol) -> Option<Currency> {
        if *symbol == symbol_short!("USDC") {
            Some(Currency::Usd)
        } else if *symbol == symbol_short!("EURC") {
            Some(Currency::Eur)
        } else if *symbol == symbol_short!("XLM") {
            Some(Currency::Xlm)
        } else {
            None
        }
    }
}

/// One payout recipient and its share in basis points.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SplitRule {
    pub recipient: Address,
    pub bps: u32,
}

/// One escrow milestone and the share of the funded amount it releases.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MilestoneSpec {
    pub label: String,
    pub bps: u32,
}

/// A normalized oracle price. `usd_e7` is USD per one whole unit with 7
/// decimals (`10_000_000` is exactly 1 USD).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FxPrice {
    pub symbol: Symbol,
    pub usd_e7: i128,
    pub raw_price: i128,
    pub decimals: u32,
    pub timestamp: u64,
}

/// A settlement quote produced by `waybill-fx-guard.quote_settlement`.
///
/// - `invoice_usd_e7`: USD value of the whole invoice (7 decimals).
/// - `invoice_price_e7`: USD price of one invoice currency unit.
/// - `pay_usd_e7`: USD price of one settlement asset unit.
/// - `fx_rate_e7`: settlement asset units per one invoice currency unit.
/// - `pay_amount_stroops`: settlement amount, rounded up so the payee never
///   loses dust.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FxQuote {
    pub invoice_currency: Symbol,
    pub pay_symbol: Symbol,
    pub invoice_amount_e7: i128,
    pub invoice_usd_e7: i128,
    pub invoice_price_e7: i128,
    pub pay_usd_e7: i128,
    pub fx_rate_e7: i128,
    pub pay_amount_stroops: i128,
    pub oracle_timestamp: u64,
    pub ledger_sequence: u32,
}

/// Single-call oracle health snapshot for dashboards.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FxHealth {
    pub xlm_usd_e7: i128,
    pub usdc_usd_e7: i128,
    pub eurc_usd_e7: i128,
    pub usdc_depeg_healthy: bool,
    pub oldest_timestamp: u64,
    pub stale: bool,
    pub ledger_timestamp: u64,
    pub ledger_sequence: u32,
    pub max_staleness_secs: u64,
    pub depeg_tolerance_bps: u32,
}

/// Cross-contract interface of `waybill-fx-guard`, used by the escrow.
#[contractclient(name = "FxGuardClient")]
pub trait FxGuardInterface {
    fn get_usd_price(env: Env, symbol: Symbol) -> Result<FxPrice, WaybillError>;
    fn quote_settlement(
        env: Env,
        invoice_currency: Symbol,
        invoice_amount_e7: i128,
        pay_symbol: Symbol,
    ) -> Result<FxQuote, WaybillError>;
}

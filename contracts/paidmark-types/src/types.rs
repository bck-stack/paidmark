use soroban_sdk::{
    contractclient, contracttype, symbol_short, Address, Bytes, BytesN, Env, String, Symbol,
};

use crate::PaidmarkError;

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

/// Invoice and settlement currencies supported by Paidmark. Each maps to the
/// ticker used to price it: `EUR` is the real EUR/USD rate of the Reflector
/// fiat FX feed, `USDC` and `XLM` come from the Reflector crypto feed.
#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum Currency {
    Usd,
    Eur,
    Xlm,
}

impl Currency {
    /// Oracle ticker for this currency.
    pub fn symbol(&self) -> Symbol {
        match self {
            Currency::Usd => symbol_short!("USDC"),
            Currency::Eur => symbol_short!("EUR"),
            Currency::Xlm => symbol_short!("XLM"),
        }
    }

    /// Parses an oracle ticker back into a `Currency`. The legacy `EURC`
    /// ticker still maps to `Eur`.
    pub fn from_symbol(symbol: &Symbol) -> Option<Currency> {
        if *symbol == symbol_short!("USDC") {
            Some(Currency::Usd)
        } else if *symbol == symbol_short!("EUR") || *symbol == symbol_short!("EURC") {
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

/// A settlement quote produced by `paidmark-fx-guard.quote_settlement`.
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
    /// Whether a second price source agreed on every price of this quote.
    pub confirmed: bool,
    pub ledger_sequence: u32,
}

/// Single-call oracle health snapshot for dashboards.
///
/// - `xlm_usd_e7`, `usdc_usd_e7`: Reflector crypto feed.
/// - `eur_usd_e7`: real EUR/USD from the Reflector fiat FX feed.
/// - `secondary_*`: the RedStone cross-check for XLM and USDC (0 when the
///   adapter has no price); `*_deviation_bps` is the gap to Reflector in
///   basis points of the Reflector price.
/// - `secondary_eur_*`: the Chainlink EURC/USD cross-check for EUR.
/// - `diverged` is true when a fresh second price is further away than
///   `max_deviation_bps`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FxHealth {
    pub xlm_usd_e7: i128,
    pub usdc_usd_e7: i128,
    pub eur_usd_e7: i128,
    pub usdc_depeg_healthy: bool,
    pub oldest_timestamp: u64,
    pub fiat_timestamp: u64,
    pub stale: bool,
    pub ledger_timestamp: u64,
    pub ledger_sequence: u32,
    pub max_staleness_secs: u64,
    pub fiat_max_staleness_secs: u64,
    pub depeg_tolerance_bps: u32,
    pub secondary_xlm_usd_e7: i128,
    pub secondary_usdc_usd_e7: i128,
    pub secondary_timestamp: u64,
    pub secondary_fresh: bool,
    pub secondary_max_staleness_secs: u64,
    pub secondary_eur_usd_e7: i128,
    pub secondary_eur_timestamp: u64,
    pub secondary_eur_fresh: bool,
    pub secondary_eur_window_secs: u64,
    pub xlm_deviation_bps: u32,
    pub usdc_deviation_bps: u32,
    pub eur_deviation_bps: u32,
    pub max_deviation_bps: u32,
    pub diverged: bool,
}

/// What a passkey account listens to besides its passkey. Fixed when the
/// account is made; the owner can replace the guardian later.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AccountRules {
    /// May propose a new passkey when the old one is lost, and nothing else.
    pub guardian: Option<Address>,
    /// How long a proposed passkey waits before it can take over. The owner
    /// can stop it until then.
    pub recovery_delay_secs: u32,
    /// `SHA-256(rpId)` of the relying party the passkey belongs to. `Some`
    /// pins every assertion to it; `None` accepts any origin.
    pub rp_id_hash: Option<BytesN<32>>,
    /// Every signature needs a fingerprint, a face or a PIN.
    pub require_verification: bool,
}

/// Cross-contract interface of `paidmark-fx-guard`, used by the escrow.
#[contractclient(name = "FxGuardClient")]
pub trait FxGuardInterface {
    fn get_usd_price(env: Env, symbol: Symbol) -> Result<FxPrice, PaidmarkError>;
    fn quote_settlement(
        env: Env,
        invoice_currency: Symbol,
        invoice_amount_e7: i128,
        pay_symbol: Symbol,
    ) -> Result<FxQuote, PaidmarkError>;
}

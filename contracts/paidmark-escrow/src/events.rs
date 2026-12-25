//! Every event of the escrow.

use soroban_sdk::{contractevent, Address, BytesN, Symbol};

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct InvoiceCreated {
    #[topic]
    pub invoice_id: u64,
    #[topic]
    pub creator: Address,
    pub invoice_currency: Symbol,
    pub invoice_amount_e7: i128,
    pub pay_symbol: Symbol,
    pub quoted_pay_amount_stroops: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct InvoiceFunded {
    #[topic]
    pub invoice_id: u64,
    #[topic]
    pub payer: Address,
    pub amount: i128,
    pub locked_pay_usd_e7: i128,
}

#[contractevent(topics = ["direct_deposit_reconciled"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct InvoiceDirectDepositReconciled {
    #[topic]
    pub invoice_id: u64,
    #[topic]
    pub payer: Address,
    pub amount: i128,
    pub locked_pay_usd_e7: i128,
    pub tx_ref: BytesN<32>,
}

/// More was paid than the invoice costs, so the excess went back.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OverpaymentReturned {
    #[topic]
    pub invoice_id: u64,
    #[topic]
    pub payer: Address,
    pub amount: i128,
}

/// It was decided what a locked file pays. The contractor has until
/// `key_due_at` to put its key on the ledger.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MilestoneAwarded {
    #[topic]
    pub invoice_id: u64,
    pub milestone_index: u32,
    pub contractor_bps: u32,
    pub key_due_at: u64,
}

/// The key does not open this piece of the delivery as promised, so the
/// payer gets the money back.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BadPieceProven {
    #[topic]
    pub invoice_id: u64,
    pub milestone_index: u32,
    pub piece: u32,
}

/// The key of a paid file never came, so the milestone went back to the payer.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UnopenedReclaimed {
    #[topic]
    pub invoice_id: u64,
    pub milestone_index: u32,
}

/// The invoice was paid early, so this part of the payment went back.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EarlyDiscountReturned {
    #[topic]
    pub invoice_id: u64,
    #[topic]
    pub payer: Address,
    pub amount: i128,
}

/// A recipient could not receive its share, so the escrow keeps it for them.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ShareHeld {
    #[topic]
    pub invoice_id: u64,
    #[topic]
    pub recipient: Address,
    pub token: Address,
    pub amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HeldShareClaimed {
    #[topic]
    pub recipient: Address,
    #[topic]
    pub token: Address,
    pub amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DepositBoxFunded {
    #[topic]
    pub invoice_id: u64,
    #[topic]
    pub payer: Address,
    pub deposit_box: Address,
    pub amount: i128,
    pub locked_pay_usd_e7: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DepositBoxRefunded {
    #[topic]
    pub invoice_id: u64,
    #[topic]
    pub payer: Address,
    pub token: Address,
    pub amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MilestoneReleased {
    #[topic]
    pub invoice_id: u64,
    pub milestone_index: u32,
    pub payout_amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MilestoneDelivered {
    #[topic]
    pub invoice_id: u64,
    pub milestone_index: u32,
    pub delivered_at: u64,
    pub review_ends_at: u64,
    pub file_hash: BytesN<32>,
    pub key_hash: Option<BytesN<32>>,
    pub pieces_root: Option<BytesN<32>>,
}

/// The key of a locked file. The money for it was set aside before.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DeliveryOpened {
    #[topic]
    pub invoice_id: u64,
    pub milestone_index: u32,
    pub file_key: BytesN<32>,
    pub check_ends_at: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MilestoneDisputeOpened {
    #[topic]
    pub invoice_id: u64,
    pub milestone_index: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MilestoneDisputeResolved {
    #[topic]
    pub invoice_id: u64,
    pub milestone_index: u32,
    pub released_to_contractor: bool,
}

/// One side fixed a split it would accept without showing it, or withdrew it.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OfferSealed {
    #[topic]
    pub invoice_id: u64,
    #[topic]
    pub from: Address,
    pub milestone_index: u32,
    pub seal: Option<BytesN<32>>,
}

/// Both sealed offers were opened, in one transaction.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OffersOpened {
    #[topic]
    pub invoice_id: u64,
    pub milestone_index: u32,
    pub payer_bps: u32,
    pub contractor_bps: u32,
}

/// One side said which split it would accept, or took its offer back.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SplitOffered {
    #[topic]
    pub invoice_id: u64,
    #[topic]
    pub from: Address,
    pub milestone_index: u32,
    pub contractor_bps: Option<u32>,
}

/// A milestone ended with a split instead of a full release or refund.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MilestoneSplit {
    #[topic]
    pub invoice_id: u64,
    pub milestone_index: u32,
    pub to_contractor: i128,
    pub to_payer: i128,
    /// Both sides agreed; otherwise the deadline of the dispute passed.
    pub agreed: bool,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct InvoiceRefunded {
    #[topic]
    pub invoice_id: u64,
    pub payer: Option<Address>,
    pub amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UnallocatedDepositRefunded {
    #[topic]
    pub token: Address,
    #[topic]
    pub recipient: Address,
    pub amount: i128,
    pub tx_ref: BytesN<32>,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct InvoiceRequoted {
    #[topic]
    pub invoice_id: u64,
    pub previous_pay_amount_stroops: i128,
    pub quoted_pay_amount_stroops: i128,
    pub quoted_fx_rate_e7: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PayTokenRegistered {
    #[topic]
    pub symbol: Symbol,
    pub token: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ArbiterUpdated {
    #[topic]
    pub arbiter: Address,
}

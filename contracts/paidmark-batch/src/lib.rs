//! `paidmark-batch`: stateless, admin-less batch helper for `paidmark-escrow`.
//!
//! Creates up to `MAX_BATCH_ROWS` invoices in a single Soroban transaction by
//! calling `paidmark-escrow.create_invoice` for each row. Because Soroban
//! authorization trees cover nested sub-invocations, the studio signs once with
//! its passkey account (`creator.require_auth()`) and every row succeeds or the
//! entire transaction reverts atomically.
#![no_std]

use paidmark_types::{MilestoneSpec, SplitRule};
use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype, Address,
    BytesN, Env, String, Symbol, Vec,
};

#[cfg(test)]
mod test;

/// Maximum payroll rows accepted in one transaction, bounded by Soroban's
/// 100M CPU instruction, 40-entry write footprint, and 71 KB tx size limits
/// (measured in `test::measure_max_rows_budget_for_one_soroban_transaction`).
pub const MAX_BATCH_ROWS: u32 = 25;

/// Matches `paidmark_escrow::DisputeTerms` XDR layout field-for-field.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DisputeTerms {
    pub arbiter: Option<Address>,
    pub decision_secs: u64,
    pub undecided_bps: u32,
}

/// Matches `paidmark_escrow::DateTerms` XDR layout field-for-field.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DateTerms {
    pub early_until: u64,
    pub early_bps: u32,
    pub due_ts: u64,
    pub late_bps: u32,
}

/// One row of a payroll batch forwarded to `paidmark-escrow.create_invoice`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BatchInvoiceInput {
    pub payer: Option<Address>,
    pub reference: String,
    pub invoice_currency: Symbol,
    pub invoice_amount_e7: i128,
    pub pay_token: Address,
    pub pay_symbol: Symbol,
    pub also_accepts: Vec<Symbol>,
    pub max_slippage_bps: u32,
    pub expiry_ts: u64,
    pub milestones: Vec<MilestoneSpec>,
    pub splits: Vec<SplitRule>,
    pub terms: DisputeTerms,
    pub dates: DateTerms,
    pub document: Option<BytesN<32>>,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum BatchError {
    EmptyBatch = 1,
    BatchTooLarge = 2,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BatchCreated {
    #[topic]
    pub escrow: Address,
    #[topic]
    pub creator: Address,
    pub count: u32,
    pub first_invoice_id: u64,
    pub last_invoice_id: u64,
}

#[contractclient(name = "EscrowCreateClient")]
pub trait EscrowCreate {
    #[allow(clippy::too_many_arguments)]
    fn create_invoice(
        env: Env,
        creator: Address,
        payer: Option<Address>,
        reference: String,
        invoice_currency: Symbol,
        invoice_amount_e7: i128,
        pay_token: Address,
        pay_symbol: Symbol,
        also_accepts: Vec<Symbol>,
        max_slippage_bps: u32,
        expiry_ts: u64,
        milestones: Vec<MilestoneSpec>,
        splits: Vec<SplitRule>,
        terms: DisputeTerms,
        dates: DateTerms,
        document: Option<BytesN<32>>,
    ) -> u64;
}

#[contract]
pub struct PaidmarkBatch;

#[contractimpl]
impl PaidmarkBatch {
    /// Creates all invoices in `rows` on `escrow` under a single authorization
    /// tree of `creator`. If any row fails, the entire transaction reverts.
    pub fn create_batch(
        env: Env,
        escrow: Address,
        creator: Address,
        rows: Vec<BatchInvoiceInput>,
    ) -> Result<Vec<u64>, BatchError> {
        let count = rows.len();
        if count == 0 {
            return Err(BatchError::EmptyBatch);
        }
        if count > MAX_BATCH_ROWS {
            return Err(BatchError::BatchTooLarge);
        }
        creator.require_auth();

        let client = EscrowCreateClient::new(&env, &escrow);
        let mut ids: Vec<u64> = Vec::new(&env);
        for row in rows.iter() {
            let id = client.create_invoice(
                &creator,
                &row.payer,
                &row.reference,
                &row.invoice_currency,
                &row.invoice_amount_e7,
                &row.pay_token,
                &row.pay_symbol,
                &row.also_accepts,
                &row.max_slippage_bps,
                &row.expiry_ts,
                &row.milestones,
                &row.splits,
                &row.terms,
                &row.dates,
                &row.document,
            );
            ids.push_back(id);
        }

        BatchCreated {
            escrow,
            creator,
            count,
            first_invoice_id: ids.get_unchecked(0),
            last_invoice_id: ids.get_unchecked(count - 1),
        }
        .publish(&env);
        Ok(ids)
    }

    /// Maximum rows allowed per `create_batch` call.
    pub fn max_rows(_env: Env) -> u32 {
        MAX_BATCH_ROWS
    }
}

//! Every way money comes in: quotes, discounts, late fees, the `W...` address
//! and the deposit box.

use crate::events::*;
use crate::settle::pay_or_hold;
use crate::store::*;
use crate::types::*;
use crate::*;

/// `amount * (10_000 - max_slippage_bps) / 10_000`, floored: the smallest
/// direct deposit accepted for a quote of `amount`.
pub(crate) fn slippage_floor(amount: i128, max_slippage_bps: u32) -> Result<i128, PaidmarkError> {
    let keep = 10_000u32
        .checked_sub(max_slippage_bps)
        .ok_or(PaidmarkError::MathOverflow)?;
    bps_share(amount, keep)
}

/// How much of a plain transfer of `available` to lock into `invoice`.
///
/// A payer who sent exactly the quote they were shown can fall a few stroops
/// short of the live quote after an FX tick. Such a deposit is still locked
/// when it is at least the slippage floor of both the live and the creation
/// quote. A deposit of at least `live` locks up to `max(live, quoted)`; the
/// rest is not locked and stays refundable. `keep_bps` is what an early
/// payment discount leaves of the amount.
pub(crate) fn direct_lock_amount(
    due: &Due,
    max_slippage_bps: u32,
    available: i128,
    keep_bps: u32,
) -> Result<i128, PaidmarkError> {
    let live = due.live.pay_amount_stroops;
    // The tolerance is for a rate that moved. Euros owed and paid in euros have none.
    let floor = if live == due.quoted {
        live
    } else {
        slippage_floor(live, max_slippage_bps)?.max(slippage_floor(due.quoted, max_slippage_bps)?)
    };
    if available <= 0 || available < bps_share(floor, keep_bps)? {
        return Err(PaidmarkError::AmountTooLow);
    }
    Ok(available.min(bps_share(live.max(due.quoted), keep_bps)?))
}

/// What a payment made now has to bring.
pub(crate) struct Due {
    /// Live quote of the amount due, late fee included.
    live: FxQuote,
    /// The creation quote with the same late fee.
    quoted: i128,
    /// What stays in the invoice of a payment made now: all of it, or the
    /// part an early payment discount leaves.
    keep_bps: u32,
}

/// Late fee of `invoice` at this moment, in the invoice currency.
pub(crate) fn late_bps(env: &Env, invoice: &Invoice) -> u32 {
    if invoice.dates.due_ts > 0 && env.ledger().timestamp() > invoice.dates.due_ts {
        invoice.dates.late_bps
    } else {
        0
    }
}

/// `amount` with the late fee, rounded down.
pub(crate) fn with_late_fee(amount: i128, late_bps: u32) -> Result<i128, PaidmarkError> {
    checked_add(amount, bps_share(amount, late_bps)?)
}

pub(crate) fn amount_due(env: &Env, invoice: &Invoice) -> Result<Due, PaidmarkError> {
    let late = late_bps(env, invoice);
    let early = env.ledger().timestamp() <= invoice.dates.early_until;
    Ok(Due {
        live: live_quote(
            env,
            invoice,
            with_late_fee(invoice.invoice_amount_e7, late)?,
        )?,
        quoted: with_late_fee(invoice.quoted_pay_amount_stroops, late)?,
        keep_bps: if early {
            TOTAL_BPS - invoice.dates.early_bps
        } else {
            TOTAL_BPS
        },
    })
}

pub(crate) fn validate_dates(
    dates: &DateTerms,
    now: u64,
    expiry_ts: u64,
) -> Result<(), PaidmarkError> {
    let inside = |ts: u64| ts > now && ts < expiry_ts;
    let early = if dates.early_until == 0 {
        dates.early_bps == 0
    } else {
        inside(dates.early_until)
            && (1..=MAX_DATE_BPS).contains(&dates.early_bps)
            && (dates.due_ts == 0 || dates.early_until <= dates.due_ts)
    };
    let late = if dates.due_ts == 0 {
        dates.late_bps == 0
    } else {
        inside(dates.due_ts) && dates.late_bps <= MAX_DATE_BPS
    };
    if early && late {
        Ok(())
    } else {
        Err(PaidmarkError::InvalidDateTerms)
    }
}

/// Returns the part of a payment the invoice does not keep: the early payment
/// discount and whatever was paid above the price. A payer who cannot receive
/// it finds it with `claim_held_share`.
pub(crate) fn return_rest(
    env: &Env,
    invoice: &Invoice,
    payer: &Address,
    rest: i128,
) -> Result<(), PaidmarkError> {
    if rest <= 0 {
        return Ok(());
    }
    let held = pay_or_hold(env, invoice, payer, rest)?;
    if held > 0 {
        add_tracked(env, &invoice.pay_token, held)?;
    }
    if invoice.discount_amount > 0 {
        publish_discount(env, invoice, payer);
    }
    let excess = checked_sub(rest, invoice.discount_amount)?;
    if excess > 0 {
        OverpaymentReturned {
            invoice_id: invoice.id,
            payer: payer.clone(),
            amount: excess,
        }
        .publish(env);
    }
    Ok(())
}

pub(crate) fn publish_discount(env: &Env, invoice: &Invoice, payer: &Address) {
    EarlyDiscountReturned {
        invoice_id: invoice.id,
        payer: payer.clone(),
        amount: invoice.discount_amount,
    }
    .publish(env);
}

/// `sha256(invoice id as 8 big-endian bytes || XDR of the payer ScVal)`.
pub(crate) fn deposit_box_salt(env: &Env, invoice_id: u64, payer: &Address) -> BytesN<32> {
    let mut preimage = Bytes::from_array(env, &invoice_id.to_be_bytes());
    preimage.append(&payer.to_xdr(env));
    env.crypto().sha256(&preimage).to_bytes()
}

pub(crate) fn deposit_box_address(env: &Env, invoice_id: u64, payer: &Address) -> Address {
    env.deployer()
        .with_current_contract(deposit_box_salt(env, invoice_id, payer))
        .deployed_address()
}

/// Client of the deposit box, deploying the box first if this is the first
/// time its money moves.
pub(crate) fn open_deposit_box<'a>(
    env: &Env,
    invoice_id: u64,
    payer: &Address,
) -> Result<DepositBoxClient<'a>, PaidmarkError> {
    let address = deposit_box_address(env, invoice_id, payer);
    if !address.exists() {
        env.deployer()
            .with_current_contract(deposit_box_salt(env, invoice_id, payer))
            .deploy_contract(
                ContractExecutable::Wasm(load_config(env)?.deposit_box_wasm),
                (env.current_contract_address(),),
            );
    }
    Ok(DepositBoxClient::new(env, &address))
}

/// Makes `symbol` the token of this invoice, if the invoice accepts it. The
/// token it replaces stays accepted.
pub(crate) fn choose_pay_token(
    env: &Env,
    invoice: &mut Invoice,
    symbol: &Symbol,
) -> Result<(), PaidmarkError> {
    if invoice.pay_symbol == *symbol {
        return Ok(());
    }
    let mut others = Vec::new(env);
    let mut chosen = None;
    for option in invoice.also_accepts.iter() {
        if option.symbol == *symbol {
            chosen = Some(option);
        } else {
            others.push_back(option);
        }
    }
    let chosen = chosen.ok_or(PaidmarkError::PayTokenNotAccepted)?;
    others.push_back(PayOption {
        symbol: invoice.pay_symbol.clone(),
        token: invoice.pay_token.clone(),
        quoted_pay_amount_stroops: invoice.quoted_pay_amount_stroops,
        quoted_fx_rate_e7: invoice.quoted_fx_rate_e7,
    });
    invoice.pay_symbol = chosen.symbol;
    invoice.pay_token = chosen.token;
    invoice.quoted_pay_amount_stroops = chosen.quoted_pay_amount_stroops;
    invoice.quoted_fx_rate_e7 = chosen.quoted_fx_rate_e7;
    invoice.also_accepts = others;
    Ok(())
}

/// Live quote from `paidmark-fx-guard`, with the guard's own error codes
/// propagated (for example `StaleOraclePrice`).
pub(crate) fn live_quote(
    env: &Env,
    invoice: &Invoice,
    amount_e7: i128,
) -> Result<FxQuote, PaidmarkError> {
    let cfg = load_config(env)?;
    quote(
        env,
        &cfg.fx_guard,
        &invoice.invoice_currency,
        amount_e7,
        &invoice.pay_symbol,
    )
}

pub(crate) fn quote(
    env: &Env,
    fx_guard: &Address,
    invoice_currency: &Symbol,
    amount_e7: i128,
    pay_symbol: &Symbol,
) -> Result<FxQuote, PaidmarkError> {
    match FxGuardClient::new(env, fx_guard).try_quote_settlement(
        invoice_currency,
        &amount_e7,
        pay_symbol,
    ) {
        Ok(Ok(q)) => Ok(q),
        Err(Ok(e)) => Err(e),
        _ => Err(PaidmarkError::OracleUnavailable),
    }
}

/// Shared checks before an invoice may be funded: `Draft`, not expired,
/// payer binding, accepted token, live slippage guard.
pub(crate) fn prepare_funding(
    env: &Env,
    invoice: &mut Invoice,
    payer: &Address,
    pay_symbol: &Symbol,
) -> Result<Due, PaidmarkError> {
    if invoice.status != InvoiceStatus::Draft {
        return Err(PaidmarkError::InvalidInvoiceState);
    }
    if env.ledger().timestamp() > invoice.expiry_ts {
        return Err(PaidmarkError::InvalidInvoiceState);
    }
    if invoice.arbiter.as_ref() == Some(payer) {
        return Err(PaidmarkError::Unauthorized);
    }
    match &invoice.payer {
        Some(bound) if bound != payer => return Err(PaidmarkError::Unauthorized),
        Some(_) => {}
        None => invoice.payer = Some(payer.clone()),
    }
    choose_pay_token(env, invoice, pay_symbol)?;
    let due = amount_due(env, invoice)?;
    if !within_slippage(
        due.quoted,
        due.live.pay_amount_stroops,
        invoice.max_slippage_bps,
    )? {
        return Err(PaidmarkError::SlippageExceeded);
    }
    Ok(due)
}

/// Locks `amount`; `discount` is what the payer gets back of the payment.
pub(crate) fn lock_funding(
    env: &Env,
    invoice: &mut Invoice,
    amount: i128,
    discount: i128,
    live: &FxQuote,
    method: FundingMethod,
) -> Result<(), PaidmarkError> {
    invoice.status = InvoiceStatus::Funded;
    invoice.funded_amount = amount;
    invoice.discount_amount = discount;
    invoice.late_fee_e7 = bps_share(invoice.invoice_amount_e7, late_bps(env, invoice))?;
    invoice.locked_pay_usd_e7 = usd_value_e7(amount, live.pay_usd_e7)?;
    invoice.locked_fx_rate_e7 = live.fx_rate_e7;
    invoice.funded_at = env.ledger().timestamp();
    invoice.funded_ledger = env.ledger().sequence();
    invoice.funding_method = method;
    add_tracked(env, &invoice.pay_token, amount)?;
    save_invoice(env, invoice);
    let mut stats = load_stats(env);
    stats.funded_invoices = stats.funded_invoices.saturating_add(1);
    stats.total_funded_usd_e7 = checked_add(stats.total_funded_usd_e7, invoice.locked_pay_usd_e7)?;
    if method == FundingMethod::DirectReconcile {
        stats.direct_reconciliations = stats.direct_reconciliations.saturating_add(1);
    }
    save_stats(env, &stats);
    Ok(())
}

#[contractimpl]
impl Escrow {
    /// Funds an invoice by paying its CAP-84 muxed address `W...`. The
    /// invoice id comes from the address itself, so no memo is needed.
    /// `pay_symbol` is any token the invoice accepts.
    ///
    /// The invoice locks what it costs. An early payment discount and anything
    /// paid above the price go back to `payer` in the same call.
    pub fn deposit_for_invoice(
        env: Env,
        payer: Address,
        to_muxed: MuxedAddress,
        amount: i128,
        pay_symbol: Symbol,
    ) -> Result<Invoice, PaidmarkError> {
        payer.require_auth();
        if to_muxed.address() != env.current_contract_address() {
            return Err(PaidmarkError::WrongContractAddress);
        }
        let invoice_id = to_muxed.id().ok_or(PaidmarkError::MissingInvoiceId)?;
        let mut invoice = load_invoice(&env, invoice_id)?;
        let due = prepare_funding(&env, &mut invoice, &payer, &pay_symbol)?;
        let full = due.live.pay_amount_stroops;
        if amount < bps_share(full, due.keep_bps)? {
            return Err(PaidmarkError::AmountTooLow);
        }
        let price = full.max(due.quoted);
        let lock = amount.min(bps_share(price, due.keep_bps)?);
        let discount = checked_sub(amount.min(price), lock)?;
        token::Client::new(&env, &invoice.pay_token).transfer(&payer, &to_muxed, &amount);
        lock_funding(
            &env,
            &mut invoice,
            lock,
            discount,
            &due.live,
            FundingMethod::MuxedDeposit,
        )?;
        return_rest(&env, &invoice, &payer, checked_sub(amount, lock)?)?;
        InvoiceFunded {
            invoice_id,
            payer,
            amount: lock,
            locked_pay_usd_e7: invoice.locked_pay_usd_e7,
        }
        .publish(&env);
        Ok(invoice)
    }

    /// Locks a plain token transfer that was sent straight to the invoice's
    /// `W...` address (for example from an exchange or an external wallet)
    /// into the invoice.
    ///
    /// Arbiter-only. A contract cannot read the muxed id or the sender of a
    /// past SAC transfer; it only sees the pooled escrow balance. Any
    /// permissionless path therefore lets someone point another invoice
    /// (for example one bound to themselves) at a victim's deposit and then
    /// cancel it to receive the "refund". The arbiter checks the CAP-67
    /// `transfer` event off chain (`from == payer`, `to == escrow`,
    /// `to_muxed_id == invoice_id`, `amount >= live quote`) and passes that
    /// transaction's 32-byte hash as `tx_ref`. Each `tx_ref` can be
    /// reconciled once (`TxAlreadyReconciled`).
    ///
    /// The locked amount follows `direct_lock_amount`; any excess stays
    /// unallocated for `refund_unallocated_deposit`. `fund_from_box` does the
    /// same job without a trusted party.
    pub fn reconcile_direct_muxed_deposit(
        env: Env,
        invoice_id: u64,
        payer: Address,
        pay_symbol: Symbol,
        tx_ref: BytesN<32>,
    ) -> Result<Invoice, PaidmarkError> {
        let cfg = load_config(&env)?;
        cfg.arbiter.require_auth();
        let tx_key = DataKey::ReconciledTx(tx_ref.clone());
        if env.storage().persistent().has(&tx_key) {
            return Err(PaidmarkError::TxAlreadyReconciled);
        }
        let mut invoice = load_invoice(&env, invoice_id)?;
        let due = prepare_funding(&env, &mut invoice, &payer, &pay_symbol)?;
        // The balance is shared by every plain transfer, so the discount comes
        // only out of a payment that covers the whole amount.
        let unallocated = unallocated_balance(&env, &invoice.pay_token)?;
        let paid = direct_lock_amount(&due, invoice.max_slippage_bps, unallocated, TOTAL_BPS)?;
        let lock = bps_share(paid, due.keep_bps)?;
        lock_funding(
            &env,
            &mut invoice,
            lock,
            checked_sub(paid, lock)?,
            &due.live,
            FundingMethod::DirectReconcile,
        )?;
        return_rest(&env, &invoice, &payer, invoice.discount_amount)?;
        env.storage().persistent().set(&tx_key, &invoice_id);
        paidmark_types::ttl::bump_persistent(&env, &tx_key);
        InvoiceDirectDepositReconciled {
            invoice_id,
            payer,
            amount: lock,
            locked_pay_usd_e7: invoice.locked_pay_usd_e7,
            tx_ref,
        }
        .publish(&env);
        Ok(invoice)
    }

    /// The deposit address of `invoice_id` for `payer`. A plain transfer of
    /// any accepted token to it, from any wallet, pays this invoice on
    /// behalf of `payer`: the address is derived from both, so no memo, no
    /// muxed id and no trusted reconciler is needed. The address can receive
    /// tokens before anything is deployed there.
    ///
    /// Fails for an unknown invoice and for a payer the invoice is not bound
    /// to, so nobody is shown an address that could not fund it.
    pub fn deposit_box(
        env: Env,
        invoice_id: u64,
        payer: Address,
    ) -> Result<Address, PaidmarkError> {
        let invoice = load_invoice(&env, invoice_id)?;
        match &invoice.payer {
            Some(bound) if *bound != payer => Err(PaidmarkError::Unauthorized),
            _ => Ok(deposit_box_address(&env, invoice_id, &payer)),
        }
    }

    /// Permissionless: locks what `payer`'s deposit box for this invoice
    /// holds into the invoice, with the same state, expiry, payer binding,
    /// oracle and slippage checks as every other payment.
    ///
    /// Nobody can redirect the money by calling this: the box is derived
    /// from the invoice and the payer, so its balance can only fund that
    /// invoice, and every refund of the invoice goes to that payer. The
    /// amount follows `direct_lock_amount`. What is left, an early payment
    /// discount or an overpayment, goes back to `payer` in the same call; if
    /// they cannot receive it, it stays in the box for `refund_box`.
    pub fn fund_from_box(
        env: Env,
        invoice_id: u64,
        payer: Address,
        pay_symbol: Symbol,
    ) -> Result<Invoice, PaidmarkError> {
        let mut invoice = load_invoice(&env, invoice_id)?;
        let due = prepare_funding(&env, &mut invoice, &payer, &pay_symbol)?;
        let deposit_box = deposit_box_address(&env, invoice_id, &payer);
        let held = token::Client::new(&env, &invoice.pay_token).balance(&deposit_box);
        let lock = direct_lock_amount(&due, invoice.max_slippage_bps, held, due.keep_bps)?;
        let rest = checked_sub(held, lock)?;
        let full = due.live.pay_amount_stroops.max(due.quoted);
        let opened = open_deposit_box(&env, invoice_id, &payer)?;
        opened.pay(
            &invoice.pay_token,
            MuxedAddress::from(env.current_contract_address()),
            &lock,
        );
        let returned = rest > 0
            && matches!(
                opened.try_pay(&invoice.pay_token, MuxedAddress::from(&payer), &rest),
                Ok(Ok(()))
            );
        // Only a discount that reached the payer is written on the invoice.
        let discount = if returned {
            checked_sub(held.min(full), lock)?
        } else {
            0
        };
        lock_funding(
            &env,
            &mut invoice,
            lock,
            discount,
            &due.live,
            FundingMethod::DepositBox,
        )?;
        if discount > 0 {
            publish_discount(&env, &invoice, &payer);
        }
        if returned && rest > discount {
            DepositBoxRefunded {
                invoice_id,
                payer: payer.clone(),
                token: invoice.pay_token.clone(),
                amount: rest - discount,
            }
            .publish(&env);
        }
        DepositBoxFunded {
            invoice_id,
            payer,
            deposit_box,
            amount: lock,
            locked_pay_usd_e7: invoice.locked_pay_usd_e7,
        }
        .publish(&env);
        Ok(invoice)
    }

    /// Returns everything `payer`'s deposit box holds of `token` to `payer`.
    ///
    /// Permissionless when the money cannot fund the invoice any more: the
    /// invoice is no longer a payable `Draft`, or does not accept `token`. While the invoice is still payable only `payer` can
    /// take the money back, so nobody can stop a payment that is under way.
    pub fn refund_box(
        env: Env,
        invoice_id: u64,
        payer: Address,
        token: Address,
    ) -> Result<i128, PaidmarkError> {
        let invoice = load_invoice(&env, invoice_id)?;
        let payable = invoice.status == InvoiceStatus::Draft
            && env.ledger().timestamp() <= invoice.expiry_ts
            && (token == invoice.pay_token
                || invoice.also_accepts.iter().any(|o| o.token == token));
        if payable {
            payer.require_auth();
        }
        let deposit_box = deposit_box_address(&env, invoice_id, &payer);
        let amount = token::Client::new(&env, &token).balance(&deposit_box);
        if amount <= 0 {
            return Err(PaidmarkError::AmountTooLow);
        }
        open_deposit_box(&env, invoice_id, &payer)?.pay(
            &token,
            MuxedAddress::from(&payer),
            &amount,
        );
        DepositBoxRefunded {
            invoice_id,
            payer,
            token,
            amount,
        }
        .publish(&env);
        Ok(amount)
    }

    /// Arbiter-only: returns a deposit that is not part of any invoice to the
    /// sender the arbiter verified off chain (for example a direct `W...`
    /// transfer that could not be reconciled after a large FX move or after
    /// expiry, or the excess of an overpayment).
    ///
    /// `amount` must be positive and at most the unallocated balance
    /// `balance(token) - tracked_balance(token)`, so funded invoices are
    /// never touched (`InsufficientUnallocated`). `tx_ref` is the 32-byte
    /// hash of the transfer being refunded; it is single use and shares the
    /// `ReconciledTx` registry with `reconcile_direct_muxed_deposit`, so a
    /// refunded transfer can never fund an invoice and the other way round
    /// (`TxAlreadyReconciled`).
    pub fn refund_unallocated_deposit(
        env: Env,
        token: Address,
        recipient: Address,
        amount: i128,
        tx_ref: BytesN<32>,
    ) -> Result<i128, PaidmarkError> {
        let cfg = load_config(&env)?;
        cfg.arbiter.require_auth();
        if amount <= 0 {
            return Err(PaidmarkError::AmountTooLow);
        }
        let tx_key = DataKey::ReconciledTx(tx_ref.clone());
        if env.storage().persistent().has(&tx_key) {
            return Err(PaidmarkError::TxAlreadyReconciled);
        }
        if amount > unallocated_balance(&env, &token)? {
            return Err(PaidmarkError::InsufficientUnallocated);
        }
        env.storage().persistent().set(&tx_key, &REFUNDED_TX_MARKER);
        paidmark_types::ttl::bump_persistent(&env, &tx_key);
        token::Client::new(&env, &token).transfer(
            &env.current_contract_address(),
            MuxedAddress::from(&recipient),
            &amount,
        );
        UnallocatedDepositRefunded {
            token,
            recipient,
            amount,
            tx_ref,
        }
        .publish(&env);
        Ok(amount)
    }

    /// Creator-only, for a `Draft` invoice that has not expired: replaces
    /// the creation quote of every accepted token with the live quote, so a
    /// long-lived invoice stays payable after a token moved beyond
    /// `max_slippage_bps`. Returns the quote of the first token.
    pub fn requote_invoice(env: Env, invoice_id: u64) -> Result<FxQuote, PaidmarkError> {
        let mut invoice = load_invoice(&env, invoice_id)?;
        invoice.creator.require_auth();
        if invoice.status != InvoiceStatus::Draft {
            return Err(PaidmarkError::InvalidInvoiceState);
        }
        if env.ledger().timestamp() > invoice.expiry_ts {
            return Err(PaidmarkError::InvalidInvoiceState);
        }
        let live = live_quote(&env, &invoice, invoice.invoice_amount_e7)?;
        let previous = invoice.quoted_pay_amount_stroops;
        invoice.quoted_pay_amount_stroops = live.pay_amount_stroops;
        invoice.quoted_fx_rate_e7 = live.fx_rate_e7;
        let fx_guard = load_config(&env)?.fx_guard;
        for i in 0..invoice.also_accepts.len() {
            let mut option = invoice.also_accepts.get_unchecked(i);
            let q = quote(
                &env,
                &fx_guard,
                &invoice.invoice_currency,
                invoice.invoice_amount_e7,
                &option.symbol,
            )?;
            option.quoted_pay_amount_stroops = q.pay_amount_stroops;
            option.quoted_fx_rate_e7 = q.fx_rate_e7;
            invoice.also_accepts.set(i, option);
        }
        save_invoice(&env, &invoice);
        InvoiceRequoted {
            invoice_id,
            previous_pay_amount_stroops: previous,
            quoted_pay_amount_stroops: live.pay_amount_stroops,
            quoted_fx_rate_e7: live.fx_rate_e7,
        }
        .publish(&env);
        Ok(live)
    }

    /// Escrow balance of `token` that belongs to no invoice
    /// (`balance - tracked_balance`).
    pub fn unallocated_balance(env: Env, token: Address) -> Result<i128, PaidmarkError> {
        unallocated_balance(&env, &token)
    }

    /// The invoice a direct-transfer `tx_ref` was reconciled into, if any.
    /// `Some(REFUNDED_TX_MARKER)` (0) marks a transfer refunded by
    /// `refund_unallocated_deposit`.
    pub fn get_reconciled_tx(env: Env, tx_ref: BytesN<32>) -> Option<u64> {
        env.storage()
            .persistent()
            .get(&DataKey::ReconciledTx(tx_ref))
    }

    /// What `invoice_id` costs now in a token it accepts: the live quote,
    /// with the late fee once the due date has passed.
    pub fn quote_invoice(
        env: Env,
        invoice_id: u64,
        pay_symbol: Symbol,
    ) -> Result<FxQuote, PaidmarkError> {
        let mut invoice = load_invoice(&env, invoice_id)?;
        choose_pay_token(&env, &mut invoice, &pay_symbol)?;
        Ok(amount_due(&env, &invoice)?.live)
    }
}

extern crate std;

use paidmark_deposit_box::DepositBox;
use paidmark_escrow::{Escrow, EscrowClient};
use paidmark_fx_guard::{FxConfig, FxGuard};
use paidmark_passkey_account::{PasskeyAccount, PasskeyAccountClient};
use paidmark_types::test_support::{
    price14, price8, MockChainlink, MockChainlinkClient, MockRedStone, MockRedStoneClient,
    MockReflector, MockReflectorClient, SoftPasskey,
};
use paidmark_types::{AccountRules, MilestoneSpec, SplitRule};
use soroban_sdk::{
    symbol_short,
    testutils::{Address as _, EnvTestConfig, Ledger},
    vec,
    xdr::{
        HashIdPreimage, HashIdPreimageSorobanAuthorization, InvokeContractArgs, Limits, ScAddress,
        ScVal, SorobanAddressCredentials, SorobanAuthorizationEntry, SorobanAuthorizedFunction,
        SorobanAuthorizedInvocation, SorobanCredentials, StringM, VecM, WriteXdr,
    },
    Address, Bytes, Env, IntoVal, String, TryFromVal, Val, Vec,
};

use crate::{
    BatchError, BatchInvoiceInput, DateTerms, DisputeTerms, PaidmarkBatch, PaidmarkBatchClient,
    MAX_BATCH_ROWS,
};

const NOW: u64 = 1_800_000_000;
const DAY: u64 = 86_400;

struct Setup {
    env: Env,
    escrow_id: Address,
    escrow: EscrowClient<'static>,
    batch_id: Address,
    batch: PaidmarkBatchClient<'static>,
    usdc: Address,
    tax: Address,
}

impl Setup {
    fn new() -> Self {
        let env = Env::new_with_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        env.ledger().set_timestamp(NOW);
        let oracle_id = env.register(MockReflector, ());
        let oracle = MockReflectorClient::new(&env, &oracle_id);
        oracle.set_price(&symbol_short!("USDC"), &price14(10_000), &NOW);
        oracle.set_price(&symbol_short!("XLM"), &price14(3_000), &NOW);
        let fiat_id = env.register(MockReflector, ());
        MockReflectorClient::new(&env, &fiat_id).set_price(
            &symbol_short!("EUR"),
            &price14(10_700),
            &NOW,
        );
        let redstone_id = env.register(MockRedStone, ());
        let redstone = MockRedStoneClient::new(&env, &redstone_id);
        redstone.set_price(&String::from_str(&env, "XLM"), &price8(3_000), &NOW);
        redstone.set_price(&String::from_str(&env, "USDC"), &price8(10_000), &NOW);
        let chainlink_id = env.register(MockChainlink, ());
        MockChainlinkClient::new(&env, &chainlink_id).set_eurc(&(price8(10_700) as i128), &NOW);

        let admin = Address::generate(&env);
        let arbiter = Address::generate(&env);
        let guard = env.register(
            FxGuard,
            (FxConfig {
                admin: admin.clone(),
                crypto_oracle: oracle_id,
                fiat_oracle: fiat_id,
                secondary_oracle: redstone_id,
                eur_secondary_oracle: chainlink_id,
                max_staleness_secs: 900,
                fiat_max_staleness_secs: 3_600,
                secondary_max_staleness_secs: 43_200,
                eur_secondary_window_secs: 90_000,
                depeg_tolerance_bps: 200,
                max_deviation_bps: 200,
            },),
        );
        let box_wasm = env.upload(DepositBox);
        let escrow_id = env.register(Escrow, (admin.clone(), guard, arbiter, box_wasm));
        let escrow = EscrowClient::new(&env, &escrow_id);
        let usdc = env
            .register_stellar_asset_contract_v2(Address::generate(&env))
            .address();
        env.mock_all_auths();
        escrow.set_pay_token(&symbol_short!("USDC"), &usdc);
        env.set_auths(&[]);

        let batch_id = env.register(PaidmarkBatch, ());
        let batch = PaidmarkBatchClient::new(&env, &batch_id);
        let tax = Address::generate(&env);
        Self {
            env,
            escrow_id,
            escrow,
            batch_id,
            batch,
            usdc,
            tax,
        }
    }

    fn row(&self, idx: u32, amount_e7: i128) -> BatchInvoiceInput {
        let recipient = Address::generate(&self.env);
        BatchInvoiceInput {
            payer: None,
            reference: String::from_str(&self.env, &std::format!("Payroll #{idx}")),
            invoice_currency: symbol_short!("EUR"),
            invoice_amount_e7: amount_e7,
            pay_token: self.usdc.clone(),
            pay_symbol: symbol_short!("USDC"),
            also_accepts: vec![&self.env],
            max_slippage_bps: 150,
            expiry_ts: NOW + 30 * DAY,
            milestones: vec![
                &self.env,
                MilestoneSpec {
                    label: String::from_str(&self.env, "Delivery"),
                    bps: 10_000,
                },
            ],
            splits: vec![
                &self.env,
                SplitRule {
                    recipient,
                    bps: 8_000,
                },
                SplitRule {
                    recipient: self.tax.clone(),
                    bps: 2_000,
                },
            ],
            terms: DisputeTerms {
                arbiter: None,
                decision_secs: 14 * DAY,
                undecided_bps: 5_000,
            },
            dates: DateTerms {
                early_until: 0,
                early_bps: 0,
                due_ts: 0,
                late_bps: 0,
            },
            document: None,
        }
    }
}

fn to_scval<T: IntoVal<Env, Val>>(env: &Env, v: T) -> ScVal {
    ScVal::try_from_val(env, &v.into_val(env)).unwrap()
}

#[allow(clippy::too_many_arguments)]
fn sign_batch_with_passkey(
    env: &Env,
    passkey_account: &Address,
    soft: &SoftPasskey,
    batch_id: &Address,
    escrow_id: &Address,
    rows: &Vec<BatchInvoiceInput>,
    nonce: i64,
    expiration_ledger: u32,
) -> SorobanAuthorizationEntry {
    let mut subs: std::vec::Vec<SorobanAuthorizedInvocation> = std::vec::Vec::new();
    for r in rows.iter() {
        let escrow_args: VecM<ScVal> = std::vec![
            to_scval(env, passkey_account),
            to_scval(env, r.payer),
            to_scval(env, r.reference),
            to_scval(env, r.invoice_currency),
            to_scval(env, r.invoice_amount_e7),
            to_scval(env, r.pay_token),
            to_scval(env, r.pay_symbol),
            to_scval(env, r.also_accepts),
            to_scval(env, r.max_slippage_bps),
            to_scval(env, r.expiry_ts),
            to_scval(env, r.milestones),
            to_scval(env, r.splits),
            to_scval(env, r.terms),
            to_scval(env, r.dates),
            to_scval(env, r.document),
        ]
        .try_into()
        .unwrap();
        subs.push(SorobanAuthorizedInvocation {
            function: SorobanAuthorizedFunction::ContractFn(InvokeContractArgs {
                contract_address: ScAddress::from(escrow_id),
                function_name: StringM::try_from("create_invoice").unwrap().into(),
                args: escrow_args,
            }),
            sub_invocations: VecM::default(),
        });
    }

    let root_args: VecM<ScVal> = std::vec![
        to_scval(env, escrow_id),
        to_scval(env, passkey_account),
        to_scval(env, rows.clone()),
    ]
    .try_into()
    .unwrap();

    let root_invocation = SorobanAuthorizedInvocation {
        function: SorobanAuthorizedFunction::ContractFn(InvokeContractArgs {
            contract_address: ScAddress::from(batch_id),
            function_name: StringM::try_from("create_batch").unwrap().into(),
            args: root_args,
        }),
        sub_invocations: subs.try_into().unwrap(),
    };

    let preimage = HashIdPreimage::SorobanAuthorization(HashIdPreimageSorobanAuthorization {
        network_id: env.ledger().network_id().to_array().into(),
        nonce,
        signature_expiration_ledger: expiration_ledger,
        invocation: root_invocation.clone(),
    });
    let preimage_bytes = preimage.to_xdr(Limits::none()).unwrap();
    let payload_hash = env
        .crypto()
        .sha256(&Bytes::from_slice(env, &preimage_bytes))
        .to_bytes();
    let sig = soft.sign(env, &payload_hash.to_array());

    SorobanAuthorizationEntry {
        credentials: SorobanCredentials::Address(SorobanAddressCredentials {
            address: ScAddress::from(passkey_account),
            nonce,
            signature_expiration_ledger: expiration_ledger,
            signature: to_scval(env, sig),
        }),
        root_invocation,
    }
}

#[test]
fn one_passkey_signature_creates_entire_payroll_batch() {
    let s = Setup::new();
    let soft = SoftPasskey::from_seed(7);
    let account_id = s.env.register(
        PasskeyAccount,
        (
            Bytes::from_slice(&s.env, b"studio-cred-1"),
            soft.public_key(&s.env),
            AccountRules {
                guardian: None,
                recovery_delay_secs: 0,
                rp_id_hash: None,
                require_verification: false,
            },
        ),
    );
    let account = PasskeyAccountClient::new(&s.env, &account_id);

    let mut rows = Vec::new(&s.env);
    rows.push_back(s.row(1, 100_000_000));
    rows.push_back(s.row(2, 80_000_000));
    rows.push_back(s.row(3, 60_000_000));

    let auth = sign_batch_with_passkey(
        &s.env,
        &account_id,
        &soft,
        &s.batch_id,
        &s.escrow_id,
        &rows,
        101,
        10_000,
    );
    s.env.set_auths(&[auth]);

    let ids = s.batch.create_batch(&s.escrow_id, &account_id, &rows);
    assert_eq!(ids.len(), 3);
    assert_eq!(ids.get_unchecked(0), 1001);
    assert_eq!(ids.get_unchecked(1), 1002);
    assert_eq!(ids.get_unchecked(2), 1003);
    assert_eq!(
        account.get_signer().auth_count,
        1,
        "entire batch must require exactly one passkey signature"
    );
    for id in ids.iter() {
        let inv = s.escrow.get_invoice(&id);
        assert_eq!(inv.creator, account_id);
    }
}

#[test]
fn failed_row_reverts_entire_batch_atomically() {
    let s = Setup::new();
    let creator = Address::generate(&s.env);
    s.env.mock_all_auths();

    let mut rows = Vec::new(&s.env);
    rows.push_back(s.row(1, 100_000_000));
    rows.push_back(s.row(2, 80_000_000));
    // Row 3 has amount 0 -> escrow.create_invoice returns AmountTooLow and reverts all rows.
    rows.push_back(s.row(3, 0));

    assert!(s
        .batch
        .try_create_batch(&s.escrow_id, &creator, &rows)
        .is_err());
    assert_eq!(
        s.escrow.list_invoice_ids(&0, &50).len(),
        0,
        "no partial invoices may survive a failed batch"
    );
}

#[test]
fn empty_and_oversized_batches_are_rejected() {
    let s = Setup::new();
    let creator = Address::generate(&s.env);
    s.env.mock_all_auths();

    let empty: Vec<BatchInvoiceInput> = Vec::new(&s.env);
    assert_eq!(
        s.batch.try_create_batch(&s.escrow_id, &creator, &empty),
        Err(Ok(BatchError::EmptyBatch))
    );

    let mut too_many = Vec::new(&s.env);
    for i in 0..=MAX_BATCH_ROWS {
        too_many.push_back(s.row(i, 50_000_000));
    }
    assert_eq!(
        s.batch.try_create_batch(&s.escrow_id, &creator, &too_many),
        Err(Ok(BatchError::BatchTooLarge))
    );
}

#[test]
fn measure_max_rows_budget_for_one_soroban_transaction() {
    // Soroban per-tx limits: 100,000,000 CPU, 41,943,040 B RAM, 40 write entries, 71,680 B tx XDR.
    const TX_CPU_LIMIT: u64 = 100_000_000;
    const TX_MEM_LIMIT: u64 = 41_943_040;
    const TX_WRITE_LIMIT: u32 = 40;
    const TX_XDR_LIMIT: usize = 71_680;

    for n in [1u32, 5, 10, 20, MAX_BATCH_ROWS] {
        let s = Setup::new();
        let soft = SoftPasskey::from_seed(11);
        let account_id = s.env.register(
            PasskeyAccount,
            (
                Bytes::from_slice(&s.env, b"studio-budget"),
                soft.public_key(&s.env),
                AccountRules {
                    guardian: None,
                    recovery_delay_secs: 0,
                    rp_id_hash: None,
                    require_verification: false,
                },
            ),
        );
        let mut rows = Vec::new(&s.env);
        for i in 0..n {
            rows.push_back(s.row(i, 50_000_000));
        }
        let auth = sign_batch_with_passkey(
            &s.env,
            &account_id,
            &soft,
            &s.batch_id,
            &s.escrow_id,
            &rows,
            200 + n as i64,
            10_000,
        );
        let auth_xdr_bytes = auth.to_xdr(Limits::none()).unwrap().len();
        s.env.set_auths(&[auth]);
        s.env.cost_estimate().budget().reset_unlimited();
        let ids = s.batch.create_batch(&s.escrow_id, &account_id, &rows);
        let cpu = s.env.cost_estimate().budget().cpu_instruction_cost();
        let mem = s.env.cost_estimate().budget().memory_bytes_cost();
        // Fixed write entries (passkey account instance + escrow instance) + 1 persistent Invoice(id) per row.
        let write_entries = 2 + n;
        std::println!(
            "BATCH_BUDGET rows={} cpu={} ({:.1}%) mem={} ({:.1}%) writes={}/{} auth_xdr={}B ({:.1}%)",
            n,
            cpu,
            (cpu as f64 / TX_CPU_LIMIT as f64) * 100.0,
            mem,
            (mem as f64 / TX_MEM_LIMIT as f64) * 100.0,
            write_entries,
            TX_WRITE_LIMIT,
            auth_xdr_bytes,
            (auth_xdr_bytes as f64 / TX_XDR_LIMIT as f64) * 100.0
        );
        assert_eq!(ids.len(), n);
        assert!(cpu < TX_CPU_LIMIT, "rows={} exceeded 100M CPU ({})", n, cpu);
        assert!(mem < TX_MEM_LIMIT, "rows={} exceeded 40MB RAM ({})", n, mem);
        assert!(
            write_entries <= TX_WRITE_LIMIT,
            "rows={} exceeded 40 write entries",
            n
        );
        assert!(
            auth_xdr_bytes < TX_XDR_LIMIT,
            "rows={} exceeded 71KB tx XDR",
            n
        );
    }
}

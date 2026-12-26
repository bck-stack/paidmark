//! Stateful property tests for `paidmark-escrow`.
//!
//! Runs >= 10,000 randomized contract operations from a fixed deterministic seed
//! across invoice creation, funding, out-of-order milestone releases, agreed
//! splits, disputes, refunds, and cancellations. Checks two core invariants
//! after every step:
//! 1. `tracked_balance(token)` equals the exact sum of open locked invoice
//!    balances (`funded - released - refunded`) plus held shares, and never
//!    exceeds the real token balance held by the escrow.
//! 2. Once an invoice closes (`Completed` or `Refunded`), total payouts plus
//!    refunds equal `funded_amount` with 0 stroops of dust left behind.

use paidmark_deposit_box::DepositBox;
use paidmark_escrow::{
    DateTerms, DisputeTerms, Escrow, EscrowClient, InvoiceStatus,
};
use paidmark_fx_guard::{FxConfig, FxGuard};
use paidmark_types::test_support::{
    price14, price8, MockChainlink, MockChainlinkClient, MockRedStone, MockRedStoneClient,
    MockReflector, MockReflectorClient,
};
use paidmark_types::{MilestoneSpec, SplitRule};
use proptest::prelude::*;
use proptest::test_runner::{Config, RngSeed, TestRunner};
use soroban_sdk::{
    symbol_short,
    testutils::{Address as _, EnvTestConfig, Ledger, MuxedAddress as _},
    token::{StellarAssetClient, TokenClient},
    vec, Address, BytesN, Env, MuxedAddress, String,
};

const START_TS: u64 = 1_800_000_000;
const DAY: u64 = 86_400;
const CASES: u32 = 25;
const STEPS_PER_CASE: usize = 420; // 25 * 420 = 10,500 steps (>= 10,000)

#[derive(Clone, Debug)]
enum Op {
    Create {
        amount_e7: i128,
        milestone_kind: u8,
        split_kind: u8,
        lifetime_days: u64,
    },
    Fund {
        slot: usize,
        overpay_stroops: i128,
    },
    Release {
        slot: usize,
        milestone_pick: u8,
    },
    Deliver {
        slot: usize,
        milestone_pick: u8,
    },
    Dispute {
        slot: usize,
        milestone_pick: u8,
    },
    AgreeSplit {
        slot: usize,
        milestone_pick: u8,
        contractor_bps: u32,
    },
    RefundExpired {
        slot: usize,
    },
    Cancel {
        slot: usize,
    },
    AdvanceTime {
        secs: u64,
    },
}

fn op_strategy() -> impl Strategy<Value = Op> {
    prop_oneof![
        3 => (10_000_000i128..=500_000_000i128, 0u8..4u8, 0u8..4u8, 1u64..=14u64).prop_map(
            |(amount_e7, milestone_kind, split_kind, lifetime_days)| Op::Create {
                amount_e7,
                milestone_kind,
                split_kind,
                lifetime_days,
            }
        ),
        3 => (0usize..8usize, 0i128..=50_000i128).prop_map(|(slot, overpay_stroops)| Op::Fund {
            slot,
            overpay_stroops,
        }),
        4 => (0usize..8usize, 0u8..4u8).prop_map(|(slot, milestone_pick)| Op::Release {
            slot,
            milestone_pick,
        }),
        2 => (0usize..8usize, 0u8..4u8).prop_map(|(slot, milestone_pick)| Op::Deliver {
            slot,
            milestone_pick,
        }),
        1 => (0usize..8usize, 0u8..4u8).prop_map(|(slot, milestone_pick)| Op::Dispute {
            slot,
            milestone_pick,
        }),
        2 => (0usize..8usize, 0u8..4u8, 0u32..=10_000u32).prop_map(
            |(slot, milestone_pick, contractor_bps)| Op::AgreeSplit {
                slot,
                milestone_pick,
                contractor_bps,
            }
        ),
        2 => (0usize..8usize).prop_map(|slot| Op::RefundExpired { slot }),
        1 => (0usize..8usize).prop_map(|slot| Op::Cancel { slot }),
        2 => (60u64..=4 * DAY).prop_map(|secs| Op::AdvanceTime { secs }),
    ]
}

fn milestones_for(env: &Env, kind: u8) -> soroban_sdk::Vec<MilestoneSpec> {
    let mk = |bps: u32, label: &str| MilestoneSpec {
        label: String::from_str(env, label),
        bps,
    };
    match kind % 4 {
        0 => vec![env, mk(10_000, "full")],
        1 => vec![env, mk(3_333, "m1"), mk(3_333, "m2"), mk(3_334, "m3")],
        2 => vec![env, mk(2_501, "m1"), mk(2_499, "m2"), mk(1_777, "m3"), mk(3_223, "m4")],
        _ => vec![env, mk(4_001, "m1"), mk(5_999, "m2")],
    }
}

fn splits_for(
    env: &Env,
    kind: u8,
    contractor: &Address,
    tax: &Address,
    ops: &Address,
) -> soroban_sdk::Vec<SplitRule> {
    let mk = |recipient: &Address, bps: u32| SplitRule {
        recipient: recipient.clone(),
        bps,
    };
    match kind % 4 {
        0 => vec![env, mk(contractor, 10_000)],
        1 => vec![env, mk(contractor, 6_667), mk(tax, 3_333)],
        2 => vec![
            env,
            mk(contractor, 3_333),
            mk(tax, 3_333),
            mk(ops, 3_334),
        ],
        _ => vec![
            env,
            mk(contractor, 5_101),
            mk(tax, 2_899),
            mk(ops, 2_000),
        ],
    }
}

#[test]
fn stateful_escrow_tracked_balance_and_zero_dust_invariants() {
    let config = Config {
        cases: CASES,
        rng_seed: RngSeed::Fixed(0x5041_4944_4D41_0002),
        failure_persistence: None,
        ..Config::default()
    };
    let mut runner = TestRunner::new(config);
    let strategy = proptest::collection::vec(op_strategy(), STEPS_PER_CASE);
    let total_steps = std::sync::atomic::AtomicUsize::new(0);

    runner
        .run(&strategy, |ops| {
            let env = Env::new_with_config(EnvTestConfig {
                capture_snapshot_at_drop: false,
            });
            env.mock_all_auths();
            let mut now = START_TS;
            env.ledger().set_timestamp(now);

            let oracle_id = env.register(MockReflector, ());
            let oracle = MockReflectorClient::new(&env, &oracle_id);
            let fiat_id = env.register(MockReflector, ());
            let fiat = MockReflectorClient::new(&env, &fiat_id);
            let redstone_id = env.register(MockRedStone, ());
            let redstone = MockRedStoneClient::new(&env, &redstone_id);
            let chainlink_id = env.register(MockChainlink, ());
            let chainlink = MockChainlinkClient::new(&env, &chainlink_id);

            let sync_oracles = |ts: u64| {
                oracle.set_price(&symbol_short!("USDC"), &price14(10_000), &ts);
                oracle.set_price(&symbol_short!("XLM"), &price14(3_000), &ts);
                fiat.set_price(&symbol_short!("EUR"), &price14(10_700), &ts);
                redstone.set_price(&String::from_str(&env, "XLM"), &price8(3_000), &ts);
                redstone.set_price(&String::from_str(&env, "USDC"), &price8(10_000), &ts);
                chainlink.set_eurc(&(price8(10_700) as i128), &ts);
            };
            let mut last_oracle_sync = now;
            sync_oracles(now);
            let mut ensure_fresh_oracles = |ts: u64| {
                if ts.saturating_sub(last_oracle_sync) >= 600 {
                    sync_oracles(ts);
                    last_oracle_sync = ts;
                }
            };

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
            let escrow_id = env.register(Escrow, (admin, guard, arbiter.clone(), box_wasm));
            let escrow = EscrowClient::new(&env, &escrow_id);

            let xlm = env
                .register_stellar_asset_contract_v2(Address::generate(&env))
                .address();
            escrow.set_pay_token(&symbol_short!("XLM"), &xlm);

            let creator = Address::generate(&env);
            let payer = Address::generate(&env);
            let contractor = Address::generate(&env);
            let tax = Address::generate(&env);
            let ops_addr = Address::generate(&env);

            let initial_mint: i128 = 10_000_000_000_000;
            StellarAssetClient::new(&env, &xlm).mint(&payer, &initial_mint);
            let xlm_token = TokenClient::new(&env, &xlm);

            let mut invoice_ids: std::vec::Vec<u64> = std::vec::Vec::new();
            let mut open_remaining: std::collections::BTreeMap<u64, i128> =
                std::collections::BTreeMap::new();
            let mut open_sum: i128 = 0;

            for op in ops {
                total_steps.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                let mut touched_id: Option<u64> = None;
                match op {
                    Op::Create {
                        amount_e7,
                        milestone_kind,
                        split_kind,
                        lifetime_days,
                    } => {
                        if invoice_ids.len() < 16 {
                            ensure_fresh_oracles(now);
                            let ms = milestones_for(&env, milestone_kind);
                            let sp = splits_for(&env, split_kind, &contractor, &tax, &ops_addr);
                            let terms = DisputeTerms {
                                arbiter: Some(arbiter.clone()),
                                decision_secs: 14 * DAY,
                                undecided_bps: 5_000,
                            };
                            let dates = DateTerms {
                                early_until: 0,
                                early_bps: 0,
                                due_ts: 0,
                                late_bps: 0,
                            };
                            if let Ok(Ok(id)) = escrow.try_create_invoice(
                                &creator,
                                &Some(payer.clone()),
                                &String::from_str(&env, "prop"),
                                &symbol_short!("EUR"),
                                &amount_e7,
                                &xlm,
                                &symbol_short!("XLM"),
                                &vec![&env],
                                &500,
                                &(now + lifetime_days * DAY),
                                &ms,
                                &sp,
                                &terms,
                                &dates,
                                &None,
                            ) {
                                invoice_ids.push(id);
                                touched_id = Some(id);
                            }
                        }
                    }
                    Op::Fund {
                        slot,
                        overpay_stroops,
                    } => {
                        if !invoice_ids.is_empty() {
                            let id = invoice_ids[slot % invoice_ids.len()];
                            if let Ok(Ok(inv)) = escrow.try_get_invoice(&id) {
                                if inv.status == InvoiceStatus::Draft {
                                    ensure_fresh_oracles(now);
                                    let to_muxed = MuxedAddress::new(escrow_id.clone(), id);
                                    let amount = inv.quoted_pay_amount_stroops + overpay_stroops;
                                    let _ = escrow.try_deposit_for_invoice(
                                        &payer,
                                        &to_muxed,
                                        &amount,
                                        &symbol_short!("XLM"),
                                    );
                                    touched_id = Some(id);
                                }
                            }
                        }
                    }
                    Op::Release {
                        slot,
                        milestone_pick,
                    } => {
                        if !invoice_ids.is_empty() {
                            let id = invoice_ids[slot % invoice_ids.len()];
                            if let Ok(Ok(inv)) = escrow.try_get_invoice(&id) {
                                let idx = (milestone_pick as u32) % inv.milestones.len();
                                let _ = escrow.try_release_milestone(&id, &idx, &None);
                                touched_id = Some(id);
                            }
                        }
                    }
                    Op::Deliver {
                        slot,
                        milestone_pick,
                    } => {
                        if !invoice_ids.is_empty() {
                            let id = invoice_ids[slot % invoice_ids.len()];
                            if let Ok(Ok(inv)) = escrow.try_get_invoice(&id) {
                                let idx = (milestone_pick as u32) % inv.milestones.len();
                                let hash = BytesN::from_array(&env, &[0xAB; 32]);
                                let _ = escrow.try_mark_milestone_delivered(
                                    &id, &idx, &hash, &None,
                                );
                                touched_id = Some(id);
                            }
                        }
                    }
                    Op::Dispute {
                        slot,
                        milestone_pick,
                    } => {
                        if !invoice_ids.is_empty() {
                            let id = invoice_ids[slot % invoice_ids.len()];
                            if let Ok(Ok(inv)) = escrow.try_get_invoice(&id) {
                                let idx = (milestone_pick as u32) % inv.milestones.len();
                                let _ = escrow.try_dispute_milestone(&id, &idx);
                                touched_id = Some(id);
                            }
                        }
                    }
                    Op::AgreeSplit {
                        slot,
                        milestone_pick,
                        contractor_bps,
                    } => {
                        if !invoice_ids.is_empty() {
                            let id = invoice_ids[slot % invoice_ids.len()];
                            if let Ok(Ok(inv)) = escrow.try_get_invoice(&id) {
                                let idx = (milestone_pick as u32) % inv.milestones.len();
                                let _ = escrow.try_offer_split(
                                    &id,
                                    &idx,
                                    &payer,
                                    &Some(contractor_bps),
                                );
                                let _ = escrow.try_offer_split(
                                    &id,
                                    &idx,
                                    &contractor,
                                    &Some(contractor_bps),
                                );
                                touched_id = Some(id);
                            }
                        }
                    }
                    Op::RefundExpired { slot } => {
                        if !invoice_ids.is_empty() {
                            let id = invoice_ids[slot % invoice_ids.len()];
                            let _ = escrow.try_refund_expired(&id);
                            touched_id = Some(id);
                        }
                    }
                    Op::Cancel { slot } => {
                        if !invoice_ids.is_empty() {
                            let id = invoice_ids[slot % invoice_ids.len()];
                            let _ = escrow.try_cancel_invoice(&id);
                            touched_id = Some(id);
                        }
                    }
                    Op::AdvanceTime { secs } => {
                        now += secs;
                        env.ledger().set_timestamp(now);
                    }
                }

                // O(1) incremental invariant check on every step:
                // 1) closed invoices have 0 stroops dust
                // 2) tracked == sum(open invoice remaining) + total_held_shares <= real balance
                if let Some(id) = touched_id {
                    let inv = escrow.get_invoice(&id);
                    let remaining = inv.funded_amount - inv.released_amount - inv.refunded_amount;
                    prop_assert!(remaining >= 0, "negative remaining on invoice {}", id);
                    let prev = open_remaining.remove(&id).unwrap_or(0);
                    open_sum -= prev;
                    match inv.status {
                        InvoiceStatus::Funded | InvoiceStatus::PartiallyReleased => {
                            open_remaining.insert(id, remaining);
                            open_sum += remaining;
                        }
                        InvoiceStatus::Completed | InvoiceStatus::Refunded => {
                            prop_assert_eq!(
                                remaining,
                                0,
                                "closed invoice {} stranded {} stroops of dust",
                                id,
                                remaining
                            );
                        }
                        InvoiceStatus::Draft => {
                            prop_assert_eq!(inv.funded_amount, 0);
                        }
                    }
                    let held = escrow.total_held_shares(&xlm);
                    let tracked = escrow.tracked_balance(&xlm);
                    let real_balance = xlm_token.balance(&escrow_id);
                    prop_assert_eq!(
                        tracked,
                        open_sum + held,
                        "tracked {} != open_sum {} + held {}",
                        tracked,
                        open_sum,
                        held
                    );
                    prop_assert!(
                        tracked <= real_balance,
                        "tracked {} exceeds real balance {}",
                        tracked,
                        real_balance
                    );
                }
            }
            // Full cross-check of every invoice and global token conservation at end of case:
            let mut verified_open_sum: i128 = 0;
            for &id in &invoice_ids {
                let inv = escrow.get_invoice(&id);
                let remaining = inv.funded_amount - inv.released_amount - inv.refunded_amount;
                match inv.status {
                    InvoiceStatus::Funded | InvoiceStatus::PartiallyReleased => {
                        verified_open_sum += remaining;
                    }
                    InvoiceStatus::Completed | InvoiceStatus::Refunded => {
                        prop_assert_eq!(remaining, 0);
                    }
                    InvoiceStatus::Draft => prop_assert_eq!(inv.funded_amount, 0),
                }
            }
            let held = escrow.total_held_shares(&xlm);
            let tracked = escrow.tracked_balance(&xlm);
            let real_balance = xlm_token.balance(&escrow_id);
            prop_assert_eq!(tracked, verified_open_sum + held);
            prop_assert!(tracked <= real_balance);
            let sum_all = xlm_token.balance(&payer)
                + xlm_token.balance(&contractor)
                + xlm_token.balance(&tax)
                + xlm_token.balance(&ops_addr)
                + real_balance;
            prop_assert_eq!(sum_all, initial_mint, "token conservation violated");
            Ok(())
        })
        .expect("stateful escrow proptest failed");

    let executed = total_steps.load(std::sync::atomic::Ordering::Relaxed);
    assert!(
        executed >= 10_000,
        "expected >= 10,000 steps, ran {}",
        executed
    );
}

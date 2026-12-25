extern crate std;

use paidmark_escrow as escrow;
use paidmark_types::{MilestoneSpec, SplitRule};
use soroban_poseidon::poseidon_hash;
use soroban_sdk::{
    contract, contractimpl, contracttype,
    crypto::bn254::Bn254Fr,
    symbol_short,
    testutils::{Address as _, Ledger},
    vec, Address, Bytes, BytesN, Env, String, Vec, U256,
};

use crate::{empty::EMPTY, fixture as f, Income, IncomeClient, IncomeError, Proof, DEPTH};

const E7: i128 = 10_000_000;
/// Order of the scalar field of BN254.
const FIELD_ORDER: [u8; 32] =
    crate::hex(b"30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001");

/// Answers with the escrow's own types, so a changed field there fails here.
#[contract]
struct Books;

#[contracttype]
enum Key {
    Payer(u64),
    Receipts(u64),
    NoPrice,
}

#[contractimpl]
impl Books {
    /// The next payments are made without a known price, or with one again.
    pub fn price(env: Env, known: bool) {
        env.storage().persistent().set(&Key::NoPrice, &!known);
    }

    /// `value_receipts` of the escrow.
    pub fn value(env: Env, id: u64) {
        let store = env.storage().persistent();
        let receipts: Vec<escrow::MilestoneReceipt> = store.get(&Key::Receipts(id)).unwrap();
        let mut valued = vec![&env];
        for mut r in receipts.iter() {
            r.payout_usd_e7 = r.payout_amount * 2;
            valued.push_back(r);
        }
        store.set(&Key::Receipts(id), &valued);
    }

    pub fn pay(env: Env, id: u64, payer: Address, to: Address, usd_e7: i128, others_bps: u32) {
        let key = Key::Receipts(id);
        let store = env.storage().persistent();
        let mut receipts: Vec<escrow::MilestoneReceipt> = store.get(&key).unwrap_or(vec![&env]);
        // 1 token is worth $2; `others_bps` of it goes to somebody else.
        let payout_amount = usd_e7 / 2 * 10_000 / (10_000 - others_bps as i128);
        let own = usd_e7 / 2;
        let price = if store.get(&Key::NoPrice) == Some(true) {
            0
        } else {
            2
        };
        receipts.push_back(escrow::MilestoneReceipt {
            invoice_id: id,
            milestone_index: receipts.len(),
            label: String::from_str(&env, "Work"),
            payout_amount,
            payout_usd_e7: payout_amount * price,
            locked_fx_rate_e7: 2 * E7,
            payouts: vec![
                &env,
                escrow::SplitPayout {
                    recipient: to,
                    bps: 10_000 - others_bps,
                    amount: own,
                },
                escrow::SplitPayout {
                    recipient: env.current_contract_address(),
                    bps: others_bps,
                    amount: payout_amount - own,
                },
            ],
            released_at: env.ledger().timestamp(),
            released_ledger: env.ledger().sequence(),
        });
        store.set(&key, &receipts);
        store.set(&Key::Payer(id), &payer);
    }

    pub fn get_receipts(env: Env, invoice_id: u64) -> Vec<escrow::MilestoneReceipt> {
        env.storage()
            .persistent()
            .get(&Key::Receipts(invoice_id))
            .unwrap_or(vec![&env])
    }

    pub fn get_invoice(env: Env, invoice_id: u64) -> escrow::Invoice {
        let someone = env.current_contract_address();
        escrow::Invoice {
            id: invoice_id,
            creator: someone.clone(),
            payer: env.storage().persistent().get(&Key::Payer(invoice_id)),
            reference: String::from_str(&env, "INV"),
            document: None,
            invoice_currency: symbol_short!("USD"),
            invoice_amount_e7: E7,
            pay_token: someone.clone(),
            pay_symbol: symbol_short!("USDC"),
            also_accepts: vec![&env],
            max_slippage_bps: 0,
            expiry_ts: 0,
            created_at: 0,
            created_ledger: 0,
            milestones: Vec::<MilestoneSpec>::new(&env),
            released: vec![&env],
            splits: Vec::<SplitRule>::new(&env),
            arbiter: None,
            decision_secs: 0,
            undecided_bps: 0,
            dates: escrow::DateTerms {
                early_until: 0,
                early_bps: 0,
                due_ts: 0,
                late_bps: 0,
            },
            status: escrow::InvoiceStatus::Completed,
            quoted_pay_amount_stroops: 0,
            quoted_fx_rate_e7: 0,
            funded_amount: 0,
            released_amount: 0,
            refunded_amount: 0,
            discount_amount: 0,
            late_fee_e7: 0,
            locked_pay_usd_e7: 0,
            locked_fx_rate_e7: 0,
            funded_at: 0,
            funded_ledger: 0,
            funding_method: escrow::FundingMethod::None,
        }
    }
}

struct T {
    env: Env,
    books: BooksClient<'static>,
    income: IncomeClient<'static>,
    client: Address,
    other_client: Address,
    first: Address,
    second: Address,
}

#[derive(Clone)]
struct Claim {
    min: u64,
    since: u64,
    payers: u32,
    purpose: BytesN<32>,
    nullifier: U256,
    root: U256,
    proof: Proof,
}

impl T {
    fn new() -> Self {
        let env = Env::default();
        env.mock_all_auths();
        let books = BooksClient::new(&env, &env.register(Books, ()));
        let income = IncomeClient::new(&env, &env.register(Income, (books.address.clone(),)));
        T {
            client: Address::generate(&env),
            other_client: Address::generate(&env),
            first: Address::generate(&env),
            second: Address::generate(&env),
            books,
            income,
            env,
        }
    }

    fn pay(&self, id: u64, to: &Address, dollars: i128, at: u64) {
        self.pay_from(&self.client, id, to, dollars, at);
    }

    fn pay_from(&self, from: &Address, id: u64, to: &Address, dollars: i128, at: u64) {
        self.env.ledger().set_timestamp(at);
        self.books.pay(&id, from, to, &(dollars * E7), &2_000);
    }

    fn word(&self, bytes: &[u8; 32]) -> U256 {
        U256::from_be_bytes(&self.env, &BytesN::from_array(&self.env, bytes).into())
    }

    fn ids(&self, ids: &[u64]) -> Vec<u64> {
        Vec::from_slice(&self.env, ids)
    }

    /// The ledger the proof of `fixture.rs` was made for.
    fn filled() -> Self {
        let t = T::new();
        t.pay(1, &t.first, 9_000, 1_000);
        t.pay(2, &t.second, 100, 2_000);
        t.pay_from(&t.other_client, 3, &t.second, 700, 3_000);
        t.pay(4, &t.second, 800, 4_000);
        t.income
            .add(&t.first, &t.word(&f::FIRST_OWNER), &t.ids(&[1]));
        t.income
            .add(&t.second, &t.word(&f::SECOND_OWNER), &t.ids(&[2, 3, 4]));
        t.env.ledger().set_timestamp(5_000);
        t
    }

    fn proof(&self) -> Proof {
        Proof {
            a: BytesN::from_array(&self.env, &f::PROOF_A),
            b: BytesN::from_array(&self.env, &f::PROOF_B),
            c: BytesN::from_array(&self.env, &f::PROOF_C),
        }
    }

    fn purpose(&self) -> BytesN<32> {
        BytesN::from_array(&self.env, &f::PURPOSE)
    }

    fn prove(&self, dollars: u64, since: u64) -> Result<u64, IncomeError> {
        self.send(&Claim {
            min: dollars * E7 as u64,
            since,
            ..self.claim()
        })
    }

    /// What the proof of `fixture.rs` says.
    fn claim(&self) -> Claim {
        Claim {
            min: 1_500 * E7 as u64,
            since: 3_000,
            payers: 2,
            purpose: self.purpose(),
            nullifier: self.word(&f::NULLIFIER),
            root: self.word(&f::ROOT),
            proof: self.proof(),
        }
    }

    fn send(&self, c: &Claim) -> Result<u64, IncomeError> {
        self.income
            .try_prove(
                &c.min,
                &c.since,
                &c.payers,
                &c.purpose,
                &c.nullifier,
                &c.root,
                &c.proof,
            )
            .map(|r| r.unwrap())
            .map_err(|e| e.unwrap())
    }
}

#[test]
fn empty_subtrees_match_the_hash() {
    let env = Env::default();
    let read = |b: &[u8; 32]| U256::from_be_bytes(&env, &BytesN::from_array(&env, b).into());
    for pair in EMPTY.windows(2) {
        let x = read(&pair[0]);
        assert_eq!(
            poseidon_hash::<3, Bn254Fr>(&env, &vec![&env, x.clone(), x]),
            read(&pair[1])
        );
    }
}

#[test]
fn a_proof_from_the_browser_is_accepted_and_kept() {
    let t = T::filled();
    let opening = t.income.get_opening(&t.word(&f::SECOND_OWNER), &32);
    assert_eq!(opening.root, t.word(&f::ROOT));
    assert_eq!(opening.payments.len(), 3);
    assert_eq!(opening.siblings.len(), DEPTH);

    assert_eq!(t.prove(1_500, 3_000), Ok(1));
    let cost = t.env.cost_estimate().budget().cpu_instruction_cost();
    std::println!("prove: {cost} CPU instructions");
    assert!(cost < 100_000_000);
    let kept = t.income.get_statement(&1);
    assert_eq!(kept.min_usd_e7, 1_500 * E7 as u64);
    assert_eq!(kept.since, 3_000);
    assert_eq!(kept.min_payers, 2);
    assert_eq!(kept.purpose, t.purpose());
    assert_eq!(kept.proved_at, 5_000);
    assert_eq!(
        t.income.try_get_statement(&2),
        Err(Ok(IncomeError::NotFound))
    );
}

#[test]
fn a_proof_says_nothing_else() {
    let t = T::filled();
    assert_eq!(t.prove(1_501, 3_000), Err(IncomeError::InvalidProof));
    assert_eq!(t.prove(1_500, 3_001), Err(IncomeError::InvalidProof));
    let c = t.claim();
    let refused = |c: Claim, why| assert_eq!(t.send(&c), Err(why));
    for payers in [1, 3] {
        refused(
            Claim {
                payers,
                ..c.clone()
            },
            IncomeError::InvalidProof,
        );
    }
    refused(
        Claim {
            purpose: BytesN::from_array(&t.env, &[1; 32]),
            ..c.clone()
        },
        IncomeError::InvalidProof,
    );
    // Another nullifier would make a second record out of the same proof.
    refused(
        Claim {
            nullifier: c.nullifier.add(&U256::from_u32(&t.env, 1)),
            ..c.clone()
        },
        IncomeError::InvalidProof,
    );
    // The same number, written a second way.
    let order = U256::from_be_bytes(&t.env, &Bytes::from_array(&t.env, &FIELD_ORDER));
    refused(
        Claim {
            nullifier: c.nullifier.add(&order),
            ..c.clone()
        },
        IncomeError::InvalidStatement,
    );
    let mut swapped = c.clone();
    core::mem::swap(&mut swapped.proof.a, &mut swapped.proof.c);
    refused(swapped, IncomeError::InvalidProof);
    // A tree of one's own making.
    refused(
        Claim {
            root: t.word(&[3; 32]),
            ..c.clone()
        },
        IncomeError::UnknownRoot,
    );
    for payers in [0, 33] {
        refused(
            Claim {
                payers,
                ..c.clone()
            },
            IncomeError::InvalidStatement,
        );
    }
    assert_eq!(t.prove(0, 3_000), Err(IncomeError::InvalidStatement));
    assert_eq!(t.prove(1_500, 5_001), Err(IncomeError::InvalidStatement));
}

#[test]
fn a_proof_survives_what_others_count_in_the_meantime() {
    let t = T::filled();
    t.pay(4, &t.first, 50, 5_000);
    t.income
        .add(&t.first, &t.word(&f::FIRST_OWNER), &t.ids(&[4]));
    assert_ne!(
        t.income.get_opening(&t.word(&f::SECOND_OWNER), &32).root,
        t.word(&f::ROOT)
    );
    assert_eq!(t.prove(1_500, 3_000), Ok(1));
}

#[test]
fn the_same_statement_again_keeps_its_number() {
    let t = T::filled();
    assert_eq!(t.prove(1_500, 3_000), Ok(1));
    t.env.ledger().set_timestamp(6_000);
    assert_eq!(t.prove(1_500, 3_000), Ok(1));
    assert_eq!(t.income.get_statement(&1).proved_at, 5_000);
    assert_eq!(
        t.income.try_get_statement(&2),
        Err(Ok(IncomeError::NotFound))
    );
}

#[test]
fn the_payers_of_an_earner_are_numbered() {
    let t = T::new();
    let owner = t.word(&f::FIRST_OWNER);
    // An invoice that brought this account nothing gives no number away.
    t.pay_from(&Address::generate(&t.env), 9, &t.second, 5, 1_000);
    t.pay(1, &t.first, 10, 1_000);
    t.pay_from(&t.other_client, 2, &t.first, 10, 1_000);
    t.pay(3, &t.first, 10, 1_000);
    assert_eq!(t.income.add(&t.first, &owner, &t.ids(&[9, 1])).payers, 1);
    let earner = t.income.add(&t.first, &owner, &t.ids(&[2, 3]));
    assert_eq!((earner.payments, earner.payers), (3, 2));
    let payments = t.income.get_opening(&owner, &32).payments;
    let numbers: std::vec::Vec<u32> = payments.iter().map(|p| p.payer).collect();
    assert_eq!(numbers, [1, 2, 1]);
}

/// Somebody who puts payments of their own under another earner's secret could
/// push that earner's payments out of the last 32.
#[test]
fn nobody_can_add_to_another_earner() {
    let t = T::new();
    let owner = t.word(&f::FIRST_OWNER);
    t.pay(1, &t.first, 100, 1_000);
    t.pay(2, &t.second, 1, 1_000);
    t.income.add(&t.first, &owner, &t.ids(&[1]));
    assert_eq!(
        t.income.try_add(&t.second, &owner, &t.ids(&[2])),
        Err(Ok(IncomeError::OwnerTaken))
    );
    assert_eq!(t.income.get_opening(&owner, &32).payments.len(), 1);
}

#[test]
fn a_payment_without_a_price_waits_until_it_has_one() {
    let t = T::new();
    let owner = t.word(&f::FIRST_OWNER);
    t.pay(1, &t.first, 100, 1_000);
    t.books.price(&false);
    t.pay(1, &t.first, 40, 2_000);
    t.books.price(&true);
    t.pay(1, &t.first, 30, 3_000);
    let add = || t.income.try_add(&t.first, &owner, &t.ids(&[1]));
    assert_eq!(add().unwrap().unwrap().payments, 1);
    assert_eq!(t.income.counted(&1, &t.first), 1);
    assert_eq!(add(), Err(Ok(IncomeError::NothingToCount)));
    t.books.value(&1);
    assert_eq!(add().unwrap().unwrap().payments, 3);
    assert_eq!(
        t.income
            .get_opening(&owner, &32)
            .payments
            .get(1)
            .unwrap()
            .usd_e7,
        40 * E7 as u64
    );
}

#[test]
fn a_payment_counts_once_and_a_later_milestone_adds_to_it() {
    let t = T::new();
    let owner = t.word(&f::FIRST_OWNER);
    t.pay(1, &t.first, 100, 1_000);
    assert_eq!(t.income.add(&t.first, &owner, &t.ids(&[1, 1])).payments, 1);
    assert_eq!(
        t.income.try_add(&t.first, &owner, &t.ids(&[1])),
        Err(Ok(IncomeError::NothingToCount))
    );
    t.pay(1, &t.first, 40, 2_000);
    assert_eq!(t.income.add(&t.first, &owner, &t.ids(&[1])).payments, 2);
    assert_eq!(t.income.counted(&1, &t.first), 2);
    let payments = t.income.get_opening(&owner, &32).payments;
    // Only the own part: the other 20% went to somebody else.
    assert_eq!(payments.get(0).unwrap().usd_e7, 100 * E7 as u64);
    assert_eq!(payments.get(1).unwrap().usd_e7, 40 * E7 as u64);
    assert_eq!(payments.get(1).unwrap().paid_at, 2_000);
}

#[test]
fn only_the_paid_account_counts_and_only_for_one_secret() {
    let t = T::new();
    t.pay(1, &t.first, 100, 1_000);
    t.pay(2, &t.first, 100, 1_000);
    let (one, two) = (t.word(&f::FIRST_OWNER), t.word(&f::SECOND_OWNER));
    // Paid nothing by this invoice.
    assert_eq!(
        t.income.try_add(&t.second, &two, &t.ids(&[1])),
        Err(Ok(IncomeError::NothingToCount))
    );
    t.income.add(&t.first, &one, &t.ids(&[1]));
    assert_eq!(
        t.income.try_add(&t.first, &two, &t.ids(&[2])),
        Err(Ok(IncomeError::OtherOwner))
    );
    assert_eq!(t.income.get_owner(&t.first), Some(one.clone()));
    t.env.set_auths(&[]);
    assert!(t.income.try_add(&t.first, &one, &t.ids(&[2])).is_err());
}

#[test]
fn an_invoice_paid_by_the_earner_and_a_list_of_eleven_are_refused() {
    let t = T::new();
    t.books.pay(&1, &t.first, &t.first, &E7, &0);
    assert_eq!(
        t.income
            .try_add(&t.first, &t.word(&f::FIRST_OWNER), &t.ids(&[1])),
        Err(Ok(IncomeError::OwnPayment))
    );
    let eleven = t.ids(&[1; 11]);
    assert_eq!(
        t.income
            .try_add(&t.first, &t.word(&f::FIRST_OWNER), &eleven),
        Err(Ok(IncomeError::TooManyInvoices))
    );
    assert_eq!(t.income.earners(), 0);
}

#[test]
fn a_long_history_opens_at_its_last_payments() {
    let t = T::new();
    let owner = t.word(&f::FIRST_OWNER);
    for id in 1..=4u64 {
        for _ in 0..9 {
            t.pay(id, &t.first, id as i128, id * 1_000);
        }
        t.income.add(&t.first, &owner, &t.ids(&[id]));
    }
    let opening = t.income.get_opening(&owner, &32);
    assert_eq!(opening.payments.len(), 32);
    assert_eq!(opening.start, opening.payments.get(0).unwrap().before);
    assert_eq!(
        t.income.try_add(&t.first, &owner, &t.ids(&[1; 11])),
        Err(Ok(IncomeError::TooManyInvoices))
    );
}

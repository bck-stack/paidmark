//! `paidmark-income`: "at least N different accounts paid me at least X through
//! Paidmark since D", without the clients, the invoices or the account.
//!
//! 1. An earner makes a secret in the browser. Its Poseidon hash is `owner`.
//! 2. `add` reads the receipts of paid invoices from the escrow. The account
//!    that was paid signs, and the amounts come from the ledger, never from the
//!    caller. Each payment extends the hash chain of its owner, and the head of
//!    the chain is a leaf of one Merkle tree for all earners.
//! 3. `prove` checks a Groth16 proof over BN254 made in the browser
//!    (`circuits/income.circom`): somebody who knows the secret of a leaf in
//!    this tree was paid at least that much since that date, by at least that
//!    many payers. Which leaf it is stays hidden. The result is kept under a
//!    number anybody can look up; the same statement again gives the same number.
//!
//! `add` is public: everybody can see that an account counts its invoices. The
//! proof is what cannot be traced back to it, and it hides the earner among
//! everybody who has counted an invoice here.
//!
//! The number of payers is a number of accounts. It makes it harder to pay
//! oneself in circles; it does not prove that they belong to different people.
//!
//! The contract holds no money and has no administrator and no upgrade path.
#![no_std]

use soroban_poseidon::PoseidonSponge;
use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype,
    crypto::bn254::{Bn254Fr, Bn254G1Affine, Bn254G2Affine},
    vec, Address, Bytes, BytesN, Env, Map, String, Symbol, TryFromVal, Val, Vec, U256,
};

mod empty;
#[cfg(test)]
mod fixture;
mod key;
#[cfg(test)]
mod test;

/// Depth of the tree: room for 65,536 earners.
pub const DEPTH: u32 = 16;
/// One transaction counts at most this many invoices.
pub const MAX_INVOICES: u32 = 10;
/// The circuit adds up at most this many payments.
pub const MAX_PAYERS: u32 = 32;
/// Payers of one earner get the numbers 1 to this. With more of them a number
/// is given again, which can only make a proof count fewer payers.
pub const PAYER_NUMBERS: u32 = 2_047;
/// A proof is accepted against any root of about the last day. Old roots are
/// not wrong: income only grows. The limit keeps the list short.
const ROOT_LIFE: u32 = 17_280;
const TTL_THRESHOLD: u32 = 17_280 * 30;
const TTL_EXTEND_TO: u32 = 17_280 * 60;

/// Numbered apart from the errors of `paidmark-types`, because a call here can
/// also fail inside the escrow.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum IncomeError {
    /// None of the invoices has a payment to this account that is not counted yet.
    NothingToCount = 61,
    /// The account paid this invoice itself.
    OwnPayment = 62,
    /// This account already counts for another secret.
    OtherOwner = 63,
    TreeFull = 64,
    /// The proof refers to a tree this contract never had, or had long ago.
    UnknownRoot = 65,
    InvalidProof = 66,
    /// The amount or the number of payers is out of range, the date lies in
    /// the future, or the nullifier is not a field element.
    InvalidStatement = 67,
    TooManyInvoices = 68,
    NotFound = 69,
    /// Another account already counts for this secret.
    OwnerTaken = 70,
}

/// The fields of the escrow's receipt, see `paidmark-escrow`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SplitPayout {
    pub recipient: Address,
    pub bps: u32,
    pub amount: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MilestoneReceipt {
    pub invoice_id: u64,
    pub milestone_index: u32,
    pub label: String,
    pub payout_amount: i128,
    pub payout_usd_e7: i128,
    pub locked_fx_rate_e7: i128,
    pub payouts: Vec<SplitPayout>,
    pub released_at: u64,
    pub released_ledger: u32,
}

#[contractclient(name = "EscrowClient")]
pub trait Escrow {
    fn get_invoice(env: Env, invoice_id: u64) -> Map<Symbol, Val>;
    fn get_receipts(env: Env, invoice_id: u64) -> Vec<MilestoneReceipt>;
}

/// One counted payment. `before` is the head of the chain without it.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Payment {
    pub usd_e7: u64,
    pub paid_at: u64,
    /// Number of the paying account among the payers of this earner.
    pub payer: u32,
    pub before: U256,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Earner {
    pub index: u32,
    pub payments: u32,
    /// Different accounts that paid.
    pub payers: u32,
    pub head: U256,
}

/// What a browser needs to make a proof, all of it public.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Opening {
    pub root: U256,
    pub index: u32,
    pub siblings: Vec<U256>,
    /// Head of the chain before the first of `payments`.
    pub start: U256,
    pub payments: Vec<Payment>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Proof {
    pub a: BytesN<64>,
    pub b: BytesN<128>,
    pub c: BytesN<64>,
}

/// What a proof is checked against.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Claim {
    pub min_usd_e7: u64,
    pub since: u64,
    pub min_payers: u32,
    pub purpose: BytesN<32>,
    /// The same for the same claim of the same earner.
    pub nullifier: U256,
    pub root: U256,
}

/// A checked statement: somebody was paid at least `min_usd_e7` by at least
/// `min_payers` accounts between `since` and `proved_at`. `purpose` is the SHA-256 of the text that says who
/// the proof is for; the text itself is not on the ledger.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Statement {
    pub min_usd_e7: u64,
    pub since: u64,
    pub min_payers: u32,
    pub purpose: BytesN<32>,
    pub proved_at: u64,
}

#[contracttype]
enum DataKey {
    Escrow,
    Earners,
    Statements,
    Account(Address),
    /// The one account that counts for a secret.
    Owner(U256),
    Counted(u64, Address),
    /// Number of a payer among those of an owner.
    Payer(U256, Address),
    Earner(U256),
    Payment(U256, u32),
    Node(u32, u32),
    Root(U256),
    Statement(u64),
    Nullifier(U256),
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct IncomeCounted {
    #[topic]
    pub account: Address,
    pub owner: U256,
    pub payments: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct IncomeProved {
    #[topic]
    pub id: u64,
    pub min_usd_e7: u64,
    pub since: u64,
    pub min_payers: u32,
    pub purpose: BytesN<32>,
}

/// Turns hex digits into bytes at compile time.
pub(crate) const fn hex<const N: usize, const M: usize>(digits: &[u8; M]) -> [u8; N] {
    assert!(M == N * 2);
    const fn nibble(c: u8) -> u8 {
        match c {
            b'0'..=b'9' => c - b'0',
            b'a'..=b'f' => c - b'a' + 10,
            _ => panic!(),
        }
    }
    let mut out = [0u8; N];
    let mut i = 0;
    while i < N {
        out[i] = nibble(digits[2 * i]) << 4 | nibble(digits[2 * i + 1]);
        i += 1;
    }
    out
}

fn keep<K: soroban_sdk::IntoVal<Env, Val>>(env: &Env, key: &K) {
    env.storage()
        .persistent()
        .extend_ttl(key, TTL_THRESHOLD, TTL_EXTEND_TO);
}

fn empty_node(env: &Env, level: u32) -> U256 {
    U256::from_be_bytes(env, &Bytes::from_array(env, &empty::EMPTY[level as usize]))
}

fn node(env: &Env, level: u32, index: u32) -> U256 {
    env.storage()
        .persistent()
        .get(&DataKey::Node(level, index))
        .unwrap_or_else(|| empty_node(env, level))
}

fn sibling(index: u32) -> u32 {
    index ^ 1
}

/// Writes a leaf and every node above it, and returns the new root.
fn set_leaf(env: &Env, hash: &mut PoseidonSponge<3, Bn254Fr>, index: u32, leaf: U256) -> U256 {
    let mut value = leaf;
    let mut at = index;
    for level in 0..=DEPTH {
        let key = DataKey::Node(level, at);
        env.storage().persistent().set(&key, &value);
        keep(env, &key);
        if level < DEPTH {
            let other = node(env, level, sibling(at));
            let pair = if at & 1 == 0 {
                vec![env, value, other]
            } else {
                vec![env, other, value]
            };
            value = hash.compute_hash(&pair);
            at >>= 1;
        }
    }
    value
}

/// The date of a payment and the number of its payer, as the circuit packs them.
fn when_and_who(env: &Env, paid_at: u64, payer: u32) -> U256 {
    U256::from_u128(env, u128::from(paid_at) + (u128::from(payer) << 34))
}

/// What `account` got out of one receipt, in dollars. `None` for a payment that
/// was made while no price was known; `value_receipts` of the escrow adds it.
fn share_usd_e7(receipt: &MilestoneReceipt, account: &Address) -> Option<u64> {
    if receipt.payout_amount <= 0 {
        return Some(0);
    }
    let mut amount = 0i128;
    for p in receipt.payouts.iter() {
        if p.recipient == *account {
            amount += p.amount;
        }
    }
    if amount > 0 && receipt.payout_usd_e7 == 0 {
        return None;
    }
    let usd = receipt.payout_usd_e7 * amount / receipt.payout_amount;
    Some(u64::try_from(usd).unwrap_or(0))
}

#[contract]
pub struct Income;

#[contractimpl]
impl Income {
    pub fn __constructor(env: Env, escrow: Address) {
        env.storage().instance().set(&DataKey::Escrow, &escrow);
    }

    /// Counts the payments `account` received for these invoices. An invoice
    /// can be counted again after another of its milestones is paid; a payment
    /// counts once. The first call ties the account and its secret to each
    /// other for good: one income cannot be lent to several people, and nobody
    /// can put payments under somebody else's secret. Counting stops at a
    /// payment that has no value in dollars yet.
    pub fn add(
        env: Env,
        account: Address,
        owner: U256,
        invoices: Vec<u64>,
    ) -> Result<Earner, IncomeError> {
        account.require_auth();
        if invoices.len() > MAX_INVOICES {
            return Err(IncomeError::TooManyInvoices);
        }
        let store = env.storage().persistent();

        let tied = DataKey::Account(account.clone());
        match store.get::<_, U256>(&tied) {
            Some(first) if first != owner => return Err(IncomeError::OtherOwner),
            Some(_) => {}
            None => store.set(&tied, &owner),
        }
        keep(&env, &tied);
        let holder = DataKey::Owner(owner.clone());
        match store.get::<_, Address>(&holder) {
            Some(first) if first != account => return Err(IncomeError::OwnerTaken),
            Some(_) => {}
            None => store.set(&holder, &account),
        }
        keep(&env, &holder);

        let earner_key = DataKey::Earner(owner.clone());
        let mut earner: Earner = match store.get(&earner_key) {
            Some(e) => e,
            None => {
                let index: u32 = env.storage().instance().get(&DataKey::Earners).unwrap_or(0);
                if index >> DEPTH != 0 {
                    return Err(IncomeError::TreeFull);
                }
                env.storage()
                    .instance()
                    .set(&DataKey::Earners, &(index + 1));
                Earner {
                    index,
                    payments: 0,
                    payers: 0,
                    head: U256::from_u32(&env, 0),
                }
            }
        };

        let counted_before = earner.payments;
        let mut link = PoseidonSponge::<4, Bn254Fr>::new(&env);
        let escrow = EscrowClient::new(&env, &Self::escrow(env.clone()));
        for id in invoices.iter() {
            let receipts = escrow.get_receipts(&id);
            let counted_key = DataKey::Counted(id, account.clone());
            let done: u32 = store.get(&counted_key).unwrap_or(0);
            if receipts.len() <= done {
                continue;
            }
            let payer = escrow
                .get_invoice(&id)
                .get(Symbol::new(&env, "payer"))
                .and_then(|v| Option::<Address>::try_from_val(&env, &v).ok())
                .flatten();
            let Some(payer) = payer else { continue };
            if payer == account {
                return Err(IncomeError::OwnPayment);
            }
            let payer_key = DataKey::Payer(owner.clone(), payer);
            let known: Option<u32> = store.get(&payer_key);
            let payer = known.unwrap_or(earner.payers % PAYER_NUMBERS + 1);
            let had = earner.payments;
            let mut counted = done;
            for receipt in receipts.iter().skip(done as usize) {
                let Some(usd_e7) = share_usd_e7(&receipt, &account) else {
                    break;
                };
                counted += 1;
                if usd_e7 == 0 {
                    continue;
                }
                let payment = Payment {
                    usd_e7,
                    paid_at: receipt.released_at,
                    payer,
                    before: earner.head.clone(),
                };
                earner.head = link.compute_hash(&vec![
                    &env,
                    earner.head.clone(),
                    U256::from_u128(&env, usd_e7 as u128),
                    when_and_who(&env, payment.paid_at, payer),
                ]);
                let key = DataKey::Payment(owner.clone(), earner.payments);
                store.set(&key, &payment);
                keep(&env, &key);
                earner.payments += 1;
            }
            if earner.payments > had {
                if known.is_none() {
                    earner.payers += 1;
                    store.set(&payer_key, &payer);
                }
                keep(&env, &payer_key);
            }
            store.set(&counted_key, &counted);
            keep(&env, &counted_key);
        }
        if earner.payments == counted_before {
            return Err(IncomeError::NothingToCount);
        }
        store.set(&earner_key, &earner);
        keep(&env, &earner_key);

        let mut pair = PoseidonSponge::<3, Bn254Fr>::new(&env);
        let leaf = pair.compute_hash(&vec![&env, owner.clone(), earner.head.clone()]);
        let root = set_leaf(&env, &mut pair, earner.index, leaf);
        let root_key = DataKey::Root(root);
        env.storage().temporary().set(&root_key, &());
        env.storage()
            .temporary()
            .extend_ttl(&root_key, ROOT_LIFE, ROOT_LIFE);
        env.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);

        IncomeCounted {
            account,
            owner,
            payments: earner.payments,
        }
        .publish(&env);
        Ok(earner)
    }

    /// Checks a proof and keeps its statement. Anybody can send it, so the
    /// earner's account does not appear in the transaction. Returns the number
    /// of the record; a statement that is there already keeps its number.
    pub fn prove(env: Env, claim: Claim, proof: Proof) -> Result<u64, IncomeError> {
        Self::check(env.clone(), claim.clone(), proof)?;
        let once = DataKey::Nullifier(claim.nullifier);
        if let Some(id) = env.storage().persistent().get(&once) {
            return Ok(id);
        }
        let id: u64 = env
            .storage()
            .instance()
            .get(&DataKey::Statements)
            .unwrap_or(0)
            + 1;
        env.storage().instance().set(&DataKey::Statements, &id);
        env.storage().persistent().set(&once, &id);
        keep(&env, &once);
        let key = DataKey::Statement(id);
        env.storage().persistent().set(
            &key,
            &Statement {
                min_usd_e7: claim.min_usd_e7,
                since: claim.since,
                min_payers: claim.min_payers,
                purpose: claim.purpose.clone(),
                proved_at: env.ledger().timestamp(),
            },
        );
        keep(&env, &key);
        IncomeProved {
            id,
            min_usd_e7: claim.min_usd_e7,
            since: claim.since,
            min_payers: claim.min_payers,
            purpose: claim.purpose,
        }
        .publish(&env);
        Ok(id)
    }

    /// The check of `prove` without keeping anything.
    pub fn check(env: Env, claim: Claim, proof: Proof) -> Result<(), IncomeError> {
        let Claim {
            min_usd_e7,
            since,
            min_payers,
            purpose,
            nullifier,
            root,
        } = claim;
        if min_usd_e7 == 0
            || min_payers == 0
            || min_payers > MAX_PAYERS
            || since > env.ledger().timestamp()
            || Bn254Fr::from_u256(nullifier.clone()).to_u256() != nullifier
        {
            return Err(IncomeError::InvalidStatement);
        }
        let latest = env.storage().persistent().get(&DataKey::Node(DEPTH, 0));
        if latest != Some(root.clone())
            && !env.storage().temporary().has(&DataKey::Root(root.clone()))
        {
            return Err(IncomeError::UnknownRoot);
        }
        let inputs = [
            Bn254Fr::from_u256(root),
            Bn254Fr::from_u256(U256::from_u128(&env, min_usd_e7 as u128)),
            Bn254Fr::from_u256(U256::from_u128(&env, since as u128)),
            Bn254Fr::from_u256(U256::from_u32(&env, min_payers)),
            Bn254Fr::from_bytes(purpose),
            Bn254Fr::from_u256(nullifier),
        ];
        let g1 = |b: &[u8; 64]| Bn254G1Affine::from_bytes(BytesN::from_array(&env, b));
        let g2 = |b: &[u8; 128]| Bn254G2Affine::from_bytes(BytesN::from_array(&env, b));
        let mut statement = g1(&key::IC[0]);
        for (input, point) in inputs.into_iter().zip(key::IC[1..].iter()) {
            statement = statement + g1(point) * input;
        }
        let valid = env.crypto().bn254().pairing_check(
            vec![
                &env,
                -Bn254G1Affine::from_bytes(proof.a),
                g1(&key::ALPHA),
                statement,
                Bn254G1Affine::from_bytes(proof.c),
            ],
            vec![
                &env,
                Bn254G2Affine::from_bytes(proof.b),
                g2(&key::BETA),
                g2(&key::GAMMA),
                g2(&key::DELTA),
            ],
        );
        if valid {
            Ok(())
        } else {
            Err(IncomeError::InvalidProof)
        }
    }

    pub fn get_statement(env: Env, id: u64) -> Result<Statement, IncomeError> {
        env.storage()
            .persistent()
            .get(&DataKey::Statement(id))
            .ok_or(IncomeError::NotFound)
    }

    /// The last `limit` payments of an owner and the way from its leaf to the root.
    pub fn get_opening(env: Env, owner: U256, limit: u32) -> Result<Opening, IncomeError> {
        let store = env.storage().persistent();
        let earner: Earner = store
            .get(&DataKey::Earner(owner.clone()))
            .ok_or(IncomeError::NotFound)?;
        let mut payments = Vec::new(&env);
        for n in earner.payments.saturating_sub(limit)..earner.payments {
            let p: Payment = store
                .get(&DataKey::Payment(owner.clone(), n))
                .ok_or(IncomeError::NotFound)?;
            payments.push_back(p);
        }
        let mut siblings = Vec::new(&env);
        for level in 0..DEPTH {
            siblings.push_back(node(&env, level, sibling(earner.index >> level)));
        }
        Ok(Opening {
            root: node(&env, DEPTH, 0),
            index: earner.index,
            siblings,
            start: payments.first().map_or(earner.head, |p| p.before),
            payments,
        })
    }

    /// The owner an account counts for, if it has counted anything.
    pub fn get_owner(env: Env, account: Address) -> Option<U256> {
        env.storage().persistent().get(&DataKey::Account(account))
    }

    /// How many payments of an invoice are counted for an account.
    pub fn counted(env: Env, invoice_id: u64, account: Address) -> u32 {
        env.storage()
            .persistent()
            .get(&DataKey::Counted(invoice_id, account))
            .unwrap_or(0)
    }

    /// How many earners share the tree. A proof hides among them.
    pub fn earners(env: Env) -> u32 {
        env.storage().instance().get(&DataKey::Earners).unwrap_or(0)
    }

    pub fn escrow(env: Env) -> Address {
        // The constructor always sets it, atomically with the deployment.
        env.storage().instance().get(&DataKey::Escrow).unwrap()
    }
}

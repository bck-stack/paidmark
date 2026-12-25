pragma circom 2.2.0;

include "circomlib/circuits/poseidon.circom";
include "circomlib/circuits/bitify.circom";
include "circomlib/circuits/comparators.circom";
include "circomlib/circuits/mux1.circom";

// "At least `minPayers` different accounts paid me at least `minUsd` in total
// through Paidmark since `since`."
//
// The contract `paidmark-income` keeps one hash chain of payments per earner:
//
//   head(0) = 0,  head(n) = Poseidon(head(n-1), usd, paidAt + payer * 2^34)
//
// where `payer` numbers the accounts that paid this earner, 1 to 2,047,
// and a Merkle tree whose leaves are Poseidon(owner, head), where
// owner = Poseidon(secret). The proof opens one leaf and the last payments of
// its chain, and shows only the root, the amount, the date and the number of
// payers. Who paid stays hidden.
//
// The chain makes it impossible to count a payment twice or to change one.
// Payments before the ones opened here stay behind `start`, which needs no
// check: a different start gives a different head.
template Income(PAYMENTS, DEPTH) {
    signal input root;
    signal input minUsd;
    signal input since;
    signal input minPayers;
    // Who the proof is for. It is part of the nullifier, so a proof made for
    // one reader fails for another.
    signal input purpose;
    // The same for the same statement of the same earner, and tells nothing
    // else about the earner. The contract keeps one record per nullifier.
    signal input nullifier;

    signal input secret;
    signal input start;
    signal input used[PAYMENTS];
    signal input counted[PAYMENTS];
    signal input usd[PAYMENTS];
    signal input paidAt[PAYMENTS];
    signal input payer[PAYMENTS];
    // Marks one payment of every payer that is counted as a different one.
    signal input fresh[PAYMENTS];
    signal input siblings[DEPTH];
    signal input right[DEPTH];

    signal head[PAYMENTS + 1];
    signal sum[PAYMENTS + 1];
    signal payers[PAYMENTS + 1];
    head[0] <== start;
    sum[0] <== 0;
    payers[0] <== 0;

    component time[PAYMENTS];
    component number[PAYMENTS];
    component link[PAYMENTS];
    component inTime[PAYMENTS];
    signal amount[PAYMENTS];
    signal name[PAYMENTS];
    signal apart[PAYMENTS * (PAYMENTS - 1) / 2 + 1];
    apart[0] <== 1;
    var pair = 0;
    for (var i = 0; i < PAYMENTS; i++) {
        used[i] * (used[i] - 1) === 0;
        counted[i] * (counted[i] - 1) === 0;
        // Only a payment that is part of the chain counts.
        counted[i] * (1 - used[i]) === 0;

        // Two numbers in one place, so both need their range checked. 2^34
        // seconds end in the year 2514.
        time[i] = Num2Bits(34);
        time[i].in <== paidAt[i];
        number[i] = Num2Bits(11);
        number[i].in <== payer[i];
        link[i] = Poseidon(3);
        link[i].inputs[0] <== head[i];
        link[i].inputs[1] <== usd[i];
        link[i].inputs[2] <== paidAt[i] + payer[i] * (1 << 34);
        head[i + 1] <== head[i] + used[i] * (link[i].out - head[i]);

        // The contract refuses a `since` in the future, so it fits as well.
        inTime[i] = GreaterEqThan(34);
        inTime[i].in[0] <== counted[i] * (paidAt[i] - since) + since;
        inTime[i].in[1] <== since;
        inTime[i].out === 1;

        amount[i] <== counted[i] * usd[i];
        sum[i + 1] <== sum[i] + amount[i];

        // Only a counted payment is marked, and no two marked ones have the
        // same payer: the product of all differences is not zero. A payment
        // that is not marked takes part with a number no payer has.
        fresh[i] * (fresh[i] - 1) === 0;
        fresh[i] * (1 - counted[i]) === 0;
        payers[i + 1] <== payers[i] + fresh[i];
        name[i] <== fresh[i] * (payer[i] - (2048 + i)) + (2048 + i);
        for (var j = 0; j < i; j++) {
            apart[pair + 1] <== apart[pair] * (name[i] - name[j]);
            pair++;
        }
    }

    component enough = GreaterEqThan(72);
    enough.in[0] <== sum[PAYMENTS];
    enough.in[1] <== minUsd;
    enough.out === 1;

    signal inverse;
    inverse <-- 1 / apart[pair];
    inverse * apart[pair] === 1;

    // Both sides fit in 6 bits: there are 32 payments, and the contract refuses
    // a larger `minPayers`.
    component different = GreaterEqThan(6);
    different.in[0] <== payers[PAYMENTS];
    different.in[1] <== minPayers;
    different.out === 1;

    component owner = Poseidon(1);
    owner.inputs[0] <== secret;
    component leaf = Poseidon(2);
    leaf.inputs[0] <== owner.out;
    leaf.inputs[1] <== head[PAYMENTS];

    signal node[DEPTH + 1];
    node[0] <== leaf.out;
    component side[DEPTH];
    component up[DEPTH];
    for (var d = 0; d < DEPTH; d++) {
        right[d] * (right[d] - 1) === 0;
        side[d] = MultiMux1(2);
        side[d].c[0][0] <== node[d];
        side[d].c[1][0] <== siblings[d];
        side[d].c[0][1] <== siblings[d];
        side[d].c[1][1] <== node[d];
        side[d].s <== right[d];
        up[d] = Poseidon(2);
        up[d].inputs[0] <== side[d].out[0];
        up[d].inputs[1] <== side[d].out[1];
        node[d + 1] <== up[d].out;
    }
    node[DEPTH] === root;

    // The contract has checked the range of all three numbers.
    component once = Poseidon(3);
    once.inputs[0] <== secret;
    once.inputs[1] <== minUsd + since * (1 << 64) + minPayers * (1 << 98);
    once.inputs[2] <== purpose;
    once.out === nullifier;
}

component main {public [root, minUsd, since, minPayers, purpose, nullifier]} = Income(32, 16);

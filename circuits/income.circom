pragma circom 2.2.0;

include "circomlib/circuits/poseidon.circom";
include "circomlib/circuits/comparators.circom";
include "circomlib/circuits/mux1.circom";

// "I was paid at least `minUsd` through Paidmark since `since`."
//
// The contract `paidmark-income` keeps one hash chain of payments per earner:
//
//   head(0) = 0,  head(n) = Poseidon(head(n-1), usd, paidAt)
//
// and a Merkle tree whose leaves are Poseidon(owner, head), where
// owner = Poseidon(secret). The proof opens one leaf and the last payments of
// its chain, and shows only the root, the amount and the date.
//
// The chain makes it impossible to count a payment twice or to change one.
// Payments before the ones opened here stay behind `start`, which needs no
// check: a different start gives a different head.
template Income(PAYMENTS, DEPTH) {
    signal input root;
    signal input minUsd;
    signal input since;
    // Who the proof is for. It takes no part in the statement; the square
    // below ties it to the proof, so a proof made for one reader fails for another.
    signal input purpose;

    signal input secret;
    signal input start;
    signal input used[PAYMENTS];
    signal input counted[PAYMENTS];
    signal input usd[PAYMENTS];
    signal input paidAt[PAYMENTS];
    signal input siblings[DEPTH];
    signal input right[DEPTH];

    signal head[PAYMENTS + 1];
    signal sum[PAYMENTS + 1];
    head[0] <== start;
    sum[0] <== 0;

    component link[PAYMENTS];
    component inTime[PAYMENTS];
    signal amount[PAYMENTS];
    for (var i = 0; i < PAYMENTS; i++) {
        used[i] * (used[i] - 1) === 0;
        counted[i] * (counted[i] - 1) === 0;
        // Only a payment that is part of the chain counts.
        counted[i] * (1 - used[i]) === 0;

        link[i] = Poseidon(3);
        link[i].inputs[0] <== head[i];
        link[i].inputs[1] <== usd[i];
        link[i].inputs[2] <== paidAt[i];
        head[i + 1] <== head[i] + used[i] * (link[i].out - head[i]);

        // Both sides are below 2^64: `since` is range-checked by the contract,
        // `paidAt` was written into the chain by it.
        inTime[i] = GreaterEqThan(64);
        inTime[i].in[0] <== counted[i] * (paidAt[i] - since) + since;
        inTime[i].in[1] <== since;
        inTime[i].out === 1;

        amount[i] <== counted[i] * usd[i];
        sum[i + 1] <== sum[i] + amount[i];
    }

    component enough = GreaterEqThan(72);
    enough.in[0] <== sum[PAYMENTS];
    enough.in[1] <== minUsd;
    enough.out === 1;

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

    signal bound;
    bound <== purpose * purpose;
}

component main {public [root, minUsd, since, purpose]} = Income(32, 16);

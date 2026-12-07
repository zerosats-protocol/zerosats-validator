pragma circom 2.2.3;

include "circomlib/circuits/poseidon.circom";
include "circomlib/circuits/bitify.circom";
include "circomlib/circuits/comparators.circom";
include "vendor/shielded-ordinals-lib.circom";

// out = 1 exactly when a < b as integers in [0, p). Num2Bits_strict gives the unique canonical 254-bit form of
// each side, and the two 127-bit limbs are compared lexicographically, so no comparison wraps around the field.
template FieldLessThan() {
    signal input a;
    signal input b;
    signal output out;

    component aBits = Num2Bits_strict();
    component bBits = Num2Bits_strict();
    aBits.in <== a;
    bBits.in <== b;
    component aHigh = Bits2Num(127);
    component aLow = Bits2Num(127);
    component bHigh = Bits2Num(127);
    component bLow = Bits2Num(127);
    for (var k = 0; k < 127; k++) {
        aLow.in[k] <== aBits.out[k];
        aHigh.in[k] <== aBits.out[127 + k];
        bLow.in[k] <== bBits.out[k];
        bHigh.in[k] <== bBits.out[127 + k];
    }
    component highLess = LessThan(127);
    highLess.in[0] <== aHigh.out;
    highLess.in[1] <== bHigh.out;
    component highEqual = IsEqual();
    highEqual.in[0] <== aHigh.out;
    highEqual.in[1] <== bHigh.out;
    component lowLess = LessThan(127);
    lowLess.in[0] <== aLow.out;
    lowLess.in[1] <== bLow.out;
    signal lowDecides;
    lowDecides <== highEqual.out * lowLess.out;
    out <== highLess.out + lowDecides;
}

// When enabled = 1, proves that nullifier is absent from the indexed spent-nullifier tree with root nfRoot:
// a leaf (lowValue, lowNextIndex, lowNextValue) is in the tree, lowValue < nullifier, and
// nullifier < lowNextValue or lowNextValue = 0 (the low leaf is the largest).
template NullifierNotSpent(depth) {
    signal input enabled;
    signal input nullifier;
    signal input nfRoot;
    signal input lowValue;
    signal input lowNextIndex;
    signal input lowNextValue;
    signal input pathElements[depth];
    signal input pathIndices[depth];

    component lowLeaf = Poseidon(3);
    lowLeaf.inputs[0] <== lowValue;
    lowLeaf.inputs[1] <== lowNextIndex;
    lowLeaf.inputs[2] <== lowNextValue;
    component tree = MerkleRoot(depth);
    tree.leaf <== lowLeaf.out;
    for (var j = 0; j < depth; j++) {
        tree.pathElements[j] <== pathElements[j];
        tree.pathIndices[j] <== pathIndices[j];
    }
    (tree.root - nfRoot) * enabled === 0;

    component aboveLow = FieldLessThan();
    aboveLow.a <== lowValue;
    aboveLow.b <== nullifier;
    (1 - aboveLow.out) * enabled === 0;

    component belowNext = FieldLessThan();
    belowNext.a <== nullifier;
    belowNext.b <== lowNextValue;
    component nextIsEnd = IsZero();
    nextIsEnd.in <== lowNextValue;
    // OR of two booleans: x + y - x * y.
    signal bothBounds;
    bothBounds <== belowNext.out * nextIsEnd.out;
    signal upperBoundHolds;
    upperBoundHolds <== belowNext.out + nextIsEnd.out - bothBounds;
    (1 - upperBoundHolds) * enabled === 0;
}

// Proves that up to N ZSAT notes in the epoch snapshot tree, all opened by the prover and none spent by the
// snapshot height, sum to at least threshold.
// Public statement order is fixed for the relay:
// root, nfRoot, assetId, groupId, epoch, threshold, groupNf[N], chatPkHash.
template HoldProof(depth, N, groupNullifierDomain, spendNullifierDomain) {
    signal input root;
    signal input nfRoot;
    signal input assetId;
    signal input groupId;
    signal input epoch;
    signal input threshold;
    signal input groupNf[N];
    signal input chatPkHash;

    // Private note openings. cm uses the validator note formula (Transfer2x2): Poseidon5 when s = 0, else Poseidon6.
    signal input sk[N];
    signal input v[N];
    signal input c[N];
    signal input rho[N];
    signal input s[N];
    signal input pathElements[N][depth];
    signal input pathIndices[N][depth];
    // Private low-leaf openings in the spent-nullifier tree, one per slot.
    signal input lowValue[N];
    signal input lowNextIndex[N];
    signal input lowNextValue[N];
    signal input nfPathElements[N][depth];
    signal input nfPathIndices[N][depth];

    component valueBits[N];
    component creditBits[N];
    component ownerHash[N];
    component noteHash5[N];
    component noteHash6[N];
    component saltIsZero[N];
    signal noteLeaf[N];
    component tree[N];
    component isDummy[N];
    signal live[N];
    component groupNfHash[N];
    component spendNfHash[N];
    component notSpent[N];
    signal valueSum[N + 1];

    // Only ZSAT notes (asset 0) are in the snapshot tree; the transfer circuit pins the same asset id.
    assetId === 0;
    valueSum[0] <== 0;

    for (var i = 0; i < N; i++) {
        valueBits[i] = Num2Bits(64);
        valueBits[i].in <== v[i];
        creditBits[i] = Num2Bits(64);
        creditBits[i].in <== c[i];

        // ownerPk = Poseidon(sk), as in the transfer circuit.
        ownerHash[i] = Poseidon(1);
        ownerHash[i].inputs[0] <== sk[i];

        noteHash5[i] = Poseidon(5);
        noteHash5[i].inputs[0] <== assetId;
        noteHash5[i].inputs[1] <== v[i];
        noteHash5[i].inputs[2] <== c[i];
        noteHash5[i].inputs[3] <== ownerHash[i].out;
        noteHash5[i].inputs[4] <== rho[i];
        noteHash6[i] = Poseidon(6);
        noteHash6[i].inputs[0] <== assetId;
        noteHash6[i].inputs[1] <== v[i];
        noteHash6[i].inputs[2] <== c[i];
        noteHash6[i].inputs[3] <== ownerHash[i].out;
        noteHash6[i].inputs[4] <== rho[i];
        noteHash6[i].inputs[5] <== s[i];
        saltIsZero[i] = IsZero();
        saltIsZero[i].in <== s[i];
        noteLeaf[i] <== noteHash6[i].out + saltIsZero[i].out * (noteHash5[i].out - noteHash6[i].out);

        tree[i] = MerkleRoot(depth);
        tree[i].leaf <== noteLeaf[i];
        for (var j = 0; j < depth; j++) {
            tree[i].pathElements[j] <== pathElements[i][j];
            tree[i].pathIndices[j] <== pathIndices[i][j];
        }

        // A zero-value slot is an unused dummy: it skips membership and must publish groupNf = 0.
        isDummy[i] = IsZero();
        isDummy[i].in <== v[i];
        live[i] <== 1 - isDummy[i].out;
        (tree[i].root - root) * live[i] === 0;

        // The domain tag keeps groupNf apart from the spend nullifier Poseidon(sk, rho, 7).
        groupNfHash[i] = Poseidon(5);
        groupNfHash[i].inputs[0] <== groupNullifierDomain;
        groupNfHash[i].inputs[1] <== sk[i];
        groupNfHash[i].inputs[2] <== rho[i];
        groupNfHash[i].inputs[3] <== groupId;
        groupNfHash[i].inputs[4] <== epoch;
        groupNf[i] === groupNfHash[i].out * live[i];

        // spendNf is the validator spend nullifier Poseidon(sk, rho, 7); a live note must not be in the spent tree.
        spendNfHash[i] = Poseidon(3);
        spendNfHash[i].inputs[0] <== sk[i];
        spendNfHash[i].inputs[1] <== rho[i];
        spendNfHash[i].inputs[2] <== spendNullifierDomain;
        notSpent[i] = NullifierNotSpent(depth);
        notSpent[i].enabled <== live[i];
        notSpent[i].nullifier <== spendNfHash[i].out;
        notSpent[i].nfRoot <== nfRoot;
        notSpent[i].lowValue <== lowValue[i];
        notSpent[i].lowNextIndex <== lowNextIndex[i];
        notSpent[i].lowNextValue <== lowNextValue[i];
        for (var j = 0; j < depth; j++) {
            notSpent[i].pathElements[j] <== nfPathElements[i][j];
            notSpent[i].pathIndices[j] <== nfPathIndices[i][j];
        }

        valueSum[i + 1] <== valueSum[i] + v[i];
    }

    // The same note may not fill two live slots.
    component sameNf[N][N];
    signal bothLive[N][N];
    for (var i = 0; i < N; i++) {
        for (var j = i + 1; j < N; j++) {
            sameNf[i][j] = IsEqual();
            sameNf[i][j].in[0] <== groupNf[i];
            sameNf[i][j].in[1] <== groupNf[j];
            bothLive[i][j] <== live[i] * live[j];
            sameNf[i][j].out * bothLive[i][j] === 0;
        }
    }

    // threshold is range-checked so the 66-bit comparison cannot wrap; N * 2^64 fits in 66 bits.
    component thresholdBits = Num2Bits(64);
    thresholdBits.in <== threshold;
    component enough = GreaterEqThan(66);
    enough.in[0] <== valueSum[N];
    enough.in[1] <== threshold;
    enough.out === 1;

    // Quadratic constraint binds the chat key hash into the proof.
    signal chatPkHashSquare;
    chatPkHashSquare <== chatPkHash * chatPkHash;
}

// Domain tag = ASCII "ZSAT_CHAT_GNF_V1" read as a big-endian integer (CHAT_GROUP_NULLIFIER_DOMAIN in core params).
// 7 is the spend-nullifier tag of transfer2x2-referral.circom (TRANSFER_NULLIFIER_TAG in params/consensus.mjs).
component main {public [root, nfRoot, assetId, groupId, epoch, threshold, groupNf, chatPkHash]} =
    HoldProof(32, 4, 120062805301173122989739330562204587569, 7);

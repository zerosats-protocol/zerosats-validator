pragma circom 2.2.3;

include "circomlib/circuits/poseidon.circom";
include "circomlib/circuits/bitify.circom";
include "circomlib/circuits/comparators.circom";
include "vendor/shielded-ordinals-lib.circom";

template Transfer2x2(depth) {
    // Public transaction statement. assetId is shared by all four notes.
    signal input root;
    signal input assetId;
    signal input vPubOut;
    signal input creditsSpent;
    signal input listingMode;
    signal input listingAmount;
    signal input hbody;

    // Private input notes and Merkle witnesses.
    signal input valueIn[2];
    signal input creditsIn[2];
    signal input ownerPkIn[2];
    signal input rhoIn[2];
    signal input sIn[2];
    signal input sk[2];
    signal input pathElements[2][depth];
    signal input pathIndices[2][depth];

    // Private output note data; commitments and nullifiers are public outputs.
    signal input valueOut[2];
    signal input creditsOut[2];
    signal input ownerPkOut[2];
    signal input rhoOut[2];
    signal input sOut[2];
    signal output nfOut[2];
    signal output cmOut[2];
    signal output hbodyAnchor;

    component inValueBits[2];
    component inCreditBits[2];
    component outValueBits[2];
    component outCreditBits[2];
    component ownerHash[2];
    component noteHash5[2];
    component noteHash6[2];
    component noteSaltIsZero[2];
    signal noteLeaf[2];
    component nullifierHash[2];
    component merkle[2];
    component isZero[2];
    component outNoteHash5[2];
    component outNoteHash6[2];
    component outSaltIsZero[2];
    component outRhoHash[2];
    signal outputLeaf[2];
    component listingBits;
    component listingAmountBits;
    component publicValueBits;
    component spentCreditBits;
    component distinctNullifier;

    assetId === 0;

    for (var i = 0; i < 2; i++) {
        inValueBits[i] = Num2Bits(64);
        inValueBits[i].in <== valueIn[i];
        inCreditBits[i] = Num2Bits(64);
        inCreditBits[i].in <== creditsIn[i];
        outValueBits[i] = Num2Bits(64);
        outValueBits[i].in <== valueOut[i];
        outCreditBits[i] = Num2Bits(64);
        outCreditBits[i].in <== creditsOut[i];

        ownerHash[i] = Poseidon(1);
        ownerHash[i].inputs[0] <== sk[i];
        ownerHash[i].out === ownerPkIn[i];

        noteHash5[i] = Poseidon(5);
        noteHash5[i].inputs[0] <== assetId;
        noteHash5[i].inputs[1] <== valueIn[i];
        noteHash5[i].inputs[2] <== creditsIn[i];
        noteHash5[i].inputs[3] <== ownerPkIn[i];
        noteHash5[i].inputs[4] <== rhoIn[i];
        noteHash6[i] = Poseidon(6);
        noteHash6[i].inputs[0] <== assetId;
        noteHash6[i].inputs[1] <== valueIn[i];
        noteHash6[i].inputs[2] <== creditsIn[i];
        noteHash6[i].inputs[3] <== ownerPkIn[i];
        noteHash6[i].inputs[4] <== rhoIn[i];
        noteHash6[i].inputs[5] <== sIn[i];
        noteSaltIsZero[i] = IsZero();
        noteSaltIsZero[i].in <== sIn[i];
        noteLeaf[i] <== noteHash6[i].out + noteSaltIsZero[i].out * (noteHash5[i].out - noteHash6[i].out);

        // Only an empty zero-value, zero-credit dummy may skip membership.
        isZero[i] = IsZero();
        isZero[i].in <== valueIn[i] + creditsIn[i];
        merkle[i] = MerkleRoot(depth);
        merkle[i].leaf <== noteLeaf[i];
        for (var j = 0; j < depth; j++) {
            merkle[i].pathElements[j] <== pathElements[i][j];
            merkle[i].pathIndices[j] <== pathIndices[i][j];
        }
        (1 - isZero[i].out) * (merkle[i].root - root) === 0;

        nullifierHash[i] = Poseidon(3);
        nullifierHash[i].inputs[0] <== sk[i];
        nullifierHash[i].inputs[1] <== rhoIn[i];
        nullifierHash[i].inputs[2] <== 7;
        nfOut[i] <== nullifierHash[i].out;

        outNoteHash5[i] = Poseidon(5);
        outNoteHash5[i].inputs[0] <== assetId;
        outNoteHash5[i].inputs[1] <== valueOut[i];
        outNoteHash5[i].inputs[2] <== creditsOut[i];
        outNoteHash5[i].inputs[3] <== ownerPkOut[i];
        outNoteHash5[i].inputs[4] <== rhoOut[i];
        outNoteHash6[i] = Poseidon(6);
        outNoteHash6[i].inputs[0] <== assetId;
        outNoteHash6[i].inputs[1] <== valueOut[i];
        outNoteHash6[i].inputs[2] <== creditsOut[i];
        outNoteHash6[i].inputs[3] <== ownerPkOut[i];
        outNoteHash6[i].inputs[4] <== rhoOut[i];
        outNoteHash6[i].inputs[5] <== sOut[i];
        outSaltIsZero[i] = IsZero();
        outSaltIsZero[i].in <== sOut[i];
        // 08c N3: every output, dummy included, uses a nonzero salt. Output rho is derivable from the public nullifiers,
        // so a zero salt would let anyone recompute the commitment and link it. Legacy input notes stay spendable.
        outSaltIsZero[i].out === 0;
        outputLeaf[i] <== outNoteHash6[i].out + outSaltIsZero[i].out * (outNoteHash5[i].out - outNoteHash6[i].out);
        cmOut[i] <== outputLeaf[i];
    }

    // Audit M1: each output rho is bound to both input nullifiers and its index, so no two transfer outputs
    // anywhere can share a rho. 6508617716810206809 = TRANSFER_RHO_OUT_DOMAIN in params/consensus.mjs.
    for (var i = 0; i < 2; i++) {
        outRhoHash[i] = Poseidon(4);
        outRhoHash[i].inputs[0] <== 6508617716810206809;
        outRhoHash[i].inputs[1] <== nfOut[0];
        outRhoHash[i].inputs[2] <== nfOut[1];
        outRhoHash[i].inputs[3] <== i;
        outRhoHash[i].out === rhoOut[i];
    }

    distinctNullifier = IsZero();
    distinctNullifier.in <== nfOut[0] - nfOut[1];
    distinctNullifier.out === 0;

    publicValueBits = Num2Bits(64);
    publicValueBits.in <== vPubOut;
    spentCreditBits = Num2Bits(64);
    spentCreditBits.in <== creditsSpent;
    listingBits = Num2Bits(1);
    listingBits.in <== listingMode;
    listingAmountBits = Num2Bits(64);
    listingAmountBits.in <== listingAmount;
    listingMode * (listingAmount - vPubOut) === 0;
    (1 - listingMode) * listingAmount === 0;
    // Review L-1: outside listing mode nothing may leave the note tree publicly. Until this line the circuit relied on
    // the verifier pinning vPubOut = 0 for TRANSFER; with it, listingMode = 0 forces vPubOut = listingAmount = 0 and
    // listingMode = 1 forces vPubOut = listingAmount, so the two public amounts are equal in every accepted proof.
    (1 - listingMode) * vPubOut === 0;

    valueIn[0] + valueIn[1] === valueOut[0] + valueOut[1] + vPubOut;
    creditsIn[0] + creditsIn[1] === creditsOut[0] + creditsOut[1] + creditsSpent;

    // The verifier recomputes SHA-256(canonical transaction serialization) mod p.
    // A constrained public output anchors the proof to the supplied hbody signal.
    hbodyAnchor <== hbody * hbody;
}

component main {public [root, assetId, vPubOut, creditsSpent, listingMode, listingAmount, hbody]} = Transfer2x2(32);

pragma circom 2.2.3;

include "circomlib/circuits/poseidon.circom";

template ClaimOwner() {
    signal input ownerId;
    signal input claimPayloadHash;
    signal input spendSecret;
    signal output claimPayloadHashSquare;

    component ownerHash = Poseidon(1);
    ownerHash.inputs[0] <== spendSecret;
    ownerHash.out === ownerId;

    // Public output makes the claim hash part of the constrained public statement.
    claimPayloadHashSquare <== claimPayloadHash * claimPayloadHash;
}

component main {public [ownerId, claimPayloadHash]} = ClaimOwner();

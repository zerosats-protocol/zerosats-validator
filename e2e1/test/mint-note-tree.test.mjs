import test from "node:test";
import assert from "node:assert/strict";
import { commitmentsForMintNotes } from "../src/mint-note-tree.mjs";

test("mint note tree omits a referral leaf when its reward was burned", () => {
  assert.deepEqual(commitmentsForMintNotes({ buyer: { commitment: "buyer-cm" }, referral: null }), ["buyer-cm"]);
});

test("mint note tree appends an issued referral note after the buyer note", () => {
  assert.deepEqual(commitmentsForMintNotes({ buyer: { commitment: "buyer-cm" }, referral: { commitment: "ref-cm" } }), [
    "buyer-cm",
    "ref-cm",
  ]);
});

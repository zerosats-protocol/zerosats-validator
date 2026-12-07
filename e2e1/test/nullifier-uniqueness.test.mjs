import test from "node:test";
import assert from "node:assert/strict";
import { assertDistinctNullifiers } from "../../packages/zsat-core/src/rules/nullifiers.mjs";
import {
  validateListingProofStatement,
  validateStakeProofStatement,
  validateTransferProofStatement,
} from "../../packages/zsat-core/src/rules/proof-statements.mjs";

test("TRANSFER, LIST and STAKE reject duplicate nullifiers with a specific reason", () => {
  for (const type of ["TRANSFER", "LIST", "STAKE"]) {
    assert.throws(
      () => assertDistinctNullifiers(type, ["17", "17"]),
      new RegExp(`${type} proof contains duplicate nullifiers`),
    );
    assert.doesNotThrow(() => assertDistinctNullifiers(type, ["17", "19"]));
  }
});

test("formal TRANSFER, LIST and STAKE statements reject duplicate nullifiers", () => {
  const common = {
    hbody: "2",
    noteRoot: "7",
    changeCiphertextHex: "ab".repeat(176),
  };
  const listingSignals = ["17", "17", "3", "4", "4", "7", "0", "9", "0", "1", "9", "2"];
  const transferSignals = ["17", "17", "3", "4", "4", "7", "0", "0", "1", "0", "0", "2"];

  assert.throws(
    () => validateListingProofStatement({ payload: { ...common, vPubOutAtomic: "9" }, signals: listingSignals }),
    { message: "LIST proof contains duplicate nullifiers" },
  );
  assert.throws(
    () => validateStakeProofStatement({ payload: { ...common, stakeAtomic: "9" }, signals: listingSignals }),
    { message: "STAKE proof contains duplicate nullifiers" },
  );
  assert.throws(
    () =>
      validateTransferProofStatement({
        payload: {
          hbody: "2",
          root: "7",
          creditsSpent: 1,
          ciphertextsHex: ["00".repeat(176), "11".repeat(176)],
        },
        signals: transferSignals,
      }),
    { message: "TRANSFER proof contains duplicate nullifiers" },
  );
});

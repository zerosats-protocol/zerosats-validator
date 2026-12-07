import test from "node:test";
import assert from "node:assert/strict";
import { assertReplayCounts, countReplayEvents, FORMAL_TRANSACTION_TYPES } from "../src/replay-summary.mjs";

test("replay count assertion rejects an acceptance count mismatch and reports the difference", () => {
  const expected = {
    acceptedByType: { MINT: 2 },
    rejectedByReason: {},
  };
  const actual = countReplayEvents([{ type: "MINT", accepted: true }]);

  assert.throws(() => assertReplayCounts(actual, expected), /acceptedByType: expected \{"MINT":2\}, got \{"MINT":1\}/);
});

test("formal replay type list has ten active transaction types", () => {
  assert.deepEqual(FORMAL_TRANSACTION_TYPES, [
    "MINT",
    "TRANSFER",
    "LIST",
    "BUY",
    "CANCEL",
    "CLAIM",
    "STAKE",
    "DIGEST",
    "UNSTAKE",
    "VOUCHER_BUY",
  ]);
});

test("full coverage assertion names every active formal type that is missing", () => {
  const actual = countReplayEvents([{ type: "MINT", accepted: true }]);
  assert.throws(
    () => assertReplayCounts(actual, { ...actual, requireFullCoverage: true }),
    /replay formal transaction coverage missing: BUY, CANCEL, CLAIM, DIGEST, LIST, STAKE, TRANSFER, UNSTAKE/,
  );
});

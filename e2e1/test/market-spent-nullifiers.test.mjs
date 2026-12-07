import test from "node:test";
import assert from "node:assert/strict";
import { markNullifiersSpent } from "../../packages/zsat-core/src/state/market-spent-nullifiers.mjs";

test("a spend records its nullifiers in the ledger and emits the /notes/scan event once", () => {
  const ledger = { spentNullifiers: new Set() };
  const events = [];
  markNullifiersSpent({
    ledger,
    nullifiers: [101n, "202"],
    events,
    event: { type: "TRANSFER", txid: "aa".repeat(32), txIndex: 0, accepted: true },
  });
  assert.deepEqual([...ledger.spentNullifiers], ["101", "202"]);
  assert.deepEqual(events, [
    { type: "TRANSFER", txid: "aa".repeat(32), txIndex: 0, accepted: true, nullifiers: ["101", "202"] },
  ]);
});

test("a nullifier already in the ledger is refused with each type's published reason, before any change", () => {
  for (const [type, reason] of [
    ["TRANSFER", "TRANSFER reuses a spent note nullifier"],
    ["LIST", "LIST proof reuses a spent note nullifier"],
    ["STAKE", "STAKE proof reuses a spent note nullifier"],
  ]) {
    const ledger = { spentNullifiers: new Set(["101"]) };
    const events = [];
    assert.throws(
      () => markNullifiersSpent({ ledger, nullifiers: ["202", "101"], events, event: { type, accepted: true } }),
      { message: reason },
    );
    assert.deepEqual([...ledger.spentNullifiers], ["101"]);
    assert.deepEqual(events, []);
  }
});

test("a nullifier repeated inside one spend is recorded once, as before the shared writer (no new rule)", () => {
  const ledger = { spentNullifiers: new Set() };
  const events = [];
  markNullifiersSpent({ ledger, nullifiers: ["303", "303"], events, event: { type: "STAKE", accepted: true } });
  assert.deepEqual([...ledger.spentNullifiers], ["303"]);
  assert.deepEqual(events[0].nullifiers, ["303", "303"]);
});

test("a spend type without a published reason is a programming error", () => {
  assert.throws(
    () =>
      markNullifiersSpent({
        ledger: { spentNullifiers: new Set() },
        nullifiers: ["1"],
        events: [],
        event: { type: "FAKE_SPEND" },
      }),
    /unknown spend type FAKE_SPEND/,
  );
});

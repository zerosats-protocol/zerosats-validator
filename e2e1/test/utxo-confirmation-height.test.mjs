import test from "node:test";
import assert from "node:assert/strict";
import { confirmedHeightFromTip } from "../scripts/lib/utxo-confirmation-height.mjs";

test("confirmed UTXO height is derived from tip and inclusive confirmation count", () => {
  assert.equal(confirmedHeightFromTip(100, 1), 100);
  assert.equal(confirmedHeightFromTip(100, 100), 1);
});

test("confirmed UTXO height rejects malformed RPC heights and confirmation counts", () => {
  assert.throws(() => confirmedHeightFromTip(-1, 1), {
    name: "TypeError",
    message: "tip height must be a non-negative safe integer",
  });
  assert.throws(() => confirmedHeightFromTip(100, 0), {
    name: "TypeError",
    message: "confirmations must be a positive safe integer",
  });
  assert.throws(() => confirmedHeightFromTip(0, 2), {
    name: "TypeError",
    message: "confirmations cannot exceed the available chain height",
  });
});

import test from "node:test";
import assert from "node:assert/strict";
import { assertSingleKindRecipientNote } from "../src/transfer-recipient-policy.mjs";

test("08b2 recipient notes carry ZSAT or privacy credits, never both", () => {
  assert.deepEqual(assertSingleKindRecipientNote("100000000", 0), { valueAtomic: 100000000n, credits: 0n });
  assert.deepEqual(assertSingleKindRecipientNote(0n, "1"), { valueAtomic: 0n, credits: 1n });
  assert.throws(() => assertSingleKindRecipientNote("1", 1), /either ZSAT or privacy credits, not both/);
  assert.throws(() => assertSingleKindRecipientNote("0", 0), /must carry ZSAT or privacy credits/);
  assert.throws(() => assertSingleKindRecipientNote("-1", 0), /value must be non-negative/);
  assert.throws(() => assertSingleKindRecipientNote("0", -1), /credits must be non-negative/);
  assert.throws(() => assertSingleKindRecipientNote("0x1", 0), /value must be an integer/);
  assert.throws(() => assertSingleKindRecipientNote("0", 1.5), /credits must be an integer/);
  assert.throws(() => assertSingleKindRecipientNote(undefined, 1), /value must be an integer/);
});

import test from "node:test";
import assert from "node:assert/strict";
import { Bytes } from "../../packages/zsat-core/src/encoding/bytes.mjs";

test("byte helpers reject malformed hex, non-ASCII and out-of-range writes", () => {
  assert.throws(() => Bytes.from("a", "hex"), /complete byte pairs/);
  assert.throws(() => Bytes.from("0g", "hex"), /complete byte pairs/);
  assert.throws(() => Bytes.from("ñ", "ascii"), /non-ASCII/);
  assert.throws(() => Bytes.from([0xff]).toString("ascii"), /non-ASCII/);
  assert.throws(() => Bytes.alloc(2).writeUInt16LE(0x1_0000), /fit u16/);
  assert.throws(() => Bytes.alloc(2).writeUInt8(-1), /fit u8/);
  assert.throws(() => Bytes.alloc(2).writeBigUInt64LE(1n), /out of bounds/);
});

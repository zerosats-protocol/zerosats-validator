import test from "node:test";
import assert from "node:assert/strict";
import { attachAgreedDisplaySourceData, compareNoteScanBlocks } from "../src/note-scan-agreement.mjs";

const buyRecord = (sourceData) => ({
  leafIndex: 0,
  commitment: "123",
  txid: "aa".repeat(32),
  type: "BUY",
  sourceData: {
    listingTxid: "bb".repeat(32),
    lotIndex: 0,
    buyerPk: "7",
    buyerKeyIndex: "9",
    valueAtomic: "100",
    ...sourceData,
  },
});
const block = (sourceData) => ({ height: 5, newCommitments: [buyRecord(sourceData)] });
const agreedPrice = (nodeBlocks) =>
  attachAgreedDisplaySourceData(
    [block({})],
    nodeBlocks.map((nodeBlock) => [nodeBlock]),
  )[0].newCommitments[0].sourceData.unitPriceSats;

test("a unit price every scanned node reports identically is kept", () => {
  assert.equal(agreedPrice([block({ unitPriceSats: "8" }), block({ unitPriceSats: "8" })]), "8");
});

test("a single scanned node's unit price is kept", () => {
  assert.equal(agreedPrice([block({ unitPriceSats: "8" })]), "8");
});

test("nodes that disagree on the unit price leave it out", () => {
  assert.equal(agreedPrice([block({ unitPriceSats: "8" }), block({ unitPriceSats: "9" })]), undefined);
});

test("an older node without the field leaves it out, whichever node is first", () => {
  assert.equal(agreedPrice([block({ unitPriceSats: "8" }), block({})]), undefined);
  assert.equal(agreedPrice([block({}), block({ unitPriceSats: "8" })]), undefined);
});

test("a noncanonical unit price is never kept", () => {
  for (const value of ["08", "-1", "8.5", 8]) {
    assert.equal(agreedPrice([block({ unitPriceSats: value }), block({ unitPriceSats: value })]), undefined);
  }
});

test("mixed old and new nodes still agree: the display field is not compared", () => {
  assert.doesNotThrow(() =>
    compareNoteScanBlocks([block({})], [block({ unitPriceSats: "8" })], (code) => new Error(code)),
  );
  // A real identification field still is.
  assert.throws(
    () =>
      compareNoteScanBlocks([block({})], [block({ valueAtomic: "101" })], (code) =>
        Object.assign(new Error(code), { code }),
      ),
    { code: "NOTE_SCAN_IDENTIFICATION_MISMATCH" },
  );
});

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { assignListingNode } from "../../packages/zsat-core/src/index.mjs";

const txid = (value) => value.toString(16).padStart(64, "0");
const candidates = (count) =>
  Array.from({ length: count }, (_, index) => ({
    stakeTxid: txid(index + 1),
    nodePayoutScriptHex: `5120${txid(index + 1)}`,
  }));

test("LIST node assignment fixed vectors use internal hash bytes and big-endian seed", () => {
  const vectors = [
    { block: 1, listing: 2, count: 3, index: 0, stake: 1 },
    { block: 3, listing: 5, count: 5, index: 4, stake: 5 },
    { block: 7, listing: 11, count: 4, index: 1, stake: 2 },
    { block: 13, listing: 17, count: 7, index: 1, stake: 2 },
    { block: 19, listing: 23, count: 10, index: 0, stake: 1 },
  ];
  for (const vector of vectors) {
    const blockHashInternal = Buffer.from(txid(vector.block), "hex").reverse();
    const listingTxidInternal = Buffer.from(txid(vector.listing), "hex").reverse();
    const seed = createHash("sha256")
      .update("ZSAT-NODE-ASSIGN-v1\0", "utf8")
      .update(blockHashInternal)
      .update(listingTxidInternal)
      .digest();
    const independentIndex = Number(BigInt(`0x${seed.toString("hex")}`) % BigInt(vector.count));
    const result = assignListingNode({
      candidates: candidates(vector.count),
      blockHash: txid(vector.block),
      listingTxid: txid(vector.listing),
    });
    assert.deepEqual(result, {
      index: vector.index,
      node: candidates(vector.count)[vector.index],
    });
    assert.equal(independentIndex, vector.index);
    assert.equal(result.index, independentIndex);
    assert.equal(result.node.stakeTxid, candidates(vector.count)[independentIndex].stakeTxid);
    assert.equal(result.node.stakeTxid, txid(vector.stake));
  }
});

test("empty candidates assign no node; one candidate selects index zero", () => {
  assert.deepEqual(assignListingNode({ candidates: [], blockHash: txid(1), listingTxid: txid(2) }), {
    index: null,
    node: null,
  });
  assert.deepEqual(assignListingNode({ candidates: candidates(1), blockHash: txid(1), listingTxid: txid(2) }), {
    index: 0,
    node: candidates(1)[0],
  });
});

test("candidate input order does not affect the selected stake", () => {
  const sorted = candidates(5);
  const reversed = [...sorted].reverse();
  assert.deepEqual(assignListingNode({ candidates: reversed, blockHash: txid(3), listingTxid: txid(5) }), {
    index: 4,
    node: sorted[4],
  });
  assert.deepEqual(reversed, [...sorted].reverse());
});

test("reversing displayed hash bytes changes the fixed byte-order vector", () => {
  const reversedBlockHash = Buffer.from(txid(3), "hex").reverse().toString("hex");
  const reversedListingTxid = Buffer.from(txid(5), "hex").reverse().toString("hex");
  assert.deepEqual(
    assignListingNode({
      candidates: candidates(5),
      blockHash: reversedBlockHash,
      listingTxid: reversedListingTxid,
    }),
    { index: 1, node: candidates(5)[1] },
  );
});

test("100,000 distinct SHA-256 seeds spread across ten equal-weight nodes", () => {
  const counts = Array(10).fill(0);
  const nodes = candidates(10);
  for (let counter = 0; counter < 100_000; counter += 1) {
    const result = assignListingNode({ candidates: nodes, blockHash: txid(42), listingTxid: txid(counter) });
    assert.equal(Number.isInteger(result.index), true);
    counts[result.index] += 1;
  }
  for (const count of counts) {
    assert.ok(count >= 9_500 && count <= 10_500, `count ${count} outside [9500, 10500]`);
  }
});

test("hashes and stake txids must be canonical 32-byte hex", () => {
  assert.throws(() => assignListingNode({ candidates: candidates(1), blockHash: "00", listingTxid: txid(2) }), {
    code: "INVALID_NODE_ASSIGNMENT_HASH",
  });
  assert.throws(() => assignListingNode({ candidates: candidates(1), blockHash: txid(1), listingTxid: "gg" }), {
    code: "INVALID_NODE_ASSIGNMENT_HASH",
  });
  assert.throws(
    () =>
      assignListingNode({
        candidates: [{ stakeTxid: "00" }],
        blockHash: txid(1),
        listingTxid: txid(2),
      }),
    { code: "INVALID_NODE_ASSIGNMENT_STAKE_TXID" },
  );
  assert.throws(
    () =>
      assignListingNode({ candidates: [candidates(1)[0], candidates(1)[0]], blockHash: txid(1), listingTxid: txid(2) }),
    { code: "DUPLICATE_NODE_ASSIGNMENT_STAKE_TXID" },
  );
});

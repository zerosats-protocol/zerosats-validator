import assert from "node:assert/strict";
import test from "node:test";
import { computeNoteTreePath, computeNoteTreeRoot } from "../../packages/zsat-core/src/rules/note-tree.mjs";
import { MARKET_PAYLOAD_MAX_BYTES } from "../../packages/zsat-core/src/encoding/market-payload-types.mjs";
import { MAX_API_RESPONSE_BYTES } from "../node-api/server.mjs";
import { blockHashFor, chainOf, marketBlock, startNode } from "./helpers/node-api-fixture.mjs";

// A transaction that carries a ZSAT-prefixed payload no rule accepts. Anyone can pay for one on the live chain.
function junkPayloadTransaction(index, byteLength) {
  return {
    txid: `${(0xbad00000 + index).toString(16)}`.padEnd(64, "0"),
    inputs: [],
    outputs: [{ sats: 546, scriptHex: `0014${"b2".repeat(20)}` }],
    zsat_payload_hex: "5a534154".padEnd(byteLength * 2, "ab"),
  };
}

function chainWithJunkBlock(junkTransactions) {
  const chain = chainOf(3);
  chain[1] = { ...chain[1], transactions: [...chain[1].transactions, ...junkTransactions] };
  chain[2] = { ...marketBlock(2, "a"), previous_hash: chain[1].hash };
  return chain;
}

test("B2: oversized junk payloads in one block cannot make /notes/scan answer 413", async () => {
  // Two 700 KB payloads: 2.8 MB of hex, over the 2 MB response cap, and both are invalid by size.
  const junk = [0, 1].map((index) => junkPayloadTransaction(index, 700_000));
  const node = await startNode(chainWithJunkBlock(junk));
  try {
    const scan = await node.get("/notes/scan?fromHeight=1&limit=1");
    assert.equal(scan.status, 200);
    const stored = scan.body.blocks[0].payloads.map((payload) => payload.payloadHex.length / 2);
    assert.ok(
      stored.every((bytes) => bytes <= MARKET_PAYLOAD_MAX_BYTES),
      "no payload above the protocol maximum is kept",
    );
  } finally {
    await node.close();
  }
});

test("B2: many payloads that fit the size limit but decode to nothing are not served", async () => {
  // Forty 64 KB payloads: each is within the size limit, together 5.2 MB of hex.
  const junk = Array.from({ length: 40 }, (unused, index) => junkPayloadTransaction(index, MARKET_PAYLOAD_MAX_BYTES));
  const node = await startNode(chainWithJunkBlock(junk));
  try {
    const scan = await node.get("/notes/scan?fromHeight=0&limit=144");
    assert.equal(scan.status, 200);
    const total = scan.body.blocks.reduce((sum, block) => sum + block.payloads.length, 0);
    assert.ok(total <= 3, "only the three real MINT payloads remain");
  } finally {
    await node.close();
  }
});

test("B2: a page ends before the response cap and the next page continues at nextHeight", async () => {
  const node = await startNode(chainOf(6));
  try {
    // Inflate each stored record the way a block full of valid payloads would (about 600 KB per block).
    await node.follower.read((snapshot) => {
      for (const record of snapshot.blockRecords.values()) {
        record.payloads.push({ txid: "cd".repeat(32), txIndex: 9, payloadHex: "ab".repeat(300_000) });
      }
    });
    const heights = [];
    let fromHeight = 0;
    let pages = 0;
    while (fromHeight !== null) {
      const page = await node.get(`/notes/scan?fromHeight=${fromHeight}&limit=144`);
      assert.equal(page.status, 200, `page at ${fromHeight}`);
      assert.ok(page.body.blocks.length >= 1);
      heights.push(...page.body.blocks.map((block) => block.height));
      fromHeight = page.body.nextHeight;
      pages += 1;
      assert.ok(pages < 20);
    }
    assert.deepEqual(heights, [0, 1, 2, 3, 4, 5]);
    assert.ok(pages > 1, "the six 600 KB blocks do not fit one page");
  } finally {
    await node.close();
  }
});

test("B6: /merkle/path does not block the event loop and is not recomputed per request", async () => {
  const node = await startNode(chainOf(2));
  try {
    const leafCount = 8_000;
    let leaves;
    let tipRecord;
    await node.follower.read((snapshot) => {
      leaves = snapshot.ledger.noteCommitments;
      for (let index = leaves.length; index < leafCount; index += 1) {
        leaves.push(String(1_000_000 + index));
        snapshot.commitmentLeafIndex.set(String(1_000_000 + index), index);
      }
      tipRecord = snapshot.blockRecords.get(snapshot.height);
    });
    // The chain records the root of its tree after each block; the injected leaves need theirs.
    tipRecord.noteRoot = await computeNoteTreeRoot(leaves);
    // A request that hashes the whole tree in one go lets no timer fire; one that yields lets many fire.
    let ticks = 0;
    const ticker = setInterval(() => (ticks += 1), 5);
    const startedFirst = performance.now();
    const first = await node.get(`/merkle/path/${1_000_000 + leafCount - 1}`);
    const firstMs = performance.now() - startedFirst;
    const ticksDuringFirst = ticks;
    const startedSecond = performance.now();
    const second = await node.get(`/merkle/path/${1_000_000 + leafCount - 2}`);
    const secondMs = performance.now() - startedSecond;
    clearInterval(ticker);
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(first.body.root, second.body.root);
    assert.equal(first.body.root, tipRecord.noteRoot);
    const reference = await computeNoteTreePath(leaves, leafCount - 2);
    assert.deepEqual(
      [second.body.pathElements, second.body.pathIndices, second.body.root],
      [reference.pathElements, reference.pathIndices, reference.root],
    );
    assert.ok(ticksDuringFirst >= 10, `the event loop ran ${ticksDuringFirst} timers while the first path was built`);
    assert.ok(
      secondMs < Math.max(150, firstMs / 5),
      `second path took ${Math.round(secondMs)} ms, first ${Math.round(firstMs)} ms`,
    );
  } finally {
    await node.close();
  }
});

test("B6: /status-view with thousands of listings answers 200 and repeats come from the cache", async () => {
  const node = await startNode(chainOf(2));
  try {
    await node.follower.read((snapshot) => {
      for (let index = 0; index < 3000; index += 1) {
        const id = index.toString(16).padStart(64, "0");
        snapshot.ledger.listings.set(id, {
          id,
          nodePayoutScriptHex: `5120${"77".repeat(32)}`,
          sellerRefundPk: "123",
          sellerRefundViewPkHex: "22".repeat(32),
          rulesVersion: 1,
          lots: Array.from({ length: 4 }, (unused, lotIndex) => ({
            lotIndex,
            unitPriceSats: 80,
            priceSats: 80_000n,
            valueAtomic: "1000",
            status: "open",
            anchorOutpoint: `${id}:${lotIndex}`,
            anchorScriptHex: `5120${"88".repeat(32)}`,
          })),
        });
      }
    });
    for (const path of ["/status", "/status-view"]) {
      const response = await node.get(path);
      assert.equal(response.status, 200, `${path} answered ${response.status}`);
      if (path === "/status-view") {
        assert.ok(JSON.stringify(response.body).length > MAX_API_RESPONSE_BYTES, "the fixture is over the small cap");
      }
    }
    const started = performance.now();
    for (let repeat = 0; repeat < 20; repeat += 1) assert.equal((await node.get("/status-view")).status, 200);
    // Parsing the body in the test costs most of this; building and serializing it 20 times over would cost far more.
    assert.ok(performance.now() - started < 20_000);
  } finally {
    await node.close();
  }
});

test("a same-height reorg to a block with the same state root is not answered from the snapshot cache", async () => {
  const chain = chainOf(3);
  const node = await startNode(chain);
  try {
    const before = (await node.get("/status")).body;
    assert.equal(before.blockHash, chain[2].hash.toLowerCase());
    // The same transactions under another hash: height and state root stay, only the tip block hash changes.
    const replacement = { ...chain[2], hash: blockHashFor(2, "b") };
    node.blockSource.chain = [chain[0], chain[1], replacement];
    await node.follower.sync();
    const after = (await node.get("/status")).body;
    assert.deepEqual([after.height, after.stateRoot], [before.height, before.stateRoot]);
    assert.equal(after.blockHash, replacement.hash.toLowerCase());
    assert.equal((await node.get("/status-view")).body.blockHash, replacement.hash.toLowerCase());
  } finally {
    await node.close();
  }
});

// Wallet scan v2: every block record carries scanAcc. Two nodes that replay the same chain from the start hold the same
// value at every height, a wallet recomputes it from the /notes/scan wire JSON alone, and a reorg recomputes it from
// the fork exactly as a node that only ever saw the new branch.
import test from "node:test";
import assert from "node:assert/strict";
import { scanAccOverBlocks, scanAccSeed } from "../src/scan-accumulator.mjs";
import { createChainFollower } from "../node-api/chain-follower.mjs";
import { chainOf, startNode } from "./helpers/node-api-fixture.mjs";
import { ruleVersionsFor } from "../../packages/zsat-core/src/params/rule-versions.mjs";

const RULE_VERSIONS = ruleVersionsFor("regtest");

// All /notes/scan blocks a node serves, read page by page over HTTP as a wallet does.
async function scanAll(node) {
  const blocks = [];
  let fromHeight = 0;
  for (;;) {
    const { status, body } = await node.get(`/notes/scan?fromHeight=${fromHeight}&limit=7`);
    assert.equal(status, 200);
    blocks.push(...body.blocks);
    if (body.nextHeight === null) return blocks;
    fromHeight = body.nextHeight;
  }
}

function recomputed(blocks) {
  let scanAcc = scanAccSeed("regtest");
  return blocks.map((block) => {
    scanAcc = scanAccOverBlocks(scanAcc, [block]);
    return scanAcc;
  });
}

test("two nodes replaying one chain hold the same scanAcc at every height; a wallet recomputes it", async () => {
  const chain = chainOf(30);
  const first = await startNode(chain);
  const second = await startNode(chainOf(30));
  try {
    const firstBlocks = await scanAll(first);
    const secondBlocks = await scanAll(second);
    assert.equal(firstBlocks.length, 30);
    const firstValues = firstBlocks.map((block) => block.scanAcc);
    assert.deepEqual(
      secondBlocks.map((block) => block.scanAcc),
      firstValues,
    );
    assert.ok(firstValues.every((value) => /^[0-9a-f]{64}$/.test(value)));
    assert.equal(new Set(firstValues).size, 30);
    // The wallet's recomputation from the wire JSON alone gives the node's value at every height.
    assert.deepEqual(recomputed(firstBlocks), firstValues);
  } finally {
    await first.close();
    await second.close();
  }
});

test("a lying page (a block's nullifier or mint dropped) no longer recomputes to the honest value", async () => {
  const node = await startNode(chainOf(12));
  try {
    const blocks = await scanAll(node);
    const honest = recomputed(blocks).at(-1);
    assert.equal(honest, blocks.at(-1).scanAcc);
    const withoutMint = blocks.map((block, index) => (index === 4 ? { ...block, mints: [] } : block));
    assert.notEqual(recomputed(withoutMint).at(-1), honest);
    const withExtraNullifier = blocks.map((block, index) =>
      index === 6 ? { ...block, nullifiers: [...block.nullifiers, "1"] } : block,
    );
    assert.notEqual(recomputed(withExtraNullifier).at(-1), honest);
    const withoutBlock = blocks.filter((block, index) => index !== 8);
    assert.notEqual(recomputed(withoutBlock).at(-1), honest);
  } finally {
    await node.close();
  }
});

test("after a reorg scanAcc continues from the fork, as on a node that only saw the new branch", async () => {
  const node = await startNode(chainOf(25));
  const branchB = chainOf(28, (height) => (height < 18 ? "a" : "b"));
  const fresh = await startNode(chainOf(28, (height) => (height < 18 ? "a" : "b")));
  try {
    const before = await scanAll(node);
    node.blockSource.chain = branchB;
    await node.follower.sync();
    const after = await scanAll(node);
    assert.equal(after.length, 28);
    assert.deepEqual(
      after.slice(0, 18).map((block) => block.scanAcc),
      before.slice(0, 18).map((block) => block.scanAcc),
    );
    assert.notEqual(after[18].scanAcc, before[18].scanAcc);
    assert.deepEqual(
      after.map((block) => block.scanAcc),
      (await scanAll(fresh)).map((block) => block.scanAcc),
    );
    assert.deepEqual(
      recomputed(after),
      after.map((block) => block.scanAcc),
    );
  } finally {
    await node.close();
    await fresh.close();
  }
});

// A minimal chain state whose records start at `firstHeight`, as on a follower restored from a checkpoint.
function followerFrom(firstHeight, network) {
  const chainState = {
    height: firstHeight - 1,
    ledger: {
      noteCommitments: [],
      refundLedger: [],
      noteTreeRoot: "root",
      mintedAtomic: 0n,
      circulatingAtomic: 0n,
      burnedAtomic: 0n,
      spentNullifiers: new Set(),
      listings: new Map(),
    },
    nodeLedger: { ruleVersions: RULE_VERSIONS, stakes: new Map() },
    lastBlockEvents: [],
    stateRoot: "00".repeat(32),
    async apply(block) {
      this.height = block.height;
    },
    async rollbackTo(height) {
      this.height = height;
    },
  };
  const hashAt = (height) => height.toString(16).padStart(64, "0");
  const tip = firstHeight + 2;
  const blockSource = {
    getTipHeight: async () => tip,
    getBlockHash: async (height) => hashAt(height),
    getMarketBlock: async (height) => ({
      height,
      hash: hashAt(height),
      previous_hash: hashAt(height - 1),
      transactions: [],
    }),
  };
  return createChainFollower({
    chainState,
    blockSource,
    network,
    ...(firstHeight > 0 ? { checkpointHash: hashAt(firstHeight - 1) } : {}),
  });
}

test("records carry scanAcc only on a follower that starts at the network's replay height", async () => {
  const fromStart = followerFrom(0, "regtest");
  await fromStart.sync();
  const startRecords = await fromStart.read((snapshot) => [...snapshot.blockRecords.values()]);
  assert.equal(startRecords.length, 3);
  assert.ok(startRecords.every((record) => /^[0-9a-f]{64}$/.test(record.scanAcc)));

  // Restored from a checkpoint above the replay height: the value there is unknown, so no record carries one.
  const fromCheckpoint = followerFrom(10, "regtest");
  await fromCheckpoint.sync();
  const checkpointRecords = await fromCheckpoint.read((snapshot) => [...snapshot.blockRecords.values()]);
  assert.equal(checkpointRecords.length, 3);
  assert.ok(checkpointRecords.every((record) => record.scanAcc === undefined));

  // Without a network the follower does not compute it either.
  const withoutNetwork = followerFrom(0, null);
  await withoutNetwork.sync();
  const plainRecords = await withoutNetwork.read((snapshot) => [...snapshot.blockRecords.values()]);
  assert.ok(plainRecords.every((record) => record.scanAcc === undefined));
});

test("/notes/scan-commitment matches what a wallet recomputes from another node's /notes/scan pages", async () => {
  const scanned = await startNode(chainOf(20));
  const other = await startNode(chainOf(20));
  try {
    const blocks = await scanAll(scanned);
    const values = recomputed(blocks);
    for (const height of [0, 7, 19]) {
      const { status, body } = await other.get(`/notes/scan-commitment/${height}`);
      assert.equal(status, 200);
      assert.deepEqual(body, {
        version: 1,
        height,
        hash: blocks[height].hash,
        stateRoot: blocks[height].stateRoot,
        noteRoot: String(blocks[height].noteRoot),
        scanAcc: values[height],
      });
    }
    assert.equal((await other.get("/notes/scan-commitment/20")).status, 404);
    assert.equal((await other.get("/notes/scan-commitment/abc")).status, 404);
  } finally {
    await scanned.close();
    await other.close();
  }
});

test("a scanAcc error never stops the node: one log line, no scanAcc from that height, following goes on", async () => {
  const logged = [];
  let calls = 0;
  const failing = await startNode(chainOf(12), {
    followerOptions: {
      scanAccStep: (previous, block) => {
        calls += 1;
        if (block.height === 5) throw new TypeError("scan record numbers must be safe integers");
        return scanAccOverBlocks(previous, [block]);
      },
      logScanAccError: (message) => logged.push(message),
    },
  });
  const healthy = await startNode(chainOf(12));
  try {
    assert.equal(failing.chainState.height, 11);
    assert.equal(failing.chainState.stateRoot, healthy.chainState.stateRoot);
    const blocks = await scanAll(failing);
    assert.equal(blocks.length, 12);
    const healthyBlocks = await scanAll(healthy);
    assert.deepEqual(
      blocks.slice(0, 5).map((block) => block.scanAcc),
      healthyBlocks.slice(0, 5).map((block) => block.scanAcc),
    );
    assert.ok(blocks.slice(5).every((block) => block.scanAcc === undefined));
    assert.equal(logged.length, 1);
    assert.match(logged[0], /scanAcc stopped at height 5/);
    assert.equal(calls, 6, "no further scanAcc steps after the failure");
    assert.equal((await failing.get("/notes/scan-commitment/4")).status, 200);
    assert.equal((await failing.get("/notes/scan-commitment/5")).status, 404);
    assert.equal((await failing.get("/notes/scan-commitment/11")).status, 404);
    assert.equal((await failing.get("/status")).body.scanAccStoppedAtHeight, 5);
    assert.equal((await healthy.get("/status")).body.scanAccStoppedAtHeight, null);
    // It keeps following new blocks.
    failing.blockSource.chain = chainOf(15);
    await failing.follower.sync();
    assert.equal(failing.chainState.height, 14);
    healthy.blockSource.chain = chainOf(15);
    await healthy.follower.sync();
    assert.equal(failing.chainState.stateRoot, healthy.chainState.stateRoot);
  } finally {
    await failing.close();
    await healthy.close();
  }
});

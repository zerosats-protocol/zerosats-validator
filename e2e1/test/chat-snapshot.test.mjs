import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { CHAT_SNAPSHOT_TREE_DEPTH } from "../../packages/zsat-core/src/params/chat-snapshot.mjs";
import { BN254_SCALAR_MODULUS } from "../../packages/zsat-core/src/params/consensus.mjs";
import { poseidonFieldHash } from "../../packages/zsat-core/src/rules/note-primitives.mjs";
import { computeNoteTreeRoot } from "../../packages/zsat-core/src/rules/note-tree.mjs";
import {
  buildChatSnapshotTree,
  chatEpochOfHeight,
  chatPkHash,
  chatSnapshotHeight,
  chatSnapshotPath,
  decodeChatFieldRow,
  encodeChatFieldRow,
} from "../../packages/zsat-core/src/rules/chat-snapshot.mjs";
import { buildChatNullifierTree } from "../../packages/zsat-core/src/rules/chat-nullifier-tree.mjs";
import {
  createChatSnapshotIndex,
  recordChatSnapshotBlock,
  rollbackChatSnapshotIndex,
} from "../../packages/zsat-core/src/state/chat-snapshot-index.mjs";
import { createChatSnapshotApi } from "../src/chat-snapshot-api.mjs";

const golden = JSON.parse(await readFile(new URL("../fixtures/chat-snapshot/golden.json", import.meta.url), "utf8"));

async function goldenLeaves(count) {
  const leaves = [];
  for (let i = 1; i <= count; i++) leaves.push(await poseidonFieldHash([i]));
  return leaves;
}

test("chat snapshot tree reproduces every golden root and path", async () => {
  assert.equal(golden.depth, CHAT_SNAPSHOT_TREE_DEPTH);
  assert.equal(CHAT_SNAPSHOT_TREE_DEPTH, 32);
  assert.equal(golden.epochBlocks, 1008);
  assert.deepEqual(
    golden.cases.map(({ n }) => n),
    [0, 1, 2, 3, 5, 1000],
  );
  for (const goldenCase of golden.cases) {
    const leaves = await goldenLeaves(goldenCase.n);
    const tree = await buildChatSnapshotTree(leaves);
    assert.equal(tree.root.toString(), goldenCase.root, `root for n = ${goldenCase.n}`);
    assert.equal(tree.leafCount, goldenCase.n);
    for (const probe of goldenCase.paths) {
      const path = chatSnapshotPath(tree, probe.index);
      assert.equal(leaves[probe.index].toString(), probe.leaf);
      assert.deepEqual(path.pathElements.map(String), probe.pathElements);
      assert.deepEqual(path.pathIndices, probe.pathIndices);
    }
  }
  assert.equal(
    golden.cases.find(({ n }) => n === 1000).root,
    "181811018619861134445501669635780053914969966505422745700133184359663327123",
  );
});

test("chat snapshot root uses the same zero subtrees as the validator note tree", async () => {
  const leaves = await goldenLeaves(5);
  const tree = await buildChatSnapshotTree(leaves);
  assert.equal(tree.root.toString(), await computeNoteTreeRoot(leaves.map(String), CHAT_SNAPSHOT_TREE_DEPTH));
});

test("chat snapshot path is right for a leaf index past 2^31", () => {
  // A sparse fake tree: only the nodes on this path's sibling positions exist, so nothing allocates 2^31 entries.
  const leafIndex = 2 ** 31 + 5;
  const depth = CHAT_SNAPSHOT_TREE_DEPTH;
  const zeros = Array.from({ length: depth + 1 }, (_, level) => BigInt(1000 + level));
  const levels = [];
  const expectedElements = [];
  const expectedIndices = [];
  let index = leafIndex;
  for (let level = 0; level < depth; level++) {
    const bit = index % 2;
    const sibling = bit === 1 ? index - 1 : index + 1;
    // Rows hold the populated prefix of each level; the leaf's own row is long enough to contain its sibling
    // only on levels where the sibling is to the left, so right siblings fall back to the zero subtree.
    const row = { length: index + 1, [sibling]: BigInt(level + 1) };
    levels.push(row);
    expectedElements.push(sibling < row.length ? BigInt(level + 1) : zeros[level]);
    expectedIndices.push(bit);
    index = (index - bit) / 2;
  }
  const tree = { depth, zeros, levels, leafCount: leafIndex + 1 };
  const path = chatSnapshotPath(tree, leafIndex);
  assert.deepEqual(path.pathIndices, [1, 0, 1, ...Array(28).fill(0), 1]);
  assert.deepEqual(path.pathElements, expectedElements);
  // 2^31 + 5 = 0b1000...0101: level 0 sibling is index 2^31 + 4 (a left sibling, stored), level 1 sibling is
  // 2^30 + 3 (right of the populated prefix, so the zero subtree), and the top level's sibling is node 0.
  assert.equal(path.pathElements[0], 1n);
  assert.equal(path.pathElements[1], zeros[1]);
  assert.equal(path.pathElements[2], 3n);
  assert.equal(path.pathElements[31], 32n);
});

test("chatPkHash matches the golden x-only key vector", async () => {
  assert.equal((await chatPkHash(golden.chatPkHash.pubkey)).toString(), golden.chatPkHash.hash);
  assert.equal(golden.chatPkHash.hash, "10792221033108646292880896034771865565738046981841004619743464095609939545169");
  await assert.rejects(chatPkHash(golden.chatPkHash.pubkey.toUpperCase()), /32-byte lowercase hex/);
  await assert.rejects(chatPkHash(`02${golden.chatPkHash.pubkey}`), /32-byte lowercase hex/);
});

test("chat epochs are 1008 blocks and epoch e snapshots block e * 1008 - 1", () => {
  assert.equal(chatEpochOfHeight(0), 0);
  assert.equal(chatEpochOfHeight(1007), 0);
  assert.equal(chatEpochOfHeight(1008), 1);
  assert.equal(chatEpochOfHeight(2015), 1);
  assert.equal(chatEpochOfHeight(2016), 2);
  assert.equal(chatSnapshotHeight(1), 1007);
  assert.equal(chatSnapshotHeight(5), 5039);
  assert.throws(() => chatSnapshotHeight(0), /at least 1/);
  assert.throws(() => chatEpochOfHeight(-1), /non-negative/);
});

test("chat snapshot leaves must be nonzero canonical field elements", async () => {
  await assert.rejects(buildChatSnapshotTree([1n, 0n]), /leaf 1 must be nonzero/);
  await assert.rejects(buildChatSnapshotTree([BN254_SCALAR_MODULUS]), /leaf 0 is not a canonical field/);
  const largest = await buildChatSnapshotTree([BN254_SCALAR_MODULUS - 1n]);
  assert.equal(largest.leafCount, 1);
});

test("field rows are 32-byte big-endian words", () => {
  const bytes = encodeChatFieldRow([1n, 258n]);
  assert.equal(bytes.length, 64);
  assert.equal(bytes[31], 1);
  assert.equal(bytes[62], 1);
  assert.equal(bytes[63], 2);
  assert.deepEqual(bytes.subarray(0, 31), new Uint8Array(31));
  assert.deepEqual(decodeChatFieldRow(bytes), [1n, 258n]);
  const top = encodeChatFieldRow([BN254_SCALAR_MODULUS - 1n]);
  assert.equal(Buffer.from(top).toString("hex"), (BN254_SCALAR_MODULUS - 1n).toString(16).padStart(64, "0"));
  assert.throws(() => decodeChatFieldRow(new Uint8Array(33)), /whole number of 32-byte words/);
  assert.throws(() => encodeChatFieldRow([BN254_SCALAR_MODULUS]), /not a canonical field/);
});

// Feeds an index with blocks fromHeight..toHeight where block h commits leafCountAt(h) notes in total and
// spends spendsAt(h) (an array of nullifiers).
function feed(index, fromHeight, toHeight, leafCountAt, spendsAt = () => []) {
  for (let height = fromHeight; height <= toHeight; height++)
    recordChatSnapshotBlock(index, {
      height,
      noteLeafCount: leafCountAt(height),
      newSpentNullifiers: spendsAt(height),
    });
}

test("chat snapshot index records leaf counts only at epoch boundary blocks", () => {
  const index = createChatSnapshotIndex();
  feed(
    index,
    0,
    2100,
    (height) => Math.floor(height / 10),
    (height) => (height % 500 === 1 ? [String(height)] : []),
  );
  assert.deepEqual(
    [...index.epochs.values()],
    [
      { epoch: 1, height: 1007, leafCount: 100, nfCount: 3 },
      { epoch: 2, height: 2015, leafCount: 201, nfCount: 5 },
    ],
  );
  assert.deepEqual(
    index.spends.map(({ nullifier }) => nullifier),
    ["1", "501", "1001", "1501", "2001"],
  );
  assert.throws(
    () => recordChatSnapshotBlock(index, { height: 2102, noteLeafCount: 1, newSpentNullifiers: [] }),
    /expected block 2101/,
  );
  rollbackChatSnapshotIndex(index, 1500);
  assert.deepEqual(
    index.spends.map(({ nullifier }) => nullifier),
    ["1", "501", "1001"],
  );
  assert.deepEqual([...index.epochs.keys()], [1]);
});

async function chainView(index, commitments) {
  return createChatSnapshotApi(() => ({ index, noteCommitments: commitments }));
}

test("a reorg across an epoch boundary recomputes the snapshot from the new chain", async () => {
  const leaves = await goldenLeaves(30);
  const index = createChatSnapshotIndex();
  // Original chain: one new note every 50 blocks, so the epoch-1 snapshot holds 20 notes.
  let commitments = leaves.slice(0, 22);
  // One spend at block 600 (before the boundary) and one at block 1003 (inside the reorged range).
  const spendsBefore = (height) => (height === 600 ? [leaves[29]] : height === 1003 ? [leaves[28]] : []);
  feed(index, 0, 1100, (height) => Math.min(22, Math.floor(height / 50)), spendsBefore);
  let api = await chainView(index, commitments);
  const before = JSON.parse((await api.handle("GET", "/chat/snapshot/1")).body);
  assert.deepEqual(before, {
    epoch: 1,
    height: 1007,
    root: (await buildChatSnapshotTree(leaves.slice(0, 20))).root.toString(),
    leafCount: 20,
    nfRoot: (await buildChatNullifierTree([leaves[29], leaves[28]])).root.toString(),
    nfCount: 2,
  });

  // Reorg to height 1000 (before the boundary block 1007); the replacement chain commits 3 more notes by 1007.
  rollbackChatSnapshotIndex(index, 1000);
  assert.equal((await api.handle("GET", "/chat/snapshot/1")).status, 404);
  assert.equal((await api.handle("GET", "/chat/snapshot/latest")).status, 404);
  commitments = [...leaves.slice(0, 20), ...leaves.slice(25, 28)];
  // The replacement chain spends a different note at block 1006.
  feed(
    index,
    1001,
    1010,
    (height) => (height < 1005 ? 20 : 23),
    (height) => (height === 1006 ? [leaves[27]] : []),
  );
  api = await chainView(index, commitments);
  const after = JSON.parse((await api.handle("GET", "/chat/snapshot/1")).body);
  assert.equal(after.leafCount, 23);
  assert.equal(after.root, (await buildChatSnapshotTree(commitments)).root.toString());
  assert.notEqual(after.root, before.root);
  assert.equal(after.nfCount, 2);
  assert.equal(after.nfRoot, (await buildChatNullifierTree([leaves[29], leaves[27]])).root.toString());
  assert.notEqual(after.nfRoot, before.nfRoot);

  // A reorg that keeps the boundary block leaves the snapshot untouched.
  rollbackChatSnapshotIndex(index, 1007);
  assert.equal(JSON.parse((await api.handle("GET", "/chat/snapshot/1")).body).root, after.root);
});

test("chat snapshot API serves summaries and whole rows only", async () => {
  const leaves = await goldenLeaves(1000);
  const index = createChatSnapshotIndex();
  const spent = [leaves[5], leaves[2]];
  feed(
    index,
    0,
    2015,
    () => 1000,
    (height) => (height === 10 ? spent : []),
  );
  const api = await chainView(index, leaves);
  const tree = await buildChatSnapshotTree(leaves);
  const nullifierTree = await buildChatNullifierTree(spent);

  const latest = await api.handle("GET", "/chat/snapshot/latest");
  assert.equal(latest.status, 200);
  assert.equal(latest.headers["content-type"], "application/json; charset=utf-8");
  assert.deepEqual(JSON.parse(latest.body), {
    epoch: 2,
    height: 2015,
    root: golden.cases.at(-1).root,
    leafCount: 1000,
    nfRoot: nullifierTree.root.toString(),
    nfCount: 2,
  });

  const leafRow = await api.handle("GET", "/chat/snapshot/1/leaves");
  assert.equal(leafRow.headers["content-type"], "application/octet-stream");
  assert.equal(leafRow.body.length, 32 * 1000);
  assert.deepEqual(decodeChatFieldRow(leafRow.body), leaves);

  const levelRow = await api.handle("GET", "/chat/snapshot/1/level10");
  assert.equal(levelRow.body.length, 32);
  assert.deepEqual(decodeChatFieldRow(levelRow.body), [tree.levels[10][0]]);

  // Three leaves: the (0, 0, 0) sentinel, then the spends in chain order, linked in value order.
  const nullifierRow = await api.handle("GET", "/chat/snapshot/1/nf-leaves");
  assert.equal(nullifierRow.body.length, 96 * 3);
  // Poseidon(6) < Poseidon(3), so the list is sentinel -> leaves[5] (index 1) -> leaves[2] (index 2) -> end.
  assert.ok(leaves[5] < leaves[2]);
  const expectedLeaves = [
    [0n, 1n, leaves[5]],
    [leaves[5], 2n, leaves[2]],
    [leaves[2], 0n, 0n],
  ];
  assert.deepEqual(decodeChatFieldRow(nullifierRow.body), expectedLeaves.flat());
  const nullifierLevelRow = await api.handle("GET", "/chat/snapshot/1/nf-level10");
  assert.deepEqual(decodeChatFieldRow(nullifierLevelRow.body), [nullifierTree.levels[10][0]]);

  for (const [method, path, status] of [
    ["GET", "/chat/snapshot/3", 404],
    ["GET", "/chat/snapshot/0", 404],
    ["GET", "/chat/snapshot/01", 404],
    ["GET", "/chat/snapshot/latest/leaves", 404],
    ["GET", "/chat/snapshot/1/level9", 404],
    ["GET", `/chat/snapshot/1/path/${leaves[0]}`, 404],
    ["GET", `/chat/snapshot/path?commitment=${leaves[0]}`, 404],
    ["GET", `/chat/snapshot/1/nf-low/${leaves[5]}`, 404],
    ["GET", "/chat/snapshot/latest/nf-leaves", 404],
    ["POST", "/chat/snapshot/latest", 405],
  ]) {
    assert.equal((await api.handle(method, path)).status, status, `${method} ${path}`);
  }
});

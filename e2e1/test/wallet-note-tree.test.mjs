import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { computeNoteTreePath, computeNoteTreeRoot } from "../../packages/zsat-core/src/rules/note-tree.mjs";
import {
  appendWalletNoteTreeBlock,
  createWalletNoteTree,
  exportWalletNoteTree,
  NOTE_TREE_ROLLBACK_UNAVAILABLE,
  NOTE_TREE_ROOT_MISMATCH,
  rollbackWalletNoteTree,
  walletNoteTreePath,
  walletNoteTreeRoot,
} from "../src/wallet-note-tree.mjs";

// Deterministic field-sized leaves so a failure names a reproducible leaf.
const leafAt = (index) => (BigInt(`0x${createHash("sha256").update(`leaf-${index}`).digest("hex")}`) >> 8n).toString();

async function blocksFor(leaves, sizes) {
  const blocks = [];
  let next = 0;
  for (const [height, size] of sizes.entries()) {
    const blockLeaves = leaves.slice(next, next + size);
    next += size;
    blocks.push({
      height,
      firstLeafIndex: next - size,
      leafCount: size,
      leaves: blockLeaves,
      noteRoot: String(await computeNoteTreeRoot(leaves.slice(0, next))),
    });
  }
  return blocks;
}

test("local tree paths and roots equal core's over a long chain, with notes tracked at many positions", async () => {
  const leaves = Array.from({ length: 300 }, (unused, index) => leafAt(index));
  const tracked = [0, 1, 2, 63, 64, 127, 128, 199, 255, 256, 299].map((index) => leaves[index]);
  const blocks = await blocksFor(leaves, [1, 2, 0, 61, 1, 64, 70, 1, 56, 44]);
  const tree = createWalletNoteTree();
  for (const block of blocks) await appendWalletNoteTreeBlock(tree, block, { track: new Set(tracked) });
  assert.equal(await walletNoteTreeRoot(tree), await computeNoteTreeRoot(leaves));
  for (const commitment of tracked) {
    const index = leaves.indexOf(commitment);
    const local = await walletNoteTreePath(tree, commitment);
    const core = await computeNoteTreePath(leaves, index);
    assert.equal(local.leafIndex, index);
    assert.deepEqual(local.pathElements, core.pathElements.map(String), `path of leaf ${index}`);
    assert.deepEqual(local.pathIndices.map(Number), core.pathIndices.map(Number));
    assert.equal(local.root, String(core.root));
  }
});

test("a tree saved after one scan window and restored continues exactly (windowed scans merge)", async () => {
  const leaves = Array.from({ length: 90 }, (unused, index) => leafAt(1000 + index));
  const track = new Set([leaves[5], leaves[40], leaves[89]]);
  const blocks = await blocksFor(leaves, [10, 20, 20, 20, 20]);
  const first = createWalletNoteTree();
  for (const block of blocks.slice(0, 2)) await appendWalletNoteTreeBlock(first, block, { track });
  const restored = createWalletNoteTree(JSON.parse(JSON.stringify(exportWalletNoteTree(first))));
  for (const block of blocks.slice(2)) await appendWalletNoteTreeBlock(restored, block, { track });
  for (const commitment of track) {
    const core = await computeNoteTreePath(leaves, leaves.indexOf(commitment));
    assert.deepEqual((await walletNoteTreePath(restored, commitment)).pathElements, core.pathElements.map(String));
  }
});

test("a block whose noteRoot differs, or that skips leaves, is refused", async () => {
  const leaves = Array.from({ length: 4 }, (unused, index) => leafAt(2000 + index));
  const [block] = await blocksFor(leaves, [4]);
  await assert.rejects(appendWalletNoteTreeBlock(createWalletNoteTree(), { ...block, noteRoot: "7" }), {
    code: NOTE_TREE_ROOT_MISMATCH,
  });
  await assert.rejects(appendWalletNoteTreeBlock(createWalletNoteTree(), { ...block, firstLeafIndex: 1 }), {
    code: NOTE_TREE_ROOT_MISMATCH,
  });
  await assert.rejects(walletNoteTreePath(createWalletNoteTree(), leaves[0]), /not tracked/);
});

test("a refused block leaves the tree exactly as it was", async () => {
  const leaves = Array.from({ length: 6 }, (unused, index) => leafAt(3000 + index));
  const [first, second] = await blocksFor(leaves, [3, 3]);
  const tree = createWalletNoteTree();
  await appendWalletNoteTreeBlock(tree, first, { track: new Set([leaves[1]]) });
  const before = JSON.stringify(exportWalletNoteTree(tree));
  await assert.rejects(appendWalletNoteTreeBlock(tree, { ...second, noteRoot: "7" }, { track: new Set([leaves[4]]) }), {
    code: NOTE_TREE_ROOT_MISMATCH,
  });
  assert.equal(JSON.stringify(exportWalletNoteTree(tree)), before);
  assert.equal(tree.leafCount, 3);
  assert.equal(await walletNoteTreeRoot(tree), first.noteRoot);
});

test("a block without a canonical noteRoot is refused instead of skipping the check", async () => {
  const leaves = Array.from({ length: 2 }, (unused, index) => leafAt(4000 + index));
  const [block] = await blocksFor(leaves, [2]);
  for (const noteRoot of [null, undefined, "", "01", "0x1f", 5]) {
    await assert.rejects(appendWalletNoteTreeBlock(createWalletNoteTree(), { ...block, noteRoot }), {
      code: NOTE_TREE_ROOT_MISMATCH,
    });
  }
  const empty = (await blocksFor([], [0]))[0];
  const tree = await appendWalletNoteTreeBlock(createWalletNoteTree(), empty);
  assert.equal(tree.leafCount, 0);
  assert.equal(await walletNoteTreeRoot(tree), empty.noteRoot);
});

test("after a reorg the tree rolls back to the fork and follows the new branch exactly", async () => {
  const shared = Array.from({ length: 10 }, (unused, index) => leafAt(5000 + index));
  const branchA = [...shared, ...Array.from({ length: 7 }, (unused, index) => leafAt(5100 + index))];
  const branchB = [...shared, ...Array.from({ length: 9 }, (unused, index) => leafAt(5200 + index))];
  const blocksA = await blocksFor(branchA, [4, 6, 3, 4]);
  const blocksB = await blocksFor(branchB, [4, 6, 5, 4]);
  const track = new Set([shared[2], branchA[12], branchB[15]]);
  const tree = createWalletNoteTree();
  for (const block of blocksA) await appendWalletNoteTreeBlock(tree, block, { track });
  // The fork is after height 1: branch B's height 2 does not continue branch A's tree.
  await assert.rejects(appendWalletNoteTreeBlock(tree, blocksB[2], { track }), { code: NOTE_TREE_ROOT_MISMATCH });
  rollbackWalletNoteTree(tree, 1);
  assert.equal(tree.leafCount, 10);
  assert.equal(await walletNoteTreeRoot(tree), blocksA[1].noteRoot);
  assert.equal(tree.witnesses.has(branchA[12]), false);
  for (const block of blocksB.slice(2)) await appendWalletNoteTreeBlock(tree, block, { track });
  assert.equal(await walletNoteTreeRoot(tree), String(await computeNoteTreeRoot(branchB)));
  for (const commitment of [shared[2], branchB[15]]) {
    const core = await computeNoteTreePath(branchB, branchB.indexOf(commitment));
    assert.deepEqual((await walletNoteTreePath(tree, commitment)).pathElements, core.pathElements.map(String));
  }
});

test("a rollback older than the kept history is refused, also after save and restore", async () => {
  const leaves = Array.from({ length: 4 }, (unused, index) => leafAt(6000 + index));
  const blocks = await blocksFor(leaves, [2, 2]);
  const tree = createWalletNoteTree();
  for (const block of blocks) await appendWalletNoteTreeBlock(tree, block);
  const withoutHistory = createWalletNoteTree({
    ...exportWalletNoteTree(tree),
    history: [],
    lastHeight: undefined,
    rollbackFloor: undefined,
  });
  assert.throws(() => rollbackWalletNoteTree(withoutHistory, 0), { code: NOTE_TREE_ROLLBACK_UNAVAILABLE });
  const restored = createWalletNoteTree(JSON.parse(JSON.stringify(exportWalletNoteTree(tree))));
  rollbackWalletNoteTree(restored, 0);
  assert.equal(restored.leafCount, 2);
  assert.equal(await walletNoteTreeRoot(restored), blocks[0].noteRoot);
});

test("only blocks with leaves keep a boundary, and a reorg deeper than the kept boundaries is refused", async () => {
  const leaves = Array.from({ length: 40 }, (unused, index) => leafAt(7000 + index));
  const sizes = [0, ...Array.from({ length: 40 }, () => 1), 0, 0];
  const blocks = await blocksFor(leaves, sizes);
  const tree = createWalletNoteTree();
  for (const block of blocks) await appendWalletNoteTreeBlock(tree, block);
  assert.equal(tree.history.length, 32);
  assert.equal(tree.lastHeight, 42);
  // Boundaries for heights 1-8 were dropped; the state after height 8 is the oldest one kept.
  assert.equal(tree.rollbackFloor, 8);
  assert.throws(() => rollbackWalletNoteTree(tree, 7), { code: NOTE_TREE_ROLLBACK_UNAVAILABLE });
  rollbackWalletNoteTree(tree, 8);
  assert.equal(tree.leafCount, 8);
  assert.equal(tree.lastHeight, 8);
  assert.equal(await walletNoteTreeRoot(tree), String(await computeNoteTreeRoot(leaves.slice(0, 8))));
  await assert.rejects(appendWalletNoteTreeBlock(tree, blocks[8]), { code: NOTE_TREE_ROOT_MISMATCH });
  await appendWalletNoteTreeBlock(tree, blocks[9]);
  assert.equal(tree.leafCount, 9);
});

test("a state saved without its heights continues, and rolls back to the block before the first new one", async () => {
  const leaves = Array.from({ length: 6 }, (unused, index) => leafAt(8000 + index));
  const blocks = await blocksFor(leaves, [2, 2, 2]);
  const tree = createWalletNoteTree();
  await appendWalletNoteTreeBlock(tree, blocks[0]);
  const legacy = exportWalletNoteTree(tree);
  delete legacy.history;
  delete legacy.lastHeight;
  delete legacy.rollbackFloor;
  const restored = createWalletNoteTree(legacy);
  for (const block of blocks.slice(1)) await appendWalletNoteTreeBlock(restored, block);
  assert.equal(restored.rollbackFloor, 0);
  rollbackWalletNoteTree(restored, 1);
  assert.equal(restored.leafCount, 4);
  rollbackWalletNoteTree(restored, 0);
  assert.equal(restored.leafCount, 2);
  assert.throws(() => rollbackWalletNoteTree(restored, -1), { code: NOTE_TREE_ROLLBACK_UNAVAILABLE });
});

test("malformed saved trees are refused at load time", () => {
  const good = exportWalletNoteTree(createWalletNoteTree());
  for (const bad of [
    { ...good, leafCount: "abc" },
    { ...good, frontier: [] },
    { ...good, witnesses: [["x", {}]] },
    { ...good, witnesses: [["1", { leafIndex: 0 }]] },
    {
      ...good,
      witnesses: [["1", { leafIndex: 0, siblings: Array(32).fill(null), pendingLevels: [2, 1], cursor: null }]],
    },
    { ...good, history: Array.from({ length: 33 }, (unused, index) => ({ height: index, before: good })) },
    { ...good, history: [{ height: 3, before: {} }] },
    { ...good, history: [{ height: -1, before: good }] },
    {
      ...good,
      history: [
        { height: 3, before: good },
        { height: 2, before: good },
      ],
    },
  ]) {
    assert.throws(() => createWalletNoteTree(bad), TypeError);
  }
});

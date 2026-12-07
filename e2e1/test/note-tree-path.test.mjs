import test from "node:test";
import assert from "node:assert/strict";
import { getPoseidon } from "../../packages/zsat-core/src/rules/note-primitives.mjs";
import {
  computeNoteTreePath,
  computeNoteTreeRoot,
  noteTreeZeroNodes,
} from "../../packages/zsat-core/src/rules/note-tree.mjs";

async function rootFromPath({ leafIndex, pathElements, pathIndices }, leaf) {
  const poseidon = await getPoseidon();
  let node = BigInt(leaf);
  pathElements.forEach((sibling, level) => {
    const pair = pathIndices[level] === 1 ? [BigInt(sibling), node] : [node, BigInt(sibling)];
    node = poseidon.F.toObject(poseidon(pair));
  });
  assert.equal(
    pathIndices.reduce((sum, bit, level) => sum + bit * 2 ** level, 0),
    leafIndex,
  );
  return node.toString();
}

test("note tree paths prove each leaf against the same root as computeNoteTreeRoot", async () => {
  const leaves = ["11", "22", "33", "44", "55"];
  const root = await computeNoteTreeRoot(leaves);
  for (const leafIndex of [0, 1, 3, 4]) {
    const path = await computeNoteTreePath(leaves, leafIndex);
    assert.equal(path.root, root);
    assert.equal(path.pathElements.length, 32);
    assert.equal(await rootFromPath(path, leaves[leafIndex]), root);
  }
  // Leaf 4 has empty siblings at levels 0 and 1, and the subtree over leaves 0..3 at level 2.
  const poseidon = await getPoseidon();
  const hash = (left, right) => poseidon.F.toObject(poseidon([BigInt(left), BigInt(right)])).toString();
  const zeros = await noteTreeZeroNodes(32);
  const lastLeaf = await computeNoteTreePath(leaves, 4);
  assert.deepEqual(lastLeaf.pathElements.slice(0, 3), [zeros[0], zeros[1], hash(hash("11", "22"), hash("33", "44"))]);
  assert.deepEqual(lastLeaf.pathIndices.slice(0, 4), [0, 0, 1, 0]);
});

test("note tree path rejects a leaf index outside the tree", async () => {
  await assert.rejects(computeNoteTreePath(["11"], 1), /leaf index is out of range/);
  await assert.rejects(computeNoteTreePath(["11"], -1), /leaf index is out of range/);
  await assert.rejects(computeNoteTreePath([], 0), /leaf index is out of range/);
  assert.equal((await computeNoteTreePath(["11"], 0)).root, await computeNoteTreeRoot(["11"]));
});

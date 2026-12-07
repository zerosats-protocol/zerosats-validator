import { CHAT_SNAPSHOT_TREE_DEPTH } from "../params/chat-snapshot.mjs";
import { canonicalField, getPoseidon } from "./note-primitives.mjs";
import { buildChatSnapshotTree } from "./chat-snapshot.mjs";

// Indexed Merkle tree of spent nullifiers (chat-01). Each leaf is (value, nextIndex, nextValue): the leaves form
// a linked list sorted by value, and nextValue = 0 marks the largest. Leaf 0 is the fixed (0, 0, 0) sentinel.
// A value x is absent when some leaf has value < x and (x < nextValue or nextValue = 0), compared as integers.
// Leaves are appended in the chain order of spends, so the tree is the same on every node.

function insertionPosition(sortedValues, value) {
  let low = 0;
  let high = sortedValues.length;
  while (low < high) {
    // consensus-math-allow: array index midpoint, not an amount; floor keeps it inside [low, high).
    const middle = Math.floor((low + high) / 2);
    if (sortedValues[middle].value < value) low = middle + 1;
    else high = middle;
  }
  return low;
}

export function buildChatNullifierLeaves(spentNullifiers) {
  if (!Array.isArray(spentNullifiers)) throw new TypeError("spent nullifiers must be an array");
  const leaves = [{ value: 0n, nextIndex: 0n, nextValue: 0n }];
  // Sorted (value, leafIndex) pairs, starting with the sentinel, used to find each low leaf.
  const sorted = [{ value: 0n, leafIndex: 0 }];
  spentNullifiers.forEach((nullifierValue, spendIndex) => {
    const value = canonicalField(nullifierValue, `spent nullifier ${spendIndex}`);
    if (value === 0n) throw new RangeError(`spent nullifier ${spendIndex} must be nonzero`);
    const position = insertionPosition(sorted, value);
    if (position < sorted.length && sorted[position].value === value)
      throw new RangeError(`spent nullifier ${spendIndex} is a duplicate`);
    const low = leaves[sorted[position - 1].leafIndex];
    const leafIndex = leaves.length;
    leaves.push({ value, nextIndex: low.nextIndex, nextValue: low.nextValue });
    low.nextIndex = BigInt(leafIndex);
    low.nextValue = value;
    sorted.splice(position, 0, { value, leafIndex });
  });
  return leaves;
}

export async function chatNullifierLeafHash({ value, nextIndex, nextValue }) {
  const poseidon = await getPoseidon();
  return poseidon.F.toObject(poseidon([value, nextIndex, nextValue]));
}

// CHAT_SNAPSHOT_TREE_DEPTH tree over Poseidon3(value, nextIndex, nextValue) leaf hashes, with the note-tree zero
// subtrees.
export async function buildChatNullifierTree(spentNullifiers) {
  const leaves = buildChatNullifierLeaves(spentNullifiers);
  const leafHashes = [];
  for (const leaf of leaves) leafHashes.push(await chatNullifierLeafHash(leaf));
  const tree = await buildChatSnapshotTree(leafHashes, CHAT_SNAPSHOT_TREE_DEPTH);
  return Object.freeze({ ...tree, nullifierLeaves: leaves, nullifierCount: spentNullifiers.length });
}

// Finds the leaf proving that value is not spent; returns null when value is spent (or zero).
export function findChatNullifierLowLeaf(nullifierLeaves, value) {
  const target = canonicalField(value, "nullifier");
  for (let leafIndex = 0; leafIndex < nullifierLeaves.length; leafIndex++) {
    const leaf = nullifierLeaves[leafIndex];
    if (leaf.value < target && (target < leaf.nextValue || leaf.nextValue === 0n)) return { leafIndex, leaf };
  }
  return null;
}

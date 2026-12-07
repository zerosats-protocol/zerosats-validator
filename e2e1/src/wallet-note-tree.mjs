// The wallet's own copy of the unified note tree: a frontier for the root, plus an incremental witness for each
// note the wallet tracks, so spends and refund checks never ask a node for a path (which would reveal the note).
// Leaves come from /notes/scan blocks in insertion order; the root after each block must equal the block's noteRoot.
// The hash and empty-subtree convention are core's note-tree.mjs; this module only orders the work.
import { NOTE_TREE_DEPTH } from "../../packages/zsat-core/src/params/consensus.mjs";
import {
  appendNoteTreeLeaves,
  noteTreeFrontierRoot,
  noteTreeZeroNodes,
} from "../../packages/zsat-core/src/rules/note-tree.mjs";
import { getPoseidon } from "../../packages/zsat-core/src/rules/note-primitives.mjs";

export const NOTE_TREE_ROOT_MISMATCH = "NOTE_TREE_ROOT_MISMATCH";
export const NOTE_TREE_ROLLBACK_UNAVAILABLE = "NOTE_TREE_ROLLBACK_UNAVAILABLE";
// Boundaries kept for rollback, one per block that added leaves (a block without leaves changes nothing). Each holds
// the frontier and every tracked witness, so the count is kept small; a reorg deeper than the kept boundaries is
// refused with NOTE_TREE_ROLLBACK_UNAVAILABLE and the wallet rebuilds the tree by scanning again.
const ROLLBACK_LEAF_BLOCKS = 32;
const FIELD_PATTERN = /^(0|[1-9][0-9]*)$/;

// Bit `level` of a leaf index; leaf indexes reach 2^32, past what 32-bit shifts handle.
// consensus-math-allow: a tree position, not an amount.
const bitAt = (leafIndex, level) => Math.floor(leafIndex / 2 ** level) % 2;

/**
 * A tracked note's witness: the siblings known so far (left siblings fixed when the leaf arrived, right siblings
 * completed as later leaves fill them) and a small frontier for the right sibling still being filled.
 */
function newWitness(leafIndex, frontier) {
  const siblings = Array(NOTE_TREE_DEPTH).fill(null);
  const pendingLevels = [];
  for (let level = 0; level < NOTE_TREE_DEPTH; level++) {
    if (bitAt(leafIndex, level) === 1) siblings[level] = frontier[level];
    else pendingLevels.push(level);
  }
  return { leafIndex, siblings, pendingLevels, cursor: null };
}

// The right sibling at `level` is the root of the next 2^level leaves. The cursor is a frontier one level deeper:
// while it holds fewer than 2^level leaves its lower levels are that partial subtree, and the 2^level-th leaf
// carries the completed subtree root into frontier[level].
async function feedWitness(witness, leaf) {
  const level = witness.pendingLevels[0];
  if (level === undefined) return;
  if (level === 0) {
    witness.siblings[0] = leaf;
    witness.pendingLevels.shift();
    return;
  }
  witness.cursor ??= { leafCount: 0, frontier: Array(level + 1).fill(null) };
  witness.cursor = await appendNoteTreeLeaves(witness.cursor, [leaf], level + 1);
  if (witness.cursor.leafCount === 2 ** level) {
    witness.siblings[level] = witness.cursor.frontier[level];
    witness.pendingLevels.shift();
    witness.cursor = null;
  }
}

// Root of the partial right sibling at `level`, empty leaves as zero (core's convention).
function partialSiblingRoot(witness, level) {
  return noteTreeFrontierRoot(
    { leafCount: witness.cursor.leafCount, frontier: witness.cursor.frontier.slice(0, level) },
    level,
  );
}

// The tree's own state at a block boundary, without the rollback history. Snapshots are never mutated.
function snapshot(tree) {
  return structuredClone({ leafCount: tree.leafCount, frontier: tree.frontier, witnesses: [...tree.witnesses] });
}

function restore(state) {
  const copy = structuredClone(state);
  return { leafCount: copy.leafCount, frontier: copy.frontier, witnesses: new Map(copy.witnesses) };
}

const isField = (value) => typeof value === "string" && FIELD_PATTERN.test(value);
const isHeight = (value) => Number.isSafeInteger(value) && value >= -1;

const isNode = (node) => node === null || isField(node);

// A tracked note's witness as newWitness and feedWitness keep it.
function isSavedWitness(witness) {
  const levels = witness?.pendingLevels;
  const levelsValid =
    Array.isArray(levels) &&
    levels.every(
      (level, order) =>
        Number.isInteger(level) && level >= 0 && level < NOTE_TREE_DEPTH && level > (levels[order - 1] ?? -1),
    );
  if (
    !Number.isSafeInteger(witness?.leafIndex) ||
    witness.leafIndex < 0 ||
    !Array.isArray(witness.siblings) ||
    witness.siblings.length !== NOTE_TREE_DEPTH ||
    !witness.siblings.every(isNode) ||
    !levelsValid
  )
    return false;
  if (witness.cursor === null) return true;
  return (
    levels.length > 0 &&
    Number.isSafeInteger(witness.cursor?.leafCount) &&
    witness.cursor.leafCount >= 0 &&
    Array.isArray(witness.cursor.frontier) &&
    witness.cursor.frontier.length === levels[0] + 1 &&
    witness.cursor.frontier.every(isNode)
  );
}

function assertSavedState(state, label) {
  const valid =
    Number.isSafeInteger(state?.leafCount) &&
    state.leafCount >= 0 &&
    Array.isArray(state.frontier) &&
    state.frontier.length === NOTE_TREE_DEPTH &&
    state.frontier.every(isNode) &&
    Array.isArray(state.witnesses) &&
    state.witnesses.every((entry) => Array.isArray(entry) && isField(entry[0]) && isSavedWitness(entry[1]));
  if (!valid) throw new TypeError(`saved wallet note tree ${label} is malformed`);
}

/**
 * An empty tree, or one restored from a saved state (exportWalletNoteTree). lastHeight is the last block appended
 * (null when a saved state does not say); rollbackFloor is the lowest height the tree can roll back to.
 */
export function createWalletNoteTree(saved = null) {
  if (saved === null) {
    return {
      leafCount: 0,
      frontier: Array(NOTE_TREE_DEPTH).fill(null),
      witnesses: new Map(),
      history: [],
      lastHeight: -1,
      rollbackFloor: -1,
    };
  }
  assertSavedState(saved, "state");
  const history = saved.history ?? [];
  const lastHeight = saved.lastHeight ?? null;
  // A state saved without its boundaries cannot be rolled back below the last block it saw.
  const rollbackFloor = saved.rollbackFloor ?? lastHeight ?? Number.MAX_SAFE_INTEGER;
  if (
    !Array.isArray(history) ||
    history.length > ROLLBACK_LEAF_BLOCKS ||
    (lastHeight !== null && !isHeight(lastHeight)) ||
    !isHeight(rollbackFloor)
  ) {
    throw new TypeError("saved wallet note tree heights are malformed");
  }
  let previous = rollbackFloor;
  let previousLeafCount = 0;
  for (const entry of history) {
    if (!Number.isSafeInteger(entry?.height) || entry.height <= previous) {
      throw new TypeError("saved wallet note tree history heights must rise above the rollback floor");
    }
    assertSavedState(entry.before, `history at ${entry.height}`);
    if (entry.before.leafCount < previousLeafCount || entry.before.leafCount > saved.leafCount) {
      throw new TypeError(`saved wallet note tree history at ${entry.height} does not fit the tree`);
    }
    previous = entry.height;
    previousLeafCount = entry.before.leafCount;
  }
  if (lastHeight !== null && history.length > 0 && lastHeight < previous) {
    throw new TypeError("saved wallet note tree lastHeight is below its history");
  }
  return { ...restore(saved), history: structuredClone(history), lastHeight, rollbackFloor };
}

/** A JSON-safe copy for the wallet's local storage, with the kept rollback boundaries. */
export function exportWalletNoteTree(tree) {
  return {
    ...snapshot(tree),
    history: structuredClone(tree.history),
    lastHeight: tree.lastHeight,
    rollbackFloor: tree.rollbackFloor,
  };
}

/**
 * Appends one /notes/scan block: its leaves in order, tracking the commitments in `track` (the wallet's own notes),
 * then checks the local root against the block's noteRoot. The work is done on a copy, so on any refusal the tree is
 * unchanged. Throws { code: NOTE_TREE_ROOT_MISMATCH } on a mismatch, a missing or malformed noteRoot, or a block
 * that does not start where the local tree ends.
 */
export async function appendWalletNoteTreeBlock(tree, block, { track = new Set() } = {}) {
  const refuse = (message) => Object.assign(new Error(message), { code: NOTE_TREE_ROOT_MISMATCH });
  const leaves = Array.isArray(block?.leaves) ? block.leaves.map(String) : null;
  if (!leaves || block.firstLeafIndex !== tree.leafCount || leaves.length !== block.leafCount) {
    throw refuse(`block ${block?.height} does not continue the local note tree`);
  }
  if (!Number.isSafeInteger(block.height) || block.height < 0 || block.height <= (tree.lastHeight ?? -1)) {
    throw refuse(`block height ${block?.height} does not follow the local note tree`);
  }
  if (!isField(block.noteRoot)) throw refuse(`block ${block.height} has no valid noteRoot`);
  const before = leaves.length > 0 ? snapshot(tree) : null;
  const next = before ? restore(before) : tree;
  for (const leaf of leaves) {
    for (const witness of next.witnesses.values()) await feedWitness(witness, leaf);
    if (track.has(leaf) && !next.witnesses.has(leaf))
      next.witnesses.set(leaf, newWitness(next.leafCount, next.frontier));
    const appended = await appendNoteTreeLeaves({ leafCount: next.leafCount, frontier: next.frontier }, [leaf]);
    next.leafCount = appended.leafCount;
    next.frontier = appended.frontier;
  }
  if ((await walletNoteTreeRoot(next)) !== block.noteRoot) {
    throw refuse(`local note tree root differs from block ${block.height}'s noteRoot`);
  }
  // A tree restored without its last height continues from the block before this one.
  // consensus-math-allow: block heights, not amounts.
  if (tree.lastHeight === null) tree.rollbackFloor = Math.min(tree.rollbackFloor, block.height - 1);
  if (before) {
    tree.leafCount = next.leafCount;
    tree.frontier = next.frontier;
    tree.witnesses = next.witnesses;
    tree.history.push({ height: block.height, before });
    if (tree.history.length > ROLLBACK_LEAF_BLOCKS) tree.rollbackFloor = tree.history.shift().height;
  }
  tree.lastHeight = block.height;
  return tree;
}

/**
 * Undoes every appended block above `height` (a reorg's fork point), restoring the tree as it was after block
 * `height`. Throws { code: NOTE_TREE_ROLLBACK_UNAVAILABLE } when the fork is older than the kept history.
 */
export function rollbackWalletNoteTree(tree, height) {
  if (!Number.isSafeInteger(height)) throw new TypeError("rollback height must be a safe integer");
  if (height < tree.rollbackFloor) {
    throw Object.assign(new Error(`note tree history does not reach back to height ${height}`), {
      code: NOTE_TREE_ROLLBACK_UNAVAILABLE,
    });
  }
  const firstUndone = tree.history.findIndex((entry) => entry.height > height);
  if (firstUndone >= 0) {
    const restored = restore(tree.history[firstUndone].before);
    tree.leafCount = restored.leafCount;
    tree.frontier = restored.frontier;
    tree.witnesses = restored.witnesses;
    tree.history = tree.history.slice(0, firstUndone);
  }
  // consensus-math-allow: block heights, not amounts.
  tree.lastHeight = tree.lastHeight === null ? height : Math.min(tree.lastHeight, height);
  return tree;
}

export async function walletNoteTreeRoot(tree) {
  return noteTreeFrontierRoot({ leafCount: tree.leafCount, frontier: tree.frontier });
}

/** The tracked note's Merkle path against the current local root, in the circuit's form. */
export async function walletNoteTreePath(tree, commitment) {
  const witness = tree.witnesses.get(String(commitment));
  if (!witness) throw new RangeError("the note is not tracked by the local note tree");
  const zeros = await noteTreeZeroNodes(NOTE_TREE_DEPTH);
  const poseidon = await getPoseidon();
  const pathElements = [];
  const firstPending = witness.pendingLevels[0];
  for (let level = 0; level < NOTE_TREE_DEPTH; level++) {
    if (witness.siblings[level] !== null) pathElements.push(String(witness.siblings[level]));
    else if (level === firstPending && witness.cursor) {
      pathElements.push(await partialSiblingRoot(witness, level));
    } else pathElements.push(zeros[level]);
  }
  const pathIndices = pathElements.map((unused, level) => String(bitAt(witness.leafIndex, level)));
  let node = BigInt(commitment);
  for (let level = 0; level < NOTE_TREE_DEPTH; level++) {
    const sibling = BigInt(pathElements[level]);
    node = poseidon.F.toObject(pathIndices[level] === "1" ? poseidon([sibling, node]) : poseidon([node, sibling]));
  }
  const root = node.toString();
  if (root !== (await walletNoteTreeRoot(tree))) throw new Error("tracked note path does not reach the local root");
  return { leafIndex: witness.leafIndex, pathElements, pathIndices, root };
}

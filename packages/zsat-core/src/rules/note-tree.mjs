import { NOTE_TREE_DEPTH } from "../params/consensus.mjs";
import { canonicalField, getPoseidon } from "./note-primitives.mjs";
let zeroNodesPromise;

function validateDepth(depth) {
  if (!Number.isSafeInteger(depth) || depth < 1 || depth > 64) throw new RangeError("note tree depth is invalid");
}

async function zeroNodes(depth, p) {
  zeroNodesPromise ??= (async () => {
    const zeros = ["0"];
    for (let level = 0; level < 64; level++)
      zeros.push(p.F.toObject(p([BigInt(zeros[level]), BigInt(zeros[level])])).toString());
    return zeros;
  })();
  return (await zeroNodesPromise).slice(0, depth + 1);
}

// Empty-subtree hashes: zeros[0] = 0 and zeros[i + 1] = Poseidon(zeros[i], zeros[i]).
export async function noteTreeZeroNodes(depth) {
  validateDepth(depth);
  return zeroNodes(depth, await getPoseidon());
}

export async function appendNoteTreeLeaves(state, leaves, depth = NOTE_TREE_DEPTH) {
  validateDepth(depth);
  if (!state || !Number.isSafeInteger(state.leafCount) || state.leafCount < 0 || !Array.isArray(state.frontier))
    throw new TypeError("note tree frontier state is invalid");
  if (state.frontier.length !== depth) throw new RangeError("note tree frontier depth does not match");
  if (!Array.isArray(leaves)) throw new TypeError("note tree leaves must be an array");
  const p = await getPoseidon();
  const frontier = state.frontier.slice();
  let leafCount = state.leafCount;
  const capacity = 1n << BigInt(depth);
  for (const leafValue of leaves) {
    if (BigInt(leafCount) >= capacity) throw new RangeError("note tree is full");
    let index = BigInt(leafCount);
    let node = BigInt(String(leafValue));
    for (let level = 0; level < depth; level++) {
      if ((index & 1n) === 0n) {
        frontier[level] = node.toString();
        break;
      }
      node = p.F.toObject(p([BigInt(frontier[level]), node]));
      frontier[level] = null;
      index >>= 1n;
    }
    leafCount += 1;
  }
  return { leafCount, frontier };
}

export async function buildNoteTreeFrontier(leaves, depth = NOTE_TREE_DEPTH) {
  validateDepth(depth);
  if (!Array.isArray(leaves)) throw new TypeError("note tree leaves must be an array");
  return appendNoteTreeLeaves({ leafCount: 0, frontier: Array(depth).fill(null) }, leaves, depth);
}

export async function noteTreeFrontierRoot(state, depth = NOTE_TREE_DEPTH) {
  validateDepth(depth);
  if (!state || !Number.isSafeInteger(state.leafCount) || state.leafCount < 0 || !Array.isArray(state.frontier))
    throw new TypeError("note tree frontier state is invalid");
  if (state.frontier.length !== depth) throw new RangeError("note tree frontier depth does not match");
  const p = await getPoseidon();
  const zeros = await zeroNodes(depth, p);
  if (state.leafCount === 0) return zeros[depth];
  let node = BigInt(zeros[0]);
  let count = BigInt(state.leafCount);
  for (let level = 0; level < depth; level++) {
    if ((count & 1n) === 1n) {
      const left = state.frontier[level];
      if (left === null || left === undefined) throw new Error("note tree frontier is incomplete");
      node = p.F.toObject(p([BigInt(left), node]));
    } else {
      node = p.F.toObject(p([node, BigInt(zeros[level])]));
    }
    count >>= 1n;
  }
  if (count !== 0n) throw new RangeError("note tree leaf count exceeds configured depth");
  return node.toString();
}

export async function computeNoteTreeRoot(leaves, depth = NOTE_TREE_DEPTH) {
  validateDepth(depth);
  if (!Array.isArray(leaves)) throw new TypeError("note tree leaves must be an array");
  if (BigInt(leaves.length) > 1n << BigInt(depth)) throw new RangeError("note tree is full");
  const p = await getPoseidon();
  let nodes = leaves.map((leaf, index) => canonicalField(leaf, `note tree leaf ${index}`).toString());
  let zero = "0";
  if (nodes.length === 0) {
    for (let level = 0; level < depth; level++) zero = p.F.toObject(p([BigInt(zero), BigInt(zero)])).toString();
    return zero;
  }
  for (let level = 0; level < depth; level++) {
    const next = [];
    for (let i = 0; i < nodes.length; i += 2) {
      next.push(p.F.toObject(p([BigInt(nodes[i]), BigInt(nodes[i + 1] ?? zero)])).toString());
    }
    nodes = next.length ? next : [zero];
    zero = p.F.toObject(p([BigInt(zero), BigInt(zero)])).toString();
  }
  return nodes[0];
}

// Authentication path for one leaf, matching computeNoteTreeRoot: an empty sibling is the zero-subtree hash of its
// level. pathIndices[level] is 1 when the path node is the right child. Returns the root the path proves.
export async function computeNoteTreePath(leaves, leafIndex, depth = NOTE_TREE_DEPTH) {
  validateDepth(depth);
  if (!Array.isArray(leaves)) throw new TypeError("note tree leaves must be an array");
  if (BigInt(leaves.length) > 1n << BigInt(depth)) throw new RangeError("note tree is full");
  if (!Number.isSafeInteger(leafIndex) || leafIndex < 0 || leafIndex >= leaves.length) {
    throw new RangeError("note tree leaf index is out of range");
  }
  const p = await getPoseidon();
  const zeros = await zeroNodes(depth, p);
  const pathElements = [];
  const pathIndices = [];
  let nodes = leaves.map(String);
  let index = leafIndex;
  for (let level = 0; level < depth; level++) {
    pathElements.push(nodes[index ^ 1] ?? zeros[level]);
    pathIndices.push(index & 1);
    const next = [];
    for (let i = 0; i < nodes.length; i += 2) {
      next.push(p.F.toObject(p([BigInt(nodes[i]), BigInt(nodes[i + 1] ?? zeros[level])])).toString());
    }
    nodes = next;
    // Index halving on a tree position, not an amount: the parent of node i is i >> 1.
    index >>= 1;
  }
  return { root: nodes[0], leafIndex, pathElements, pathIndices };
}

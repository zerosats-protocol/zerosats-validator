// GET /merkle/path support: the note tree's levels kept between requests, so a request costs one hash per level
// instead of hashing the whole tree, and catching up with new blocks yields to the event loop. The cache is rebuilt
// from scratch only when the chain's tree no longer contains it (a reorg).
import { NOTE_TREE_DEPTH } from "../../packages/zsat-core/src/params/consensus.mjs";
import { noteTreeZeroNodes } from "../../packages/zsat-core/src/rules/note-tree.mjs";
import { getPoseidon } from "../../packages/zsat-core/src/rules/note-primitives.mjs";

const HASHES_BETWEEN_YIELDS = 250;
const yieldToEventLoop = () => new Promise((resolve) => setImmediate(resolve));

export function createMerklePathCache({ depth = NOTE_TREE_DEPTH } = {}) {
  // levels[0] holds the leaves; levels[level + 1][j] = Poseidon(levels[level][2j], levels[level][2j + 1] or zero).
  let levels = null;
  let cached = null; // { height, root, leafCount } of the tree the levels hold
  let queue = Promise.resolve();

  // Appends the leaves and hashes every parent that changed.
  async function appendLeaves(newLeaves, poseidon, zeros) {
    const lengthsBefore = levels.map((level) => level.length);
    for (const leaf of newLeaves) levels[0].push(leaf);
    let hashed = 0;
    for (let level = 0; level < depth; level += 1) {
      const children = levels[level];
      // A parent that had no right child before was hashed with the empty subtree, so it is hashed again.
      for (let parent = lengthsBefore[level] >> 1; parent * 2 < children.length; parent += 1) {
        const left = BigInt(children[parent * 2]);
        const right = BigInt(children[parent * 2 + 1] ?? zeros[level]);
        levels[level + 1][parent] = poseidon.F.toObject(poseidon([left, right])).toString();
        hashed += 1;
        if (hashed % HASHES_BETWEEN_YIELDS === 0) await yieldToEventLoop();
      }
    }
  }

  return {
    // What the cache holds, for merklePathInput to test against the chain.
    peek() {
      return cached === null ? null : { ...cached };
    },
    // One request at a time extends the cache, in arrival order; others wait their turn without blocking the loop.
    run(task) {
      const result = queue.then(task);
      queue = result.catch(() => {});
      return result;
    },
    // input is merklePathInput's result. Returns the authentication path at input.height.
    async pathFor(input) {
      const poseidon = await getPoseidon();
      const zeros = await noteTreeZeroNodes(depth);
      if (input.baseLeafCount === 0 || cached === null || cached.leafCount !== input.baseLeafCount) {
        if (input.baseLeafCount !== 0) throw new RangeError("merkle path cache is out of step with the chain");
        levels = Array.from({ length: depth + 1 }, () => []);
        cached = null;
      }
      try {
        await appendLeaves(input.newLeaves, poseidon, zeros);
      } catch (error) {
        levels = null;
        cached = null;
        throw error;
      }
      const root = levels[depth][0];
      if (root !== input.noteRoot) {
        levels = null;
        cached = null;
        throw new RangeError("merkle path cache disagrees with the chain's note root");
      }
      cached = { height: input.height, root, leafCount: levels[0].length };
      const pathElements = [];
      const pathIndices = [];
      let index = input.leafIndex;
      for (let level = 0; level < depth; level += 1) {
        pathElements.push(levels[level][index ^ 1] ?? zeros[level]);
        pathIndices.push(index & 1);
        // Index halving on a tree position, not an amount: the parent of node i is i >> 1.
        index >>= 1;
      }
      return { root, leafIndex: input.leafIndex, pathElements, pathIndices };
    },
  };
}

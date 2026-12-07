import {
  CHAT_GROUP_NULLIFIER_DOMAIN,
  CHAT_SNAPSHOT_EPOCH_BLOCKS,
  CHAT_SNAPSHOT_TREE_DEPTH,
} from "../params/chat-snapshot.mjs";
import { BN254_SCALAR_MODULUS } from "../params/consensus.mjs";
import { canonicalField, getPoseidon } from "./note-primitives.mjs";
import { noteTreeZeroNodes } from "./note-tree.mjs";
import { toCircuitField } from "./transfer-rho.mjs";

const FIELD_BYTES = 32;

// The epoch a block at this height belongs to. Blocks of epoch e (heights e * 1008 .. e * 1008 + 1007) use the
// snapshot taken after block e * 1008 - 1, i.e. chatSnapshotHeight(e); epoch 0 has no snapshot.
export function chatEpochOfHeight(height) {
  if (!Number.isSafeInteger(height) || height < 0) throw new RangeError("chat snapshot height must be non-negative");
  // consensus-math-allow: block-height epoch number, not an amount; floor counts whole 1008-block periods.
  return Math.floor(height / CHAT_SNAPSHOT_EPOCH_BLOCKS);
}

export function chatSnapshotHeight(epoch) {
  if (!Number.isSafeInteger(epoch) || epoch < 1) throw new RangeError("chat snapshot epoch must be at least 1");
  return epoch * CHAT_SNAPSHOT_EPOCH_BLOCKS - 1;
}

function snapshotLeaf(value, index) {
  const leaf = canonicalField(value, `chat snapshot leaf ${index}`);
  // Zero is the empty-leaf value, so a real commitment of zero would be indistinguishable from padding.
  if (leaf === 0n) throw new RangeError(`chat snapshot leaf ${index} must be nonzero`);
  return leaf;
}

// Builds every level of the CHAT_SNAPSHOT_TREE_DEPTH snapshot tree. Leaves are note commitments in chain order and
// missing right children use the note-tree zero subtrees, so the root matches computeNoteTreeRoot at the same depth.
// Each level stores only its populated prefix (ceil(n / 2^level) nodes) plus the zero-subtree table, so a
// depth-32 tree never allocates 2^32 entries.
export async function buildChatSnapshotTree(commitments, depth = CHAT_SNAPSHOT_TREE_DEPTH) {
  if (!Array.isArray(commitments)) throw new TypeError("chat snapshot commitments must be an array");
  if (BigInt(commitments.length) > 1n << BigInt(depth)) throw new RangeError("chat snapshot tree is full");
  const poseidon = await getPoseidon();
  const zeroStrings = await noteTreeZeroNodes(depth);
  const zeros = zeroStrings.map(BigInt);
  const levels = [commitments.map(snapshotLeaf)];
  for (let level = 0; level < depth; level++) {
    const current = levels[level];
    const parents = [];
    for (let left = 0; left < current.length; left += 2) {
      const right = left + 1 < current.length ? current[left + 1] : zeros[level];
      parents.push(poseidon.F.toObject(poseidon([current[left], right])));
    }
    levels.push(parents);
  }
  const root = levels[depth].length === 1 ? levels[depth][0] : zeros[depth];
  return Object.freeze({ depth, zeros, levels, root, leafCount: commitments.length });
}

export function chatSnapshotLevelRow(tree, level) {
  if (!Number.isSafeInteger(level) || level < 0 || level > tree.depth)
    throw new RangeError("chat snapshot level is invalid");
  return tree.levels[level];
}

// Authentication path for the prover's own note. The node API never serves this by commitment.
export function chatSnapshotPath(tree, leafIndex) {
  if (!Number.isSafeInteger(leafIndex) || leafIndex < 0 || leafIndex >= tree.leafCount)
    throw new RangeError("chat snapshot leaf index is out of range");
  const pathElements = [];
  const pathIndices = [];
  // Indices reach 2^32 - 1 at depth 32, past the 32-bit signed range of JS bit operators, so use arithmetic.
  let index = leafIndex;
  for (let level = 0; level < tree.depth; level++) {
    const bit = index % 2;
    const siblingIndex = bit === 1 ? index - 1 : index + 1;
    const row = tree.levels[level];
    pathElements.push(siblingIndex < row.length ? row[siblingIndex] : tree.zeros[level]);
    pathIndices.push(bit);
    index = (index - bit) / 2;
  }
  return { pathElements, pathIndices };
}

// Concatenates field elements as 32-byte big-endian words (the node API binary row format).
export function encodeChatFieldRow(values) {
  const bytes = new Uint8Array(values.length * FIELD_BYTES);
  values.forEach((value, index) => {
    let remaining = canonicalField(value, `chat field row value ${index}`);
    for (let offset = FIELD_BYTES - 1; offset >= 0; offset--) {
      bytes[index * FIELD_BYTES + offset] = Number(remaining & 0xffn);
      remaining >>= 8n;
    }
  });
  return bytes;
}

export function decodeChatFieldRow(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length % FIELD_BYTES !== 0)
    throw new TypeError("chat field row must be a whole number of 32-byte words");
  const values = [];
  for (let start = 0; start < bytes.length; start += FIELD_BYTES) {
    let value = 0n;
    for (let offset = 0; offset < FIELD_BYTES; offset++) value = (value << 8n) | BigInt(bytes[start + offset]);
    if (value >= BN254_SCALAR_MODULUS) throw new RangeError("chat field row value is not canonical");
    values.push(value);
  }
  return values;
}

// chatPkHash = Poseidon(high 128 bits, low 128 bits) of a 32-byte BIP340 x-only public key.
export async function chatPkHash(xOnlyPublicKeyHex) {
  if (typeof xOnlyPublicKeyHex !== "string" || !/^[0-9a-f]{64}$/.test(xOnlyPublicKeyHex))
    throw new TypeError("chat public key must be 32-byte lowercase hex");
  const poseidon = await getPoseidon();
  const high = BigInt(`0x${xOnlyPublicKeyHex.slice(0, 32)}`);
  const low = BigInt(`0x${xOnlyPublicKeyHex.slice(32)}`);
  return poseidon.F.toObject(poseidon([high, low]));
}

// groupNf = Poseidon(CHAT_GROUP_NULLIFIER_DOMAIN, sk, rho, groupId, epoch), matching hold.circom.
export async function chatGroupNullifier({ sk, rho, groupId, epoch }) {
  const poseidon = await getPoseidon();
  const inputs = [
    CHAT_GROUP_NULLIFIER_DOMAIN,
    // Secrets and rhos are reduced mod p exactly as the circuit and deriveTransferNullifier do.
    toCircuitField(sk, "note secret"),
    toCircuitField(rho, "note rho"),
    canonicalField(groupId, "chat group id"),
    canonicalField(epoch, "chat epoch"),
  ];
  return poseidon.F.toObject(poseidon(inputs));
}

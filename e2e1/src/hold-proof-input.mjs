import { CHAT_HOLD_MAX_NOTES, CHAT_SNAPSHOT_TREE_DEPTH } from "../../packages/zsat-core/src/params/chat-snapshot.mjs";
import { chatGroupNullifier, chatSnapshotPath } from "../../packages/zsat-core/src/rules/chat-snapshot.mjs";
import { findChatNullifierLowLeaf } from "../../packages/zsat-core/src/rules/chat-nullifier-tree.mjs";
import { canonicalField } from "../../packages/zsat-core/src/rules/note-primitives.mjs";
import { deriveTransferNullifier, toCircuitField } from "../../packages/zsat-core/src/rules/transfer-rho.mjs";

const U64_MAX = 0xffffffffffffffffn;
// hold.circom pins assetId to ZSAT.
const ZSAT_ASSET_ID = 0n;

function u64(value, label) {
  const amount = BigInt(value);
  if (amount < 0n || amount > U64_MAX) throw new RangeError(`${label} must fit u64`);
  return amount;
}

// Public signals in hold.circom declaration order:
// root, nfRoot, assetId, groupId, epoch, threshold, groupNf[4], chatPkHash.
export function holdPublicSignals({ root, nfRoot, groupId, epoch, threshold, groupNf, chatPkHash }) {
  if (!Array.isArray(groupNf) || groupNf.length !== CHAT_HOLD_MAX_NOTES)
    throw new TypeError(`groupNf must have ${CHAT_HOLD_MAX_NOTES} entries`);
  return [
    canonicalField(root, "snapshot root"),
    canonicalField(nfRoot, "nullifier snapshot root"),
    ZSAT_ASSET_ID,
    canonicalField(groupId, "chat group id"),
    canonicalField(epoch, "chat epoch"),
    u64(threshold, "threshold"),
    ...groupNf.map((value, index) => canonicalField(value, `groupNf ${index}`)),
    canonicalField(chatPkHash, "chatPkHash"),
  ].map(String);
}

function dummySlot() {
  return {
    sk: 0n,
    v: 0n,
    c: 0n,
    rho: 0n,
    s: 0n,
    pathElements: Array(CHAT_SNAPSHOT_TREE_DEPTH).fill(0n),
    pathIndices: Array(CHAT_SNAPSHOT_TREE_DEPTH).fill(0),
    groupNf: 0n,
    lowValue: 0n,
    lowNextIndex: 0n,
    lowNextValue: 0n,
    nfPathElements: Array(CHAT_SNAPSHOT_TREE_DEPTH).fill(0n),
    nfPathIndices: Array(CHAT_SNAPSHOT_TREE_DEPTH).fill(0),
  };
}

// Low-leaf opening proving the note's spend nullifier is absent from the snapshot's spent-nullifier tree.
async function lowLeafOpening(nullifierTree, note) {
  const spendNullifier = await deriveTransferNullifier(note.sk, note.rho);
  const found = findChatNullifierLowLeaf(nullifierTree.nullifierLeaves, spendNullifier);
  if (found === null) throw new RangeError("hold proof note was already spent at the snapshot height");
  const { pathElements, pathIndices } = chatSnapshotPath(nullifierTree, found.leafIndex);
  return {
    lowValue: found.leaf.value,
    lowNextIndex: found.leaf.nextIndex,
    lowNextValue: found.leaf.nextValue,
    nfPathElements: pathElements,
    nfPathIndices: pathIndices,
  };
}

// notes: [{ sk, valueAtomic, credits, rho, s, leafIndex }], each opening a commitment in tree; nullifierTree is
// the same epoch's spent-nullifier tree. Unused slots are zero-value dummies, which hold.circom exempts from both
// trees and forces to groupNf = 0.
export async function buildHoldProofInput({ tree, nullifierTree, notes, groupId, epoch, threshold, chatPkHash }) {
  if (!Array.isArray(notes) || notes.length < 1 || notes.length > CHAT_HOLD_MAX_NOTES)
    throw new RangeError(`hold proofs take 1..${CHAT_HOLD_MAX_NOTES} notes`);
  const slots = [];
  for (const note of notes) {
    const value = u64(note.valueAtomic, "note value");
    if (value === 0n) throw new RangeError("hold proof notes must have a nonzero value");
    const { pathElements, pathIndices } = chatSnapshotPath(tree, note.leafIndex);
    slots.push({
      sk: toCircuitField(note.sk, "note secret"),
      v: value,
      c: u64(note.credits, "note credits"),
      rho: toCircuitField(note.rho, "note rho"),
      s: canonicalField(note.s ?? 0, "note salt"),
      pathElements,
      pathIndices,
      groupNf: await chatGroupNullifier({ sk: note.sk, rho: note.rho, groupId, epoch }),
      ...(await lowLeafOpening(nullifierTree, note)),
    });
  }
  while (slots.length < CHAT_HOLD_MAX_NOTES) slots.push(dummySlot());
  const groupNf = slots.map((slot) => slot.groupNf);
  const column = (name) => slots.map((slot) => String(slot[name]));
  const circuitInput = {
    root: String(tree.root),
    nfRoot: String(nullifierTree.root),
    assetId: String(ZSAT_ASSET_ID),
    groupId: String(canonicalField(groupId, "chat group id")),
    epoch: String(canonicalField(epoch, "chat epoch")),
    threshold: String(u64(threshold, "threshold")),
    groupNf: groupNf.map(String),
    chatPkHash: String(canonicalField(chatPkHash, "chatPkHash")),
    sk: column("sk"),
    v: column("v"),
    c: column("c"),
    rho: column("rho"),
    s: column("s"),
    pathElements: slots.map((slot) => slot.pathElements.map(String)),
    pathIndices: slots.map((slot) => slot.pathIndices.map(String)),
    lowValue: column("lowValue"),
    lowNextIndex: column("lowNextIndex"),
    lowNextValue: column("lowNextValue"),
    nfPathElements: slots.map((slot) => slot.nfPathElements.map(String)),
    nfPathIndices: slots.map((slot) => slot.nfPathIndices.map(String)),
  };
  return { circuitInput, groupNf };
}

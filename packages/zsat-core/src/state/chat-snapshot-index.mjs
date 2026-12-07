import { CHAT_SNAPSHOT_EPOCH_BLOCKS } from "../params/chat-snapshot.mjs";
import { buildChatSnapshotTree, chatSnapshotHeight } from "../rules/chat-snapshot.mjs";
import { buildChatNullifierTree } from "../rules/chat-nullifier-tree.mjs";

// Records, for each finished epoch, how many note commitments and spent nullifiers existed after block
// epoch * 1008 - 1. Snapshot leaves are the first leafCount chain-ordered noteCommitments of the ledger; the
// nullifier tree takes the first nfCount spends of the index's own chain-ordered spend log.
// The index is derived from replay and is not part of the state root; a reorg rolls it back with the chain.
export function createChatSnapshotIndex() {
  return { tipHeight: -1, epochs: new Map(), spends: [] };
}

export function recordChatSnapshotBlock(index, { height, noteLeafCount, newSpentNullifiers }) {
  if (!Number.isSafeInteger(height) || height !== index.tipHeight + 1)
    throw new RangeError(`chat snapshot index expected block ${index.tipHeight + 1}, got ${height}`);
  if (!Number.isSafeInteger(noteLeafCount) || noteLeafCount < 0)
    throw new RangeError("chat snapshot note leaf count must be a non-negative integer");
  if (!Array.isArray(newSpentNullifiers)) throw new TypeError("chat snapshot block spends must be an array");
  index.tipHeight = height;
  for (const nullifier of newSpentNullifiers) index.spends.push({ height, nullifier: String(nullifier) });
  if ((height + 1) % CHAT_SNAPSHOT_EPOCH_BLOCKS !== 0) return null;
  // Exact division: height + 1 is a multiple of the epoch length here.
  const epoch = (height + 1) / CHAT_SNAPSHOT_EPOCH_BLOCKS;
  const record = Object.freeze({ epoch, height, leafCount: noteLeafCount, nfCount: index.spends.length });
  index.epochs.set(epoch, record);
  return record;
}

export function rollbackChatSnapshotIndex(index, rollbackToHeight) {
  if (!Number.isSafeInteger(rollbackToHeight) || rollbackToHeight < -1 || rollbackToHeight > index.tipHeight)
    throw new RangeError("chat snapshot rollback height is outside the indexed chain");
  for (const epoch of [...index.epochs.keys()]) {
    if (chatSnapshotHeight(epoch) > rollbackToHeight) index.epochs.delete(epoch);
  }
  // Spends are appended in height order, so the rolled-back ones form a suffix.
  let keptSpends = index.spends.length;
  while (keptSpends > 0 && index.spends[keptSpends - 1].height > rollbackToHeight) keptSpends -= 1;
  index.spends.length = keptSpends;
  index.tipHeight = rollbackToHeight;
}

export function chatSnapshotRecord(index, epoch) {
  return index.epochs.get(epoch) ?? null;
}

export function latestChatSnapshotRecord(index) {
  let latest = null;
  for (const record of index.epochs.values()) if (latest === null || record.epoch > latest.epoch) latest = record;
  return latest;
}

export async function buildChatSnapshotForRecord(record, noteCommitments, index) {
  if (!Array.isArray(noteCommitments) || noteCommitments.length < record.leafCount)
    throw new RangeError("ledger note commitments do not cover the chat snapshot");
  if (index.spends.length < record.nfCount) throw new RangeError("chat spend log does not cover the snapshot");
  const notes = await buildChatSnapshotTree(noteCommitments.slice(0, record.leafCount));
  const spentNullifiers = index.spends.slice(0, record.nfCount).map(({ nullifier }) => nullifier);
  const nullifiers = await buildChatNullifierTree(spentNullifiers);
  return Object.freeze({ notes, nullifiers });
}

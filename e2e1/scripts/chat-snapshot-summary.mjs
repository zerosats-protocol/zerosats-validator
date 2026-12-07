import { performance } from "node:perf_hooks";
import { buildChatSnapshotForRecord } from "../../packages/zsat-core/src/state/chat-snapshot-index.mjs";

// Rebuilds every recorded epoch snapshot from the replayed ledger; used by the replay scripts' JSON summary.
export async function summarizeChatSnapshots(index, noteCommitments) {
  const startedAt = performance.now();
  const records = [...index.epochs.values()].sort((left, right) => left.epoch - right.epoch);
  const rows = [];
  for (const record of records) {
    const { notes, nullifiers } = await buildChatSnapshotForRecord(record, noteCommitments ?? [], index);
    rows.push({
      epoch: record.epoch,
      height: record.height,
      root: notes.root.toString(),
      leafCount: record.leafCount,
      nfRoot: nullifiers.root.toString(),
      nfCount: record.nfCount,
    });
  }
  return { rows, buildMs: Number((performance.now() - startedAt).toFixed(2)) };
}

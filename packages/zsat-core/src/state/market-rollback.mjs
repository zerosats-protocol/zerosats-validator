import { replayMarketBlocks } from "./market-replay.mjs";
import { restoreMarketUndoRecord } from "./market-undo.mjs";

// The undo records that undo every block above rollbackToHeight, newest first, or null when the retained window
// cannot cover a rollback of rollbackDepth blocks. Shared by checkpoint rollback and createMarketChainState.
export function selectMarketRollbackRecords(undoHistory, rollbackToHeight, rollbackDepth, undoWindowBlocks) {
  const rollbackRecords = Array.isArray(undoHistory)
    ? undoHistory.filter((record) => record.height > rollbackToHeight).sort((left, right) => right.height - left.height)
    : [];
  if (rollbackDepth > undoWindowBlocks || rollbackRecords.length !== rollbackDepth) return null;
  return rollbackRecords;
}

export async function rollbackMarketBlocksInternal(options, undoWindowBlocks, replayRunner = replayMarketBlocks) {
  const { blocks, rollbackToHeight, ...replayOptions } = options;
  if (!Array.isArray(blocks) || !Number.isSafeInteger(rollbackToHeight) || rollbackToHeight < -1) {
    throw new TypeError("blocks and an integer rollback height are required");
  }
  const rollbackDepth = blocks.filter((block) => block.height > rollbackToHeight).length;
  const rollbackRecords = selectMarketRollbackRecords(
    replayOptions.initialLedger?.__marketUndoHistory,
    rollbackToHeight,
    rollbackDepth,
    undoWindowBlocks,
  );
  if (rollbackRecords && replayOptions.initialNodeLedger) {
    const restoredLedger = structuredClone(replayOptions.initialLedger);
    const restoredNodeLedger = structuredClone(replayOptions.initialNodeLedger);
    for (const record of rollbackRecords) {
      restoreMarketUndoRecord(restoredLedger, restoredNodeLedger, record);
    }
    // No block is replayed here, so the views are built at the rollback height rather than height 0.
    // consensus-math-allow: clamps a block height to the genesis height.
    const viewHeight = Math.max(rollbackToHeight, 0);
    return replayRunner({
      ...replayOptions,
      blocks: [],
      initialLedger: restoredLedger,
      initialNodeLedger: restoredNodeLedger,
      viewHeight,
    });
  }
  const { initialLedger, initialNodeLedger, ...freshReplayOptions } = replayOptions;
  const retainedBlocks = blocks.filter((block) => block.height <= rollbackToHeight);
  const undoBase = initialLedger?.__marketUndoBase;
  if (undoBase && undoBase.firstHeight <= rollbackToHeight + 1) {
    return replayRunner({
      ...freshReplayOptions,
      blocks: retainedBlocks.filter((block) => block.height >= undoBase.firstHeight),
      initialLedger: undoBase.ledger,
      initialNodeLedger: undoBase.nodeLedger,
    });
  }
  // Without a usable baseline, the tip ledger must not be reused: replay from an empty ledger.
  return replayRunner({ ...freshReplayOptions, blocks: retainedBlocks });
}

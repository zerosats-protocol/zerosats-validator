import { replayMarketBlocks } from "./market-replay.mjs";
import { MARKET_UNDO_WINDOW_BLOCKS } from "../params/consensus.mjs";
import { rollbackMarketBlocksInternal } from "./market-rollback.mjs";

// Shape check for one block handed to a single-block apply; shared by applyMarketBlock and createMarketChainState.
export function assertMarketBlockShape(block) {
  if (!block || !Number.isSafeInteger(block.height) || block.height < 0 || !Array.isArray(block.transactions)) {
    throw new TypeError("block must contain a nonnegative height and transaction array");
  }
}

export async function applyMarketBlock({ block, ...options }) {
  assertMarketBlockShape(block);
  return replayMarketBlocks({ ...options, blocks: [block] });
}

/**
 * Undo-based rollback returns an empty `stateRoots` array because it reuses block undo records.
 * Replaying fallback returns roots for the retained blocks. Callers must treat this field as
 * roots computed during the rollback operation, not as a complete root history.
 */
export async function rollbackMarketBlocks({ blocks, rollbackToHeight, ...options }) {
  if (Object.hasOwn(options, "marketUndoWindowBlocks")) {
    throw new TypeError("market undo window overrides are restricted to testing rollback");
  }
  return rollbackMarketBlocksInternal({ blocks, rollbackToHeight, ...options }, MARKET_UNDO_WINDOW_BLOCKS);
}

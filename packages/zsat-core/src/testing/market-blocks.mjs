import { rollbackMarketBlocksInternal } from "../state/market-rollback.mjs";
import { MARKET_UNDO_WINDOW_BLOCKS } from "../params/consensus.mjs";
import { replayMarketBlocksWithTestConfiguration } from "./market-replay.mjs";

export function rollbackMarketBlocksForTesting(options, testConfiguration, undoWindowBlocks) {
  if (!Number.isSafeInteger(undoWindowBlocks) || undoWindowBlocks < 1 || undoWindowBlocks > MARKET_UNDO_WINDOW_BLOCKS) {
    throw new RangeError("test market undo window is outside the validated range");
  }
  const replayRunner = (replayOptions) =>
    replayMarketBlocksWithTestConfiguration(
      { ...replayOptions, includeStateProjection: false },
      testConfiguration,
      false,
      "v2",
      undoWindowBlocks,
    );
  return rollbackMarketBlocksInternal(options, undoWindowBlocks, replayRunner);
}

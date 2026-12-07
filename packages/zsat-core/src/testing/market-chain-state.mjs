import { createMarketChainStateInternal } from "../state/market-chain-state.mjs";
import { replayMarketBlocksInternal } from "../state/market-replay-implementation.mjs";

export function createMarketChainStateForTesting(options, testConfiguration) {
  if (!testConfiguration || typeof testConfiguration !== "object") {
    throw new TypeError("market chain testing requires validated test configuration");
  }
  const replayRunner = (replayOptions) => replayMarketBlocksInternal(replayOptions, testConfiguration);
  return createMarketChainStateInternal(options, replayRunner);
}

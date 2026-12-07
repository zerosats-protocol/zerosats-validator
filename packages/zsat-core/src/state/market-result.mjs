import { getMarketPriceView } from "../rules/market-price-view.mjs";
import { createStatusViewFromConsensusState } from "../status-view.mjs";
import { stateDigest } from "./market-state.mjs";

export function buildMarketViews({ ledger, state, config, height }) {
  return {
    marketPriceView: getMarketPriceView({ ledger, height }),
    statusView: config?.protocol?.network ? createStatusViewFromConsensusState({ state, config, height }) : null,
  };
}

// The height the result's views describe: the last replayed block; for a replay of no blocks (rollback, checkpoint
// construction, failed-block restore) the caller's explicit viewHeight, else the ledger's last computed state-root
// height, else 0. Height 0 for a restored ledger made the price view reject downshift records above it.
export function marketReplayViewHeight({ orderedBlocks, nodeLedger, viewHeight = null }) {
  const lastBlockHeight = orderedBlocks.at(-1)?.height;
  if (lastBlockHeight !== undefined) return lastBlockHeight;
  if (viewHeight !== null) {
    if (!Number.isSafeInteger(viewHeight) || viewHeight < 0) throw new TypeError("viewHeight must be a block height");
    return viewHeight;
  }
  return nodeLedger?.computedStateRootHistory?.at(-1)?.height ?? 0;
}

export function buildMarketReplayResult({
  events,
  stateRoots,
  ledger,
  nodeLedger,
  orderedBlocks,
  config,
  rootMode,
  viewHeight = null,
}) {
  const final = stateDigest(ledger, nodeLedger, null, rootMode);
  const height = marketReplayViewHeight({ orderedBlocks, nodeLedger, viewHeight });
  return {
    events,
    stateRoots,
    ledger,
    nodeLedger,
    ...buildMarketViews({ ledger, state: final.state, config, height }),
    ...final,
  };
}

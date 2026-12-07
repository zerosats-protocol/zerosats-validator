import { replayMarketBlocksInternal } from "./market-replay-implementation.mjs";

function rejectTestingReplayOptions(options) {
  if (Object.hasOwn(options ?? {}, "takeInitialStateOwnership")) {
    throw new TypeError("ledger ownership is restricted to createMarketChainState");
  }
  for (const option of ["rootMode", "legacyRootHasher", "testConfiguration", "crossCheckLegacyRoot"]) {
    if (Object.hasOwn(options ?? {}, option)) {
      throw new TypeError(`${option} is restricted to testing replay`);
    }
  }
}

// Options of the removed historical replay paths. A caller that still passes one is refused instead of silently
// getting formal replay; every replay entry point (market, mint, chain state) checks this.
export function rejectRemovedHistoricalOptions(options) {
  const removedHistoricalOptions = [
    "allowHistorical",
    "allowHistoricalClaimCarrier",
    "initialMintTxids",
    "ignoredMintTxids",
    "decodeHistoricalPayload",
    "decompressHistoricalProof",
    "verifyHistoricalDigestHbody",
  ];
  for (const option of removedHistoricalOptions) {
    if (Object.hasOwn(options ?? {}, option)) {
      throw new TypeError(`${option} was removed with the historical replay paths`);
    }
  }
  for (const block of options?.blocks ?? []) {
    for (const option of ["allowHistorical", "allowHistoricalClaimCarrier"]) {
      if (Object.hasOwn(block ?? {}, option)) {
        throw new TypeError(`${option} was removed with the historical replay paths`);
      }
    }
  }
}

// Options the formal (non-testing) entry points refuse; shared by replayMarketBlocks and createMarketChainState.
export function assertFormalReplayOptions(options) {
  rejectTestingReplayOptions(options);
  rejectRemovedHistoricalOptions(options);
  if (Object.hasOwn(options ?? {}, "testScaleParameters")) {
    throw new TypeError("replayMarketBlocks does not accept test scale parameters");
  }
  if (Object.hasOwn(options ?? {}, "onStateRoot")) {
    throw new TypeError("replayMarketBlocks does not expose state-root inspection hooks");
  }
  if (Object.hasOwn(options ?? {}, "marketUndoWindowBlocks")) {
    throw new TypeError("market undo window overrides are restricted to testing replay");
  }
  if (Object.hasOwn(options ?? {}, "includeStateProjection")) {
    throw new TypeError("state projections are restricted to testing replay");
  }
}

export function replayMarketBlocks(options) {
  assertFormalReplayOptions(options);
  return replayMarketBlocksInternal(options, null);
}

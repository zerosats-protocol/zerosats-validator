// Market-open gate rules with no hashing or curve dependencies, shared by consensus (node-ledger.mjs) and by the
// wallet browser entry point.

// One definition of the opening threshold: from mintCloseHeight + openFallbackDelayBlocks on, a still-closed market
// needs fallbackMinimumNodes valid nodes instead of minimumNodes. Used by consensus and by getMarketOpenStatus.
export function marketOpenRequirement(params, mintCloseHeight, height) {
  const fallbackHeight = mintCloseHeight === null ? null : mintCloseHeight + params.openFallbackDelayBlocks;
  const fallbackActive = fallbackHeight !== null && height >= fallbackHeight;
  return {
    fallbackHeight,
    fallbackActive,
    requiredNodes: fallbackActive ? params.fallbackMinimumNodes : params.minimumNodes,
  };
}

function optionalHeight(value, label) {
  if (value === null || value === undefined) return null;
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`${label} must be a nonnegative safe integer`);
  return value;
}

// Read-only view of the market-open gate for wallets and status pages. `record` holds the replayed nodeLedger fields
// and `validNodeCount` from countValidMarketNodes; `params` are the network's market parameters
// (NETWORK_MARKET_PARAMETERS[network]). There is no default: a regtest default would silently give signet or mainnet
// the wrong gate. Nothing is mutated.
export function getMarketOpenStatus(record, height, params) {
  if (!Number.isSafeInteger(height) || height < 0) throw new TypeError("height must be a nonnegative safe integer");
  const atLeast = (value, minimum) => Number.isSafeInteger(value) && value >= minimum;
  if (
    !params ||
    !atLeast(params.minimumNodes, 1) ||
    !atLeast(params.fallbackMinimumNodes, 1) ||
    !atLeast(params.openFallbackDelayBlocks, 0) ||
    !atLeast(params.marketWarmupBlocks, 0)
  ) {
    throw new TypeError(
      "getMarketOpenStatus needs the network's market parameters (NETWORK_MARKET_PARAMETERS[network])",
    );
  }
  const openedAtHeight = optionalHeight(record?.marketOpenedAtHeight, "marketOpenedAtHeight");
  const candidateSinceHeight = optionalHeight(record?.marketCandidateSinceHeight, "marketCandidateSinceHeight");
  const mintCloseHeight = optionalHeight(record?.mintCloseHeight, "mintCloseHeight");
  const validNodeCount = record?.validNodeCount ?? 0;
  if (!Number.isSafeInteger(validNodeCount) || validNodeCount < 0) {
    throw new TypeError("validNodeCount must be a nonnegative safe integer");
  }
  const { fallbackHeight, fallbackActive, requiredNodes } = marketOpenRequirement(params, mintCloseHeight, height);
  const open = openedAtHeight !== null;
  const opensAtHeight = open
    ? openedAtHeight
    : candidateSinceHeight !== null && validNodeCount >= requiredNodes
      ? marketOpensAtHeight(params, candidateSinceHeight)
      : null;
  return {
    open,
    openedAtHeight,
    validNodeCount,
    requiredNodes,
    fallbackActive,
    fallbackHeight,
    candidateSinceHeight,
    opensAtHeight,
  };
}

// The market opens marketWarmupBlocks after it became a candidate.
export function marketOpensAtHeight(params, candidateSinceHeight) {
  return candidateSinceHeight + params.marketWarmupBlocks;
}

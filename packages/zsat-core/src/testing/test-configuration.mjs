import {
  MIN_STAKE_ATOMIC,
  MIN_VALID_NODES_TO_OPEN,
  MINT_DURATION_BLOCKS,
  MINT_TOTAL_SHARES,
  getMintStartHeight,
  assertSupportedNetwork,
  OPEN_WARMUP_BLOCKS,
} from "../params/consensus.mjs";

// A test chain's MINT start: the config's own mint_start_height (an integer, never null or a string), otherwise the
// network's frozen value. Every testing entry reads it from here.
export function testMintStartHeight(config, network) {
  const configured = config?.mint?.mint_start_height;
  if (configured === undefined) return getMintStartHeight(network);
  if (!Number.isSafeInteger(configured) || configured < 0) {
    throw new RangeError("test mint.mint_start_height must be a nonnegative integer block height");
  }
  return configured;
}

export function createValidatedTestConfiguration(
  config,
  { marketGateEnabled = true, ruleVersions = undefined, launchPhase = undefined } = {},
) {
  if (typeof marketGateEnabled !== "boolean") throw new TypeError("test marketGateEnabled must be a boolean");
  const network = assertSupportedNetwork(config?.protocol?.network);
  const mint = {
    maxShares: Number(config?.mint?.max_shares),
    lockDurationBlocks: Number(config?.mint?.lock_duration_blocks),
    mintStartHeight: testMintStartHeight(config, network),
  };
  const market = {
    minimumNodes: Number(config?.market?.min_valid_nodes_to_open),
    warmupBlocks: Number(config?.market?.open_warmup_blocks),
  };
  let minimumStakeAtomic;
  try {
    minimumStakeAtomic = BigInt(config?.nodes?.stake_atomic_zsat);
  } catch {
    throw new TypeError("test nodes.stake_atomic_zsat must be an integer");
  }
  if (!Number.isSafeInteger(mint.maxShares) || mint.maxShares < 1 || mint.maxShares > MINT_TOTAL_SHARES)
    throw new RangeError("test mint.max_shares is outside the configured test range");
  if (
    !Number.isSafeInteger(mint.lockDurationBlocks) ||
    mint.lockDurationBlocks < 1 ||
    mint.lockDurationBlocks > MINT_DURATION_BLOCKS
  )
    throw new RangeError("test mint.lock_duration_blocks is outside the configured test range");
  if (!Number.isSafeInteger(mint.mintStartHeight) || mint.mintStartHeight < 0) {
    throw new RangeError("test mint.mint_start_height must be a nonnegative block height");
  }
  if (
    !Number.isSafeInteger(market.minimumNodes) ||
    market.minimumNodes < 1 ||
    market.minimumNodes > MIN_VALID_NODES_TO_OPEN
  )
    throw new RangeError("test market.min_valid_nodes_to_open is outside the configured test range");
  if (!Number.isSafeInteger(market.warmupBlocks) || market.warmupBlocks < 0 || market.warmupBlocks > OPEN_WARMUP_BLOCKS)
    throw new RangeError("test market.open_warmup_blocks is outside the configured test range");
  if (minimumStakeAtomic < 1n || minimumStakeAtomic > MIN_STAKE_ATOMIC)
    throw new RangeError("test nodes.stake_atomic_zsat is outside the configured test range");
  return Object.freeze({
    mint: Object.freeze(mint),
    market: Object.freeze(market),
    nodes: Object.freeze({ minimumStakeAtomic }),
    marketGateEnabled,
    // Replays the test network with another network's rule versions (ruleVersionsFor); its own by default.
    ...(ruleVersions === undefined ? {} : { ruleVersions }),
    // Likewise its launch phases (as launchPhaseFor returns them).
    ...(launchPhase === undefined ? {} : { launchPhase }),
  });
}

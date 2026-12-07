import { MINT_DURATION_BLOCKS, MINT_TOTAL_SHARES } from "../params/consensus.mjs";
import { replayMarketBlocksInternal } from "../state/market-replay-implementation.mjs";
import { hashState } from "../state/state-root.mjs";
import { testMintStartHeight } from "./test-configuration.mjs";

export function replayMarketBlocksWithTestConfiguration(
  options,
  testConfiguration,
  crossCheckLegacyRoot = false,
  rootMode = "v2",
  marketUndoWindowBlocks,
) {
  if (typeof crossCheckLegacyRoot !== "boolean") {
    throw new TypeError("crossCheckLegacyRoot must be a boolean");
  }
  if (rootMode !== "v2" && rootMode !== "v1-benchmark") {
    throw new TypeError("unsupported state-root benchmark mode");
  }
  const maxShares = Number(testConfiguration?.mint?.maxShares);
  const lockDurationBlocks = Number(testConfiguration?.mint?.lockDurationBlocks);
  const mintStartHeight = Number(testConfiguration?.mint?.mintStartHeight);
  if (!Number.isSafeInteger(maxShares) || maxShares < 1 || maxShares > MINT_TOTAL_SHARES) {
    throw new RangeError("test mint maxShares is outside the validated test configuration range");
  }
  if (
    !Number.isSafeInteger(lockDurationBlocks) ||
    lockDurationBlocks < 1 ||
    lockDurationBlocks > MINT_DURATION_BLOCKS
  ) {
    throw new RangeError("test mint lock duration is outside the validated test configuration range");
  }
  if (!Number.isSafeInteger(mintStartHeight) || mintStartHeight < 0) {
    throw new RangeError("test mint start height is outside the validated test configuration range");
  }
  const config = options?.config;
  if (
    Number(config?.mint?.max_shares) !== maxShares ||
    Number(config?.mint?.lock_duration_blocks) !== lockDurationBlocks ||
    testMintStartHeight(config, config?.protocol?.network) !== mintStartHeight ||
    Number(config?.market?.min_valid_nodes_to_open) !== testConfiguration.market?.minimumNodes ||
    Number(config?.market?.open_warmup_blocks) !== testConfiguration.market?.warmupBlocks ||
    BigInt(config?.nodes?.stake_atomic_zsat) !== testConfiguration.nodes?.minimumStakeAtomic
  ) {
    throw new TypeError("test configuration does not match the replay config values");
  }
  const replayOptions = marketUndoWindowBlocks === undefined ? options : { ...options, marketUndoWindowBlocks };
  return replayMarketBlocksInternal(
    replayOptions,
    testConfiguration,
    crossCheckLegacyRoot ? (state) => hashState(state) : null,
    rootMode,
  );
}

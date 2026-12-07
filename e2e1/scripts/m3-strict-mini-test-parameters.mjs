// Test-only scale settings for the M3 strict mini chain.
// These values are consumed only by the regtest generator, never production code.
export const M3_STRICT_MINI_TEST_PARAMETERS = Object.freeze({
  rpcPort: 18453,
  p2pPort: 18454,
  // 850 leaves room to mint reserve shares before the regtest-only MINT close.
  lockDurationBlocks: 850,
  marketMinimumNodes: 3,
  marketStakeNodeCount: 1,
  marketWarmupBlocks: 144,
  marketStakeReserveShares: 180,
  // Reserve one tenth of the note value for the formal one-tick price burn.
  lowPriceListingShareBps: 9_000,
});

// Root-only scale points for the 1x/2x/4x incremental growth benchmark.
export const STATE_ROOT_V2_BENCHMARK_LENGTHS = Object.freeze([5_043, 10_086, 20_172]);

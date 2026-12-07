// Isolated rehearsal defaults for the M4 coverage script. These parameters are never consumed by production modules.
export const M4_COVERAGE_SMOKE_PARAMETERS = Object.freeze({
  fixtureDir: "fixtures/m4-coverage-smoke",
  datadir: "/tmp/zerosats-m4-coverage-smoke-run58",
  rpcPort: 38916,
  p2pPort: 38917,
  totalSharesCap: 1612,
  mainMintTransactionCount: 4,
  skipReorgs: true,
});

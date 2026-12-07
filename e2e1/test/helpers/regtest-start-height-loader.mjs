const CONSENSUS_MODULE_SUFFIX = "/packages/zsat-core/src/params/consensus.mjs";
const MARKET_CHAIN_STATE_SUFFIX = "/packages/zsat-core/src/state/market-chain-state.mjs";
const ORIGINAL_REGTEST_START =
  "mintStartHeight: 0, // Regtest starts at genesis so fixtures can exercise the full protocol history.";
const TEST_REGTEST_START = "mintStartHeight: 5, // Test-only future start height for the startup integration.";

export async function load(url, context, nextLoad) {
  const loaded = await nextLoad(url, context);
  if (loaded.source === null || loaded.source === undefined) return loaded;
  const originalSource =
    typeof loaded.source === "string" ? loaded.source : Buffer.from(loaded.source).toString("utf8");
  if (url.endsWith(CONSENSUS_MODULE_SUFFIX)) {
    if (!originalSource.includes(ORIGINAL_REGTEST_START)) {
      throw new Error("test loader could not find the frozen regtest MINT start parameter");
    }
    return {
      ...loaded,
      source: originalSource.replace(ORIGINAL_REGTEST_START, TEST_REGTEST_START),
    };
  }

  if (!url.endsWith(MARKET_CHAIN_STATE_SUFFIX) || process.env.ZSAT_TEST_SEED_DIGEST_NOTE !== "true") return loaded;
  const injection = `
  if (process.env.ZSAT_TEST_SEED_DIGEST_NOTE === "true") {
    options = {
      ...options,
      initialNoteCommitments: [process.env.ZSAT_TEST_NOTE_COMMITMENT],
      initialMintedShares: Number(process.env.ZSAT_TEST_MINTED_SHARES),
      initialMintedAtomic: process.env.ZSAT_TEST_NOTE_VALUE_ATOMIC,
      initialCirculatingAtomic: process.env.ZSAT_TEST_NOTE_VALUE_ATOMIC,
    };
  }
`;
  const marker = "  const { config } = options ?? {};";
  if (!originalSource.includes(marker)) throw new Error("test loader could not find market chain state construction");
  return { ...loaded, source: originalSource.replace(marker, `${injection}${marker}`) };
}

// Test-only loader for presign-forwarding-regtest-slow.mjs (never used by a running node):
// - the regtest MINT start height moves to 5, as in regtest-start-height-loader.mjs;
// - ZSAT_TEST_NOTE_COMMITMENTS (comma separated) seeds those notes so several nodes can stake;
// - ZSAT_TEST_LISTINGS_JSON adds listings the presignature store and the catch-up see as on-chain lots. They are
//   an overlay read only by presig-store.mjs and presign-forwarding.mjs, so replay, consensus and state roots are
//   untouched.
// - ZSAT_TEST_MARKET_OPEN opens the market in the first replayed block, instead of after the mint, the fallback delay
//   and the warmup (13,000 blocks).
// It patches the same source text in this release and in a28947a89 (the "older release" node of the test).
const CONSENSUS_MODULE_SUFFIX = "/packages/zsat-core/src/params/consensus.mjs";
const MARKET_CHAIN_STATE_SUFFIX = "/packages/zsat-core/src/state/market-chain-state.mjs";
const NODE_LEDGER_SUFFIX = "/packages/zsat-core/src/state/node-ledger.mjs";
const PRESIGN_STORE_SUFFIX = "/e2e1/node-api/presig-store.mjs";
const FORWARDING_SUFFIX = "/e2e1/node-api/presign-forwarding.mjs";
const ORIGINAL_REGTEST_START =
  "mintStartHeight: 0, // Regtest starts at genesis so fixtures can exercise the full protocol history.";
const TEST_REGTEST_START = "mintStartHeight: 5, // Test-only future start height for the startup integration.";

function replaceOrThrow(source, from, to, what) {
  if (!source.includes(from)) throw new Error(`test loader could not find ${what}`);
  return source.split(from).join(to);
}

const LISTING_OVERLAY = `
globalThis.__zsatTestListings ??= new Map(
  JSON.parse(process.env.ZSAT_TEST_LISTINGS_JSON ?? "[]").map((listing) => [listing.id, listing]),
);
const __zsatTestListing = (snapshot, listingTxid) =>
  globalThis.__zsatTestListings.get(listingTxid) ?? snapshot.ledger.listings.get(listingTxid);
`;

export async function load(url, context, nextLoad) {
  const loaded = await nextLoad(url, context);
  if (loaded.source === null || loaded.source === undefined) return loaded;
  const source = typeof loaded.source === "string" ? loaded.source : Buffer.from(loaded.source).toString("utf8");
  if (url.endsWith(CONSENSUS_MODULE_SUFFIX)) {
    return { ...loaded, source: replaceOrThrow(source, ORIGINAL_REGTEST_START, TEST_REGTEST_START, "MINT start") };
  }
  if (url.endsWith(MARKET_CHAIN_STATE_SUFFIX) && process.env.ZSAT_TEST_NOTE_COMMITMENTS) {
    const injection = `
  options = {
    ...options,
    initialNoteCommitments: process.env.ZSAT_TEST_NOTE_COMMITMENTS.split(","),
    initialMintedShares: Number(process.env.ZSAT_TEST_MINTED_SHARES),
    initialMintedAtomic: process.env.ZSAT_TEST_NOTE_VALUE_ATOMIC,
    initialCirculatingAtomic: process.env.ZSAT_TEST_NOTE_VALUE_ATOMIC,
  };
`;
    const marker = "  const { config } = options ?? {};";
    return { ...loaded, source: replaceOrThrow(source, marker, `${injection}${marker}`, "chain state construction") };
  }
  if (url.endsWith(NODE_LEDGER_SUFFIX) && process.env.ZSAT_TEST_MARKET_OPEN) {
    const marker = "  const validNodeCount = countValidMarketNodes(ledger, height);\n  if (ledger.marketOpenedAtHeight";
    const opened = `  ledger.marketOpenedAtHeight ??= height;\n${marker}`;
    return { ...loaded, source: replaceOrThrow(source, marker, opened, "the market gate") };
  }
  if (url.endsWith(PRESIGN_STORE_SUFFIX) && process.env.ZSAT_TEST_LISTINGS_JSON) {
    const patched = replaceOrThrow(
      source,
      "snapshot.ledger.listings.get(listingTxid)",
      "__zsatTestListing(snapshot, listingTxid)",
      "the presignature store's listing lookup",
    );
    return { ...loaded, source: `${LISTING_OVERLAY}${patched}` };
  }
  if (url.endsWith(FORWARDING_SUFFIX) && process.env.ZSAT_TEST_LISTINGS_JSON) {
    return {
      ...loaded,
      source: replaceOrThrow(
        source,
        "snapshot.ledger?.listings ?? []",
        "[...(snapshot.ledger?.listings ?? []), ...(globalThis.__zsatTestListings ?? [])]",
        "the catch-up listing scan",
      ),
    };
  }
  return loaded;
}

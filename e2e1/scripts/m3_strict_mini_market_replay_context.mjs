import { regtestRuleState } from "./lib/regtest-rule-state.mjs";

export function createMarketReplayContext({
  snapshot,
  replay,
  config,
  testConfiguration,
  anchorInputs,
  listingVkPath,
  readFileSync,
  traceMemory = null,
}) {
  let replaySequence = 0;
  async function currentReplay() {
    replaySequence += 1;
    const replayLabel = `current-replay-${replaySequence}`;
    traceMemory?.(`${replayLabel}:snapshot-start`);
    const chain = await snapshot();
    traceMemory?.(`${replayLabel}:snapshot-complete`, { chain });
    traceMemory?.(`${replayLabel}:replay-start`, { chain });
    const result = await replay(chain.files, config, testConfiguration);
    traceMemory?.(`${replayLabel}:replay-complete`, { chain, result });
    return {
      chain,
      result,
    };
  }

  function marketView(result, height) {
    const ledger = result.ledger;
    const history = ledger.priceHistory;
    const current = history.at(-1);
    const previous = history.at(-2);
    traceMemory?.("market-view:listings-expand-start", { result });
    const listingValues = [...ledger.listings.values()];
    traceMemory?.("market-view:listings-expand-complete", { result });
    const listings = listingValues.map((listing) => ({
      ...listing,
      lots: listing.lots.map((lot) => ({
        ...lot,
        anchorInput: anchorInputs.get(listing.id + ":" + lot.lotIndex) || null,
      })),
    }));
    return {
      ...regtestRuleState(result.nodeLedger, height),
      height,
      config,
      proofKeys: { listing: JSON.parse(readFileSync(listingVkPath, "utf8")) },
      referralBindings: ledger.referralBindings,
      referrers: ledger.referrers,
      nodes: {
        stakes: [...result.nodeLedger.stakes.values()],
        digests: result.nodeLedger.digests,
        marketOpenedAtHeight: result.nodeLedger.marketOpenedAtHeight,
      },
      market: {
        open: true,
        currentPrice: ledger.currentPrice,
        priceHistory: history,
        currentRefHeight: current ? current.height : result.nodeLedger.marketOpenedAtHeight,
        previousRefHeight: previous ? previous.height : undefined,
        allowedRefHeights: [current && current.height, previous && previous.height].filter(Number.isSafeInteger),
        priceByRefHeight: Object.fromEntries(history.map((row) => [row.height, row.price])),
        predictedListingHeight: height + 2,
        listings,
      },
    };
  }

  return { currentReplay, marketView };
}

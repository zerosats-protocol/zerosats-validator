import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { extractMarketBlocks, replayMarketBlocks } from "../src/market-chain-replay.mjs";
import { validateListingTerms } from "../src/market-listing-verifier.mjs";

const [rawDir] = process.argv.slice(2);
if (!rawDir) throw new Error("usage: replay-price-regtest.mjs <raw-chain-dir>");
const config = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));
delete config.nodes; // Isolate the price state machine from the separate node-open gate.
const files = (await readdir(rawDir))
  .filter((name) => /^chain-\d+\.bin$/.test(name))
  .sort()
  .map((name) => ({ height: Number(name.match(/\d+/)[0]), path: resolve(rawDir, name) }));
const blocks = extractMarketBlocks(files, config.protocol.bitcoin_regtest_genesis_hash);
const result = await replayMarketBlocks({
  blocks,
  config,
  verifyListing: async (context) => {
    const terms = validateListingTerms({
      payload: context.payload,
      outputs: context.tx.outputs,
      config,
      listingHeight: context.block.height,
      allowedRefHeights: context.allowedRefHeights,
      priceAtRefHeight: context.priceAtRefHeight,
      ruleVersion: context.ruleVersion,
    });
    return terms.valid ? { valid: true, nullifiers: [], outputCommitments: [] } : terms;
  },
});
console.log(
  JSON.stringify(
    {
      stateRoot: result.stateRoot,
      state: result.state,
      events: result.events,
      priceEvents: result.state.marketPrice.priceEvents,
      priceHistory: result.state.marketPrice.priceHistory,
      marketPriceView: result.marketPriceView,
    },
    null,
    2,
  ),
);

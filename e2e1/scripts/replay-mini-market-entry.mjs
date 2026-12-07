import { replayMarketBlocksWithTestConfiguration } from "../../packages/zsat-core/src/testing/market-replay.mjs";

export async function replayMarketBlocksInChunks(options, testConfiguration) {
  if (!Array.isArray(options?.blocks)) throw new TypeError("chunked replay requires a block array");
  let initialLedger = options.initialLedger ?? null;
  let initialNodeLedger = options.initialNodeLedger ?? null;
  let result;
  const events = [];
  const stateRoots = [];
  for (const block of options.blocks) {
    result = await replayMarketBlocksWithTestConfiguration(
      { ...options, blocks: [block], initialLedger, initialNodeLedger },
      testConfiguration,
    );
    initialLedger = result.ledger;
    initialNodeLedger = result.nodeLedger;
    events.push(...result.events);
    stateRoots.push(...result.stateRoots);
  }
  return { ...result, events, stateRoots };
}

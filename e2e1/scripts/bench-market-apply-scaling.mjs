import { performance } from "node:perf_hooks";
import { applyMarketBlock } from "../../packages/zsat-core/src/state/market-blocks.mjs";
import config from "../config.json" with { type: "json" };
import { STATE_ROOT_V2_BENCHMARK_LENGTHS } from "./m3-strict-mini-test-parameters.mjs";

const measurements = [];
let ledger = null;
let nodeLedger = null;
let stateRoot = null;
let nextHeight = 0;
let cumulativeElapsedMs = 0;
for (const targetHeight of STATE_ROOT_V2_BENCHMARK_LENGTHS) {
  const startedAt = performance.now();
  while (nextHeight < targetHeight) {
    const result = await applyMarketBlock({
      block: { height: nextHeight, transactions: [] },
      config,
      initialLedger: ledger,
      initialNodeLedger: nodeLedger,
    });
    ledger = result.ledger;
    nodeLedger = result.nodeLedger;
    stateRoot = result.stateRoot;
    nextHeight += 1;
  }
  const intervalElapsedMs = Number((performance.now() - startedAt).toFixed(2));
  cumulativeElapsedMs += intervalElapsedMs;
  measurements.push({
    blocks: targetHeight,
    intervalElapsedMs,
    elapsedMs: Number(cumulativeElapsedMs.toFixed(2)),
    stateRoot,
  });
}

const ratios = measurements.slice(1).map((measurement, index) => ({
  fromBlocks: measurements[index].blocks,
  toBlocks: measurement.blocks,
  ratio: Number((measurement.elapsedMs / measurements[index].elapsedMs).toFixed(3)),
}));
process.stdout.write(`${JSON.stringify({ measurements, ratios })}\n`);

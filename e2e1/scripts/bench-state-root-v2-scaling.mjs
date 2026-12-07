import { performance } from "node:perf_hooks";
import { hashStateV2 } from "../../packages/zsat-core/src/state/state-root-v2.mjs";
import { createStateRootV2FixtureState } from "../test/helpers/state-root-v2-state.mjs";
import { STATE_ROOT_V2_BENCHMARK_LENGTHS } from "./m3-strict-mini-test-parameters.mjs";
const state = createStateRootV2FixtureState();
const cache = {};
const measurements = [];
let nextHeight = 0;
for (const targetLength of STATE_ROOT_V2_BENCHMARK_LENGTHS) {
  const startedAt = performance.now();
  while (nextHeight < targetLength) {
    state.refundLedger.push({
      listingId: nextHeight.toString(16).padStart(64, "0"),
      lotIndex: 0,
      valueAtomic: "1",
    });
    hashStateV2(state, cache);
    nextHeight += 1;
  }
  measurements.push({
    blocks: targetLength,
    elapsedMs: Number((performance.now() - startedAt).toFixed(2)),
  });
}

const finalRoot = hashStateV2(state, cache);
if (finalRoot !== hashStateV2(state)) throw new Error("incremental v2 root differs from a fresh rebuild");
process.stdout.write(`${JSON.stringify({ measurements, finalRoot })}\n`);

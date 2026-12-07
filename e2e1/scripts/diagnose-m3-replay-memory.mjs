import { readFile, readdir } from "node:fs/promises";
import { setImmediate as yieldImmediate } from "node:timers/promises";
import { resolve } from "node:path";
import { createValidatedTestConfiguration } from "../../packages/zsat-core/src/testing/test-configuration.mjs";
import { stateRootV2CacheFor } from "../../packages/zsat-core/src/state/state-root-v2-cache.mjs";
import { fixtureDir, replay } from "./m3_strict_mini_claim_stake_support.mjs";

if (typeof global.gc !== "function") {
  throw new Error("run this diagnostic with node --expose-gc");
}

const config = JSON.parse(await readFile(resolve(fixtureDir, "config-mini.json"), "utf8"));
const files = (await readdir(fixtureDir))
  .filter((name) => /^chain-\d{6}\.bin$/.test(name))
  .sort()
  .map((name, height) => ({ height, path: resolve(fixtureDir, name) }));
const testConfiguration = createValidatedTestConfiguration(config);
const iterations = Number(process.env.M3_DIAG_ITERATIONS ?? 5);
const heapSamples = [];
const retainedResults = [];

for (let iteration = 1; iteration <= iterations; iteration += 1) {
  const result = await replay(files, config, testConfiguration);
  process.stdout.write(`replay ${iteration}: blocks=${files.length} events=${result.events.length}\n`);
  const projectedRootCount = result.stateRoots.filter((row) => Object.hasOwn(row, "state")).length;
  if (projectedRootCount !== 0)
    throw new Error(`expected compact per-block roots, found ${projectedRootCount} state projections`);
  if (result.stateRoot !== result.stateRoots.at(-1)?.stateRoot) {
    throw new Error("final state root differs from the last per-block root");
  }
  process.stdout.write(
    `replay ${iteration}: projectedStateRoots=${projectedRootCount} finalRootMatchesLastRoot=true\n`,
  );
  const jsonBytes = (value) =>
    Buffer.byteLength(JSON.stringify(value, (_, item) => (typeof item === "bigint" ? item.toString() : item)));
  process.stdout.write(
    `replay ${iteration}: serializedBytes=${JSON.stringify({
      ledger: jsonBytes(result.ledger),
      nodeLedger: jsonBytes(result.nodeLedger),
      state: jsonBytes(result.state),
      stateRoots: jsonBytes(result.stateRoots),
      statusView: jsonBytes(result.statusView),
      marketPriceView: jsonBytes(result.marketPriceView),
      events: jsonBytes(result.events),
    })}\n`,
  );
  const cache = stateRootV2CacheFor(result.ledger);
  const sparseCacheSizes = Object.fromEntries(
    Object.entries(cache.sparse ?? {}).map(([group, tree]) => [
      group,
      { entries: tree.entries.size, nodes: tree.nodes.size },
    ]),
  );
  const undoRecordCount = result.ledger.__marketUndoHistory?.length ?? 0;
  const diagnosticSizes = JSON.stringify(sparseCacheSizes);
  process.stdout.write(`replay ${iteration}: undoRecords=${undoRecordCount} sparseCache=${diagnosticSizes}\n`);
  if (process.env.M3_DIAG_RETAIN_RESULTS === "1") retainedResults.push(result);
  global.gc();
  await yieldImmediate();
  const heapUsedBytes = process.memoryUsage().heapUsed;
  heapSamples.push(heapUsedBytes);
  process.stdout.write(`replay ${iteration}: heapUsedAfterGcBytes=${heapUsedBytes}\n`);
}

process.stdout.write(`post-GC heap delta bytes: ${heapSamples.at(-1) - heapSamples[0]}\n`);
process.exit(0);

// The website's first page load is under a size limit. Its bundler puts a whole module into that first file as soon as
// the first page uses anything from it, so what only a node or a connected wallet needs stays in modules of its own.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// What the first page of the website uses, by module: parameters, the check of a node's status, prices, the market
// opening, the network. The website's build reads the real list from its bundle and fails on a module of the second.
const ENTRY_MODULES = [
  "../src/consensus-params.mjs",
  "../../packages/zsat-core/src/rules/protocol-destinations.mjs",
  "../../packages/zsat-core/src/rules/mint-pricing.mjs",
  "../../packages/zsat-core/src/rules/price-ticks.mjs",
  "../../packages/zsat-core/src/state/market-open-status.mjs",
  "../wallet-api/wallet-network.mjs",
];
const LATER_MODULES = [
  "../../packages/zsat-core/src/params/launch-phase.mjs",
  "../../packages/zsat-core/src/params/mainnet-launch-guard.mjs",
  "../../packages/zsat-core/src/params/rule-versions.mjs",
  "../../packages/zsat-core/src/params/upgrade-rule-hashes.mjs",
  "../../packages/zsat-core/src/params/verification-key-files.mjs",
  "../wallet-api/wallet-network-rules.mjs",
];

async function importGraph(entries) {
  const seen = new Set();
  const queue = entries.map((path) => new URL(path, import.meta.url).href);
  while (queue.length > 0) {
    const url = queue.pop();
    if (seen.has(url)) continue;
    seen.add(url);
    const source = await readFile(new URL(url), "utf8");
    for (const [, specifier] of source.matchAll(/(?:from|import)\s*\(?\s*"(\.[^"]+)"/g)) {
      queue.push(new URL(specifier, url).href);
    }
  }
  return seen;
}

test("the website's first page loads no launch check, rule version table or key file hash", async () => {
  const later = LATER_MODULES.map((path) => new URL(path, import.meta.url).href);
  const graph = await importGraph(ENTRY_MODULES);
  assert.deepEqual(
    later.filter((url) => graph.has(url)),
    [],
  );
  // The walk does find them where they are used.
  const walletGraph = await importGraph([
    "../wallet-api/index.mjs",
    "../../packages/zsat-core/src/params/market-config.mjs",
  ]);
  assert.deepEqual(
    later.filter((url) => !walletGraph.has(url)),
    [],
  );
});

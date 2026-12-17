// Records the /notes/scan pages a node serves for a window of the M4 v28 regtest chain (fixtures/m4-one-fifth-v28,
// real regtest blocks). The node's own chain follower and HTTP server follow the chain under its test configuration,
// so every block carries the stateRoot, stateRootGroupRoots, frontier and scanAcc a node really serves.
// The recorded file, fixtures/scan-pages/m4-v28-scan-pages.json, is for the web front end's unit tests (wallet scan
// with requireCommittedRoots): they read it instead of re-encoding state roots. test/scan-pages-fixture.test.mjs
// re-records it and fails when it no longer matches.
//
//   node test/helpers/scan-pages-fixture.mjs --write     rewrites the fixture file
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createValidatedTestConfiguration } from "../../../packages/zsat-core/src/testing/test-configuration.mjs";
import { createMarketChainStateForTesting } from "../../../packages/zsat-core/src/testing/market-chain-state.mjs";
import { createChainFollower } from "../../node-api/chain-follower.mjs";
import { createNodeApiServer } from "../../node-api/server.mjs";
import { loadFormalReplayProofKeySha256 } from "../../src/formal-replay-callbacks.mjs";
import { isMainModule } from "../../node-api/is-main-module.mjs";
import { m4ReplayCallbacks, readM4Fixture } from "./m4-note-scan-fixture.mjs";

export const SCAN_PAGES_FIXTURE_PATH = resolve(import.meta.dirname, "../../fixtures/scan-pages/m4-v28-scan-pages.json");
// Heights 418..457: MINTs, CLAIMs, new leaves, a block with nullifiers and blocks with nothing in them.
export const SCAN_PAGES_FROM_HEIGHT = 418;
export const SCAN_PAGES_TO_HEIGHT = 457;
export const SCAN_PAGES_LIMIT = 10;

function blockSourceFor(chain) {
  return {
    getTipHeight: async () => chain.length - 1,
    getBlockHash: async (height) => chain[height].hash,
    getMarketBlock: async (height) => chain[height],
  };
}

function kinds(blocks) {
  const count = (predicate) => blocks.filter(predicate).length;
  return {
    blocks: blocks.length,
    withNewLeaves: count((block) => block.leafCount > 0),
    withNullifiers: count((block) => block.nullifiers.length > 0),
    withMints: count((block) => block.mints.length > 0),
    withClaims: count((block) => block.claims.length > 0),
    empty: count(
      (block) =>
        block.leafCount === 0 &&
        block.nullifiers.length === 0 &&
        block.mints.length === 0 &&
        block.claims.length === 0 &&
        block.payloads.length === 0,
    ),
  };
}

/** Follows the M4 v28 chain up to SCAN_PAGES_TO_HEIGHT on a node and returns the fixture object. */
export async function recordScanPages() {
  const { config, blocks } = await readM4Fixture(resolve(import.meta.dirname, "../../fixtures/m4-one-fifth-v28"));
  const testConfiguration = createValidatedTestConfiguration(config);
  // The extractor names the hash block_hash; the node's block source (bitcoind) also gives it as hash.
  const chain = blocks.slice(0, SCAN_PAGES_TO_HEIGHT + 1).map((block) => ({ ...block, hash: block.block_hash }));
  const chainState = await createMarketChainStateForTesting(
    { config, ...m4ReplayCallbacks(config, testConfiguration) },
    testConfiguration,
  );
  const follower = createChainFollower({ chainState, blockSource: blockSourceFor(chain), network: "regtest" });
  await follower.sync();
  const internalErrors = [];
  const server = createNodeApiServer({
    follower,
    network: "regtest",
    relayTransaction: async () => {
      throw new Error("the scan-pages recorder relays nothing");
    },
    proofKeySha256: await loadFormalReplayProofKeySha256("regtest"),
    logInternalError: (message) => internalErrors.push(message),
    clientAddress: () => "127.0.0.1",
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (path) => {
    const response = await fetch(`${base}${path}`);
    const body = await response.json();
    if (response.status !== 200) throw new Error(`${path} answered ${response.status}: ${JSON.stringify(body)}`);
    return body;
  };
  try {
    // The block before the window gives the cursor a wallet continues from (scanNotesForViewKeys expectedStart).
    const before = (await get(`/notes/scan?fromHeight=${SCAN_PAGES_FROM_HEIGHT - 1}&limit=1`)).blocks[0];
    const pages = [];
    let fromHeight = SCAN_PAGES_FROM_HEIGHT;
    while (fromHeight !== null && fromHeight <= SCAN_PAGES_TO_HEIGHT) {
      const path = `/notes/scan?fromHeight=${fromHeight}&limit=${SCAN_PAGES_LIMIT}`;
      const body = await get(path);
      pages.push({ path, body });
      fromHeight = body.nextHeight;
    }
    const status = await get("/status");
    const scanCommitment = await get(`/notes/scan-commitment/${SCAN_PAGES_TO_HEIGHT}`);
    if (internalErrors.length) throw new Error(`node reported internal errors: ${internalErrors.join("; ")}`);
    const windowBlocks = pages.flatMap((page) => page.body.blocks);
    return {
      description:
        "GET /notes/scan pages a node served for heights " +
        `${SCAN_PAGES_FROM_HEIGHT}..${SCAN_PAGES_TO_HEIGHT} of the M4 v28 regtest chain ` +
        "(validator e2e1/fixtures/m4-one-fifth-v28, followed by the node's chain follower and HTTP server). " +
        "Regenerate with: node test/helpers/scan-pages-fixture.mjs --write (in e2e1).",
      network: "regtest",
      fromHeight: SCAN_PAGES_FROM_HEIGHT,
      toHeight: SCAN_PAGES_TO_HEIGHT,
      expectedStart: {
        height: before.height,
        leafCount: before.firstLeafIndex + before.leafCount,
        noteRoot: before.noteRoot,
      },
      scanAccBefore: before.scanAcc,
      kinds: kinds(windowBlocks),
      tip: { height: status.height, stateRoot: status.stateRoot },
      scanCommitment,
      pages,
    };
  } finally {
    await new Promise((resolveClose) => server.close(resolveClose));
  }
}

export async function readScanPagesFixture() {
  return JSON.parse(await readFile(SCAN_PAGES_FIXTURE_PATH, "utf8"));
}

if (isMainModule(import.meta.url) && process.argv.includes("--write")) {
  const fixture = await recordScanPages();
  await mkdir(dirname(SCAN_PAGES_FIXTURE_PATH), { recursive: true });
  await writeFile(SCAN_PAGES_FIXTURE_PATH, `${JSON.stringify(fixture, null, 2)}\n`);
  process.stdout.write(`wrote ${SCAN_PAGES_FIXTURE_PATH}: ${JSON.stringify(fixture.kinds)}\n`);
  process.exit(0);
}

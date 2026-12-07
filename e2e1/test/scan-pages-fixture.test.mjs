// fixtures/scan-pages/m4-v28-scan-pages.json is what the web front end's scan tests read (package export
// ./fixtures/scan-pages). It must stay exactly what a node serves for that chain window, and it must pass the
// wallet's own checks with requireCommittedRoots.
import test from "node:test";
import assert from "node:assert/strict";
import { recordScanPages, readScanPagesFixture } from "./helpers/scan-pages-fixture.mjs";
import { m4ReplayCallbacks, readM4Fixture } from "./helpers/m4-note-scan-fixture.mjs";
import { createValidatedTestConfiguration } from "../../packages/zsat-core/src/testing/test-configuration.mjs";
import { replayMarketBlocksWithTestConfiguration } from "../../packages/zsat-core/src/testing/market-replay.mjs";
import { scanNotesForViewKeys } from "../src/market-settlement-browser.mjs";
import { scanAccOverBlocks } from "../src/scan-digests-browser.mjs";
import { notesGroupRootV2, stateRootV2FromGroupRoots, verifyStateRootV2NoteRoot } from "../src/consensus.mjs";
import packageJson from "../package.json" with { type: "json" };

const fixture = await readScanPagesFixture();
const blocks = fixture.pages.flatMap((page) => page.body.blocks);

test("the scan-pages fixture is exactly what a node following the M4 v28 chain serves", async () => {
  assert.deepEqual(await recordScanPages(), fixture);
  assert.equal(packageJson.exports["./fixtures/scan-pages"].import, "./fixtures/scan-pages/index.mjs");
  const { m4V28ScanPages } = await import("../fixtures/scan-pages/index.mjs");
  assert.deepEqual(m4V28ScanPages, fixture);
});

test("the scan-pages fixture covers new leaves, nullifiers, empty blocks, MINT and CLAIM", () => {
  assert.equal(blocks.length, fixture.toHeight - fixture.fromHeight + 1);
  assert.deepEqual(
    blocks.map((block) => block.height),
    Array.from({ length: blocks.length }, (unused, index) => fixture.fromHeight + index),
  );
  for (const kind of ["withNewLeaves", "withNullifiers", "withMints", "withClaims", "empty"]) {
    assert.ok(fixture.kinds[kind] > 0, kind);
  }
});

test("the fixture's tip state root is the M4 v28 replay root at that height", async () => {
  const { config, blocks: chain } = await readM4Fixture();
  const testConfiguration = createValidatedTestConfiguration(config);
  const replay = await replayMarketBlocksWithTestConfiguration(
    { blocks: chain.slice(0, fixture.toHeight + 1), config, ...m4ReplayCallbacks(config, testConfiguration) },
    testConfiguration,
  );
  assert.equal(replay.stateRoot, fixture.tip.stateRoot);
  assert.equal(blocks.at(-1).stateRoot, fixture.tip.stateRoot);
});

test("every fixture stateRoot commits its noteRoot; the committed-roots wallet scan accepts it", async () => {
  for (const block of blocks) {
    assert.equal(verifyStateRootV2NoteRoot(block.stateRoot, block.noteRoot, block.stateRootGroupRoots), true);
    assert.equal(block.stateRootGroupRoots.notes, notesGroupRootV2(block.noteRoot));
    assert.equal(stateRootV2FromGroupRoots(block.stateRootGroupRoots), block.stateRoot);
  }
  const scan = await scanNotesForViewKeys({
    blocks,
    viewKeys: [],
    seedHex: "11".repeat(32),
    requireCommittedRoots: true,
    expectedStart: fixture.expectedStart,
  });
  const last = blocks.at(-1);
  assert.deepEqual(scan.scanEnd, {
    height: last.height,
    leafCount: last.firstLeafIndex + last.leafCount,
    noteRoot: last.noteRoot,
  });
  assert.equal(scanAccOverBlocks(fixture.scanAccBefore, blocks), last.scanAcc);
  assert.equal(fixture.scanCommitment.scanAcc, last.scanAcc);
  assert.equal(fixture.scanCommitment.stateRoot, last.stateRoot);
  // A page that drops the nullifiers no longer recomputes to the node's scanAcc.
  const withoutNullifier = blocks.map((block) => (block.nullifiers.length ? { ...block, nullifiers: [] } : block));
  assert.notEqual(scanAccOverBlocks(fixture.scanAccBefore, withoutNullifier), last.scanAcc);
});

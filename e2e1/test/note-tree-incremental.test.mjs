import test from "node:test";
import assert from "node:assert/strict";
import { buildPoseidon } from "circomlibjs";
import {
  appendNoteTreeLeaves,
  buildNoteTreeFrontier,
  computeNoteTreeRoot,
  noteTreeFrontierRoot,
} from "../../packages/zsat-core/src/rules/note-tree.mjs";
import { appendNoteCommitments, initializeNoteTreeCache } from "../../packages/zsat-core/src/state/note-tree-state.mjs";

test("incremental note tree roots match a full rebuild at the required leaf counts", async () => {
  const leaves = Array.from({ length: 1_000 }, (_, index) => String(index + 1));
  let frontier = await buildNoteTreeFrontier([]);
  const rootForCount = new Map([[0, await noteTreeFrontierRoot(frontier)]]);
  for (let offset = 0; offset < 3; offset++) {
    frontier = await appendNoteTreeLeaves(frontier, [leaves[offset]]);
    rootForCount.set(frontier.leafCount, await noteTreeFrontierRoot(frontier));
  }
  for (let offset = 3; offset < leaves.length; offset += 7) {
    frontier = await appendNoteTreeLeaves(frontier, leaves.slice(offset, offset + 7));
    if (frontier.leafCount === 1_000) rootForCount.set(frontier.leafCount, await noteTreeFrontierRoot(frontier));
  }

  for (const count of [0, 1, 2, 3, 1_000]) {
    assert.equal(rootForCount.get(count), await computeNoteTreeRoot(leaves.slice(0, count)), `${count} leaves`);
  }
});

test("reorg rollback restores the boundary frontier before appending the replacement branch", async () => {
  const commonLeaves = ["1", "2", "3"];
  const boundary = { noteCommitments: commonLeaves.slice() };
  await initializeNoteTreeCache(boundary);
  const boundarySnapshot = structuredClone(boundary);

  const abandonedBranch = structuredClone(boundary);
  await appendNoteCommitments(abandonedBranch, ["10", "11", "12"]);
  assert.notEqual(abandonedBranch.noteTreeRoot, boundary.noteTreeRoot);

  const rolledBack = structuredClone(boundarySnapshot);
  const replacementLeaves = ["20", "21"];
  await appendNoteCommitments(rolledBack, replacementLeaves);
  const finalLeaves = [...commonLeaves, ...replacementLeaves];
  const expectedRoot = "159752943263796126866096342138536210493846825343340269179386706158206242938";
  assert.equal(rolledBack.noteTreeRoot, expectedRoot);
  assert.equal(rolledBack.noteTreeRoot, await computeNoteTreeRoot(finalLeaves));
  assert.deepEqual(rolledBack.noteCommitments, finalLeaves);
});

test("empty and power-of-two note tree boundaries match full rebuilds", async () => {
  for (const count of [0, 2, 4, 8]) {
    const leaves = Array.from({ length: count }, (_, index) => String(index + 100));
    const frontier = await buildNoteTreeFrontier(leaves, 4);
    assert.equal(await noteTreeFrontierRoot(frontier, 4), await computeNoteTreeRoot(leaves, 4), `${count} leaves`);
  }
});

test("empty note root equals the hand-built depth-32 zero subtree", async () => {
  const hasher = await buildPoseidon();
  let expected = 0n;
  for (let level = 0; level < 32; level += 1) {
    expected = hasher.F.toObject(hasher([expected, expected]));
  }
  assert.equal(expected.toString(), "21443572485391568159800782191812935835534334817699172242223315142338162256601");
  assert.equal(
    await computeNoteTreeRoot([]),
    "21443572485391568159800782191812935835534334817699172242223315142338162256601",
  );
  assert.equal(
    await computeNoteTreeRoot([], 4),
    "3607627140608796879659380071776844901612302623152076817094415224584923813162",
  );
});

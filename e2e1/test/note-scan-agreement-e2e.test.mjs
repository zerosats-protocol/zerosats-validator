import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fetchAgreedNoteScans } from "../wallet-api/node-discovery.mjs";
import { normalizeNoteScanBlocks } from "../src/note-scan-agreement.mjs";
import { scanNotesForViewKeys } from "../src/market-settlement-browser.mjs";
import { getStateRootV2GroupNames } from "../../packages/zsat-core/src/state/state-root-v2.mjs";
import { NOTE_TREE_DEPTH } from "../../packages/zsat-core/src/params/consensus.mjs";
import {
  deriveOperationalViewSecretFromSeed,
  deriveWalletIdentitySpendSecret,
} from "../src/market-key-derivation-primitives-browser.mjs";
import { poseidonHash } from "../../packages/zsat-core/src/rules/note-primitives.mjs";

const fixture = JSON.parse(
  await readFile(new URL("./fixtures/stake-change-owner-history.json", import.meta.url), "utf8"),
);

function cryptoSequence() {
  return { getRandomValues: (target) => ((target[0] = 0), target) };
}

function addScanEnvelope(block) {
  return {
    ...block,
    previousNoteRoot: "0",
    frontier: Array(NOTE_TREE_DEPTH).fill(null),
    stateRootGroupRoots: Object.fromEntries(getStateRootV2GroupNames().map((name) => [name, "00".repeat(32)])),
  };
}

function recognizedNotes(result) {
  return result.notes
    .map(({ value, commitment, change, spent }) => ({ value, commitment, change, spent }))
    .sort((left, right) => left.commitment.localeCompare(right.commitment));
}

function scanLegacyFixtureBlocks(scanBlocks) {
  return scanBlocks.map(({ hash, stateRoot, noteRoot, ...block }) => block);
}

test("fixture notes scan keeps the agreed API field whitelist behavior", async () => {
  const { seedHex, blocks } = fixture;
  const identitySpendSecret = await deriveWalletIdentitySpendSecret({ seedHex });
  const ownerPk = String(await poseidonHash([identitySpendSecret.spendSecret]));
  const viewKeys = Array.from({ length: 22 }, (_, offset) => ({
    index: offset + 1,
    secretHex: deriveOperationalViewSecretFromSeed({ seedHex, keyIndex: offset + 1, purpose: "note scan" }),
  }));
  let responseIndex = 0;
  const agreed = [];
  for (const block of blocks) {
    const result = await fetchAgreedNoteScans({
      endpoints: [{ apiUrl: "https://fixture-node.example" }],
      fromHeight: block.height,
      limit: 1,
      cryptoApi: cryptoSequence(),
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({ height: block.height, blocks: [addScanEnvelope(block)] }),
      }),
    });
    assert.equal(result.agreedNodes, 1);
    agreed.push(...result.blocks);
    responseIndex += 1;
  }
  assert.equal(responseIndex, blocks.length);

  // A node field needed by recognition must be in normalizeNoteScanBlocks' allowlist or this equality fails.
  const normalized = scanLegacyFixtureBlocks(normalizeNoteScanBlocks(agreed));
  const scanOptions = {
    viewKeys,
    ownerPk,
    seedHex,
    changeOwnerPk: ownerPk,
    changeViewKeyIndexes: [1, 2],
    spendKeys: [],
    nextMintKeyIndex: 0,
    requireCommittedRoots: false,
  };
  const fromApi = await scanNotesForViewKeys({ ...scanOptions, blocks: normalized });
  const direct = await scanNotesForViewKeys({ ...scanOptions, blocks: scanLegacyFixtureBlocks(blocks) });

  assert.deepEqual(recognizedNotes(fromApi), recognizedNotes(direct));
  assert.equal(fromApi.unrecognizedCommitmentCount, direct.unrecognizedCommitmentCount);
});

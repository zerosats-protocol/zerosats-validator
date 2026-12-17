import { readFile, readdir } from "node:fs/promises";
import assert from "node:assert/strict";
import { resolve, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { extractMarketBlocks } from "../src/market-chain-replay.mjs";
import { verifyMintTransactionForTesting } from "./helpers/mint-verifier-testing.mjs";
import { replayMarketBlocksWithTestConfiguration } from "../../packages/zsat-core/src/testing/market-replay.mjs";
import { createMarketChainStateForTesting } from "../../packages/zsat-core/src/testing/market-chain-state.mjs";
import { rollbackMarketBlocksForTesting } from "../../packages/zsat-core/src/testing/market-blocks.mjs";
import { MARKET_UNDO_WINDOW_BLOCKS } from "../../packages/zsat-core/src/params/consensus.mjs";
import { VERIFICATION_KEY_SHA256 } from "../../packages/zsat-core/src/params/verification-key-files.mjs";
import { M3_V14_STATE_ROOTS, M3_V21_STATE_ROOTS } from "./replay-root-vectors.mjs";
import { createValidatedTestConfiguration } from "../../packages/zsat-core/src/testing/test-configuration.mjs";
import { validateListingTerms, validateMultiListingBuyPayment } from "../src/market-listing-verifier.mjs";
import { countReplayEvents, FORMAL_TRANSACTION_TYPES } from "../src/replay-summary.mjs";
import { claimOwnerProofVerifierFor } from "../src/claim-owner-proof.mjs";
import { hashState } from "../../packages/zsat-core/src/state/state-root.mjs";
import { hashStateV2 } from "../../packages/zsat-core/src/state/state-root-v2.mjs";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { summarizeLegacyStateRoots } from "./state-root-cross-check.mjs";
import {
  verifyFixtureListingProof,
  verifyFixtureStakeProof,
  verifyFixtureTransferProof,
} from "./helpers/fixture-proof-verifiers.mjs";
import {
  createChatSnapshotIndex,
  recordChatSnapshotBlock,
  rollbackChatSnapshotIndex,
} from "../../packages/zsat-core/src/state/chat-snapshot-index.mjs";
import { summarizeChatSnapshots } from "./chat-snapshot-summary.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
function consensusLedgerWithoutUndo(source) {
  const restored = structuredClone(source);
  delete restored.__marketUndoHistory;
  delete restored.__marketCurrentUndo;
  delete restored.__marketUndoBase;
  return restored;
}

const fixtureDir = resolve(process.argv[2] ?? "fixtures/fresh-chain-mini/full-run");
const configArgument = process.argv.find((argument) => argument.startsWith("--config="));
const configPath = configArgument
  ? resolve(configArgument.slice("--config=".length))
  : resolve(fixtureDir, "config-mini.json");
const config = JSON.parse(await readFile(configPath, "utf8"));
let fixtureProofKeys = null;
try {
  fixtureProofKeys = JSON.parse(await readFile(resolve(fixtureDir, "proof-keys.json"), "utf8"));
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
if (fixtureProofKeys && fixtureProofKeys.transfer !== VERIFICATION_KEY_SHA256.transfer2x2Referral) {
  throw new Error("fixture transfer verification key hash does not match the current pinned key");
}
const proofVerifiers = {
  stake: verifyFixtureStakeProof,
  transfer: verifyFixtureTransferProof,
  listing: verifyFixtureListingProof,
};
const expectedM3StateRoots =
  basename(fixtureDir) === "m3-strict-mini-final-v21" ? M3_V21_STATE_ROOTS : M3_V14_STATE_ROOTS;
const testConfiguration = createValidatedTestConfiguration(config);
const allFiles = (await readdir(fixtureDir))
  .filter((name) => /^chain-\d{6}\.bin$/.test(name))
  .sort()
  .map((name) => ({
    height: Number(name.match(/\d+/)[0]),
    path: resolve(fixtureDir, name),
  }));
const blockLimitArgument = process.argv.find((argument) => argument.startsWith("--block-count="));
const applyRangeStartArgument = process.argv.find((argument) => argument.startsWith("--apply-range-start="));
const applyRangeCountArgument = process.argv.find((argument) => argument.startsWith("--apply-range-count="));
const applyRangeStart = applyRangeStartArgument
  ? Number(applyRangeStartArgument.slice("--apply-range-start=".length))
  : null;
const applyRangeCount = applyRangeCountArgument
  ? Number(applyRangeCountArgument.slice("--apply-range-count=".length))
  : null;
const ownedApplyRangeStartArgument = process.argv.find((argument) => argument.startsWith("--owned-apply-range-start="));
const ownedApplyRangeCountArgument = process.argv.find((argument) => argument.startsWith("--owned-apply-range-count="));
const ownedApplyRangeRunsArgument = process.argv.find((argument) => argument.startsWith("--owned-apply-range-runs="));
const ownedApplyRangeStart = ownedApplyRangeStartArgument
  ? Number(ownedApplyRangeStartArgument.slice("--owned-apply-range-start=".length))
  : null;
const ownedApplyRangeCount = ownedApplyRangeCountArgument
  ? Number(ownedApplyRangeCountArgument.slice("--owned-apply-range-count=".length))
  : null;
const ownedApplyRangeRuns = ownedApplyRangeRunsArgument
  ? Number(ownedApplyRangeRunsArgument.slice("--owned-apply-range-runs=".length))
  : 1;
if ((ownedApplyRangeStart === null) !== (ownedApplyRangeCount === null)) {
  throw new TypeError("owned apply range requires both start and count");
}
if (
  ownedApplyRangeStart !== null &&
  (!Number.isSafeInteger(ownedApplyRangeStart) ||
    !Number.isSafeInteger(ownedApplyRangeCount) ||
    ownedApplyRangeStart < 1 ||
    ownedApplyRangeCount < 1)
) {
  throw new RangeError("owned apply range start and count must be positive safe integers");
}
if (!Number.isSafeInteger(ownedApplyRangeRuns) || ownedApplyRangeRuns < 1) {
  throw new RangeError("owned apply range run count must be a positive safe integer");
}
if ((applyRangeStart === null) !== (applyRangeCount === null)) {
  throw new TypeError("apply range requires both --apply-range-start and --apply-range-count");
}
if (
  applyRangeStart !== null &&
  (!Number.isSafeInteger(applyRangeStart) ||
    !Number.isSafeInteger(applyRangeCount) ||
    applyRangeStart < 1 ||
    applyRangeCount < 1)
) {
  throw new RangeError("apply range start and count must be positive safe integers");
}
const blockLimit =
  applyRangeStart !== null && applyRangeCount !== null
    ? applyRangeStart + applyRangeCount
    : ownedApplyRangeStart !== null
      ? ownedApplyRangeStart + ownedApplyRangeCount
      : blockLimitArgument
        ? Number(blockLimitArgument.slice("--block-count=".length))
        : allFiles.length;
if (!Number.isSafeInteger(blockLimit) || blockLimit < 1 || blockLimit > allFiles.length) {
  throw new RangeError(`block count must be in the range 1..${allFiles.length}`);
}
const files = allFiles.slice(0, blockLimit);
const chunkSizeArgument = process.argv.find((argument) => argument.startsWith("--chunk-size="));
const chunkSize = chunkSizeArgument ? Number(chunkSizeArgument.slice("--chunk-size=".length)) : 200;
if (!Number.isSafeInteger(chunkSize) || chunkSize < 1 || chunkSize > blockLimit) {
  throw new RangeError(`chunk size must be in the range 1..${blockLimit}`);
}
if (!files.length || files[0].height !== 0 || files.at(-1).height !== files.length - 1) {
  throw new Error(`raw chain fixture is not contiguous from genesis: ${files.length} files`);
}
const blocks = extractMarketBlocks(files, config.protocol.bitcoin_regtest_genesis_hash);
const replayStartedAt = performance.now();
let peakMemoryBytes = { rss: 0, heapUsed: 0 };
const memorySampler =
  process.env.REPLAY_MEMORY_SAMPLING === "1"
    ? setInterval(() => {
        const memory = process.memoryUsage();
        peakMemoryBytes.rss = Math.max(peakMemoryBytes.rss, memory.rss);
        peakMemoryBytes.heapUsed = Math.max(peakMemoryBytes.heapUsed, memory.heapUsed);
      }, 10)
    : null;
let result;
let ledger;
let nodeLedger;
let lastReplayOptions;
const replayEvents = [];
const stateRoots = [];
const singleBlockApplyElapsedMs = [];
let ownedChainState = null;
let ownedInitialLedger = null;
let ownedInitialNodeLedger = null;
let ownedReplayOptions = null;
const crossCheckLegacyRoot = process.argv.includes("--cross-roots");
const v1OnlyBenchmark = process.argv.includes("--v1-only-benchmark");
const v2OnlyBenchmark = process.argv.includes("--v2-only-benchmark");
if (v1OnlyBenchmark && v2OnlyBenchmark) throw new TypeError("select only one benchmark root mode");
const verifySampledRoots = process.argv.includes("--verify-sampled-roots");
const verifyIncrementalRoots = process.argv.includes("--verify-incremental-roots");
const verificationCache = {};
// Heights whose incremental root was rebuilt and compared; a set, so a re-applied block is not counted twice.
const incrementalRootHeights = new Set();
const chatSnapshotIndex = createChatSnapshotIndex();
const recordChatSnapshot = (event) => {
  if (event.phase === "end") recordChatSnapshotBlock(chatSnapshotIndex, event);
};
const sampledRoots = [];
const undoDepthArgument = process.argv.find((argument) => argument.startsWith("--verify-undo-depth="));
const undoDepth = undoDepthArgument ? Number(undoDepthArgument.slice("--verify-undo-depth=".length)) : null;
const undoWindowArgument = process.argv.find((argument) => argument.startsWith("--undo-window="));
const undoWindow = undoWindowArgument
  ? Number(undoWindowArgument.slice("--undo-window=".length))
  : MARKET_UNDO_WINDOW_BLOCKS;
if (undoDepth !== null && (!Number.isSafeInteger(undoDepth) || undoDepth < 1 || undoDepth >= blocks.length)) {
  throw new RangeError("undo depth must be in the range 1..blockCount-1");
}
for (let offset = 0; offset < blocks.length; ) {
  const measurementStart = applyRangeStart ?? ownedApplyRangeStart;
  const remainingToMeasure = measurementStart === null ? chunkSize : measurementStart - offset;
  const currentChunkSize =
    measurementStart !== null && offset >= measurementStart
      ? 1
      : Math.min(chunkSize, remainingToMeasure > 0 ? remainingToMeasure : chunkSize);
  const replayOptions = {
    blocks: blocks.slice(offset, offset + currentChunkSize),
    config,
    claimAware: true,
    verifyClaimOwnerProof: claimOwnerProofVerifierFor(config.protocol.network),
    verifyMint: async (context) =>
      verifyMintTransactionForTesting(
        {
          payload: Buffer.from(context.tx.zsat_payload_hex ?? context.tx.marketPayloadHex, "hex"),
          decodedPayload: context.payload,
          outputs: context.tx.outputs,
          config,
          mintedShares: context.mintedShares,
          mintSoldAtomic: context.mintSoldAtomic,
          txid: context.tx.txid,
          referralRewardOwnerPk: context.referralRewardOwnerPk,
          mintReferral: context.mintReferral,
        },
        testConfiguration,
      ),
    verifyStake: async (context) => proofVerifiers.stake({ payload: context.payload }),
    verifyTransfer: async (context) => proofVerifiers.transfer({ payload: context.payload }),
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
      return terms.valid ? proofVerifiers.listing({ payload: context.payload, config }) : terms;
    },
    verifyMultiBuy: async (context) =>
      validateMultiListingBuyPayment({
        payload: context.payload,
        tx: context.tx,
        listings: context.listings,
        config,
        referralContext: context.referralContext,
        grossSats: context.grossSats,
      }),
    initialLedger: ledger,
    initialNodeLedger: nodeLedger,
    onBlockBoundary: recordChatSnapshot,
    includeStateProjection: verifySampledRoots || verifyIncrementalRoots,
    onStateRoot:
      verifySampledRoots || verifyIncrementalRoots
        ? (row) => {
            if (verifyIncrementalRoots) {
              const rebuiltRoot = hashStateV2(row.state, verificationCache);
              if (rebuiltRoot !== row.stateRoot) {
                throw new Error(`incremental v2 root mismatch at height ${row.height}: ${rebuiltRoot}`);
              }
              incrementalRootHeights.add(row.height);
              if (row.height % 97 === 0 || row.height === files.at(-1).height) {
                const freshRoot = hashStateV2(structuredClone(row.state));
                if (freshRoot !== row.stateRoot) {
                  throw new Error(`fresh v2 root mismatch at height ${row.height}: ${freshRoot}`);
                }
              }
            }
            if (verifySampledRoots && (row.height % 97 === 0 || row.height === files.at(-1).height)) {
              sampledRoots.push({
                height: row.height,
                state: structuredClone(row.state),
                stateRoot: row.stateRoot,
              });
            }
          }
        : null,
  };
  // Undo checks below reuse these options; only the main pass and the reapplied suffix feed the chat index.
  lastReplayOptions = { ...replayOptions, onBlockBoundary: null };
  if (ownedApplyRangeStart !== null && offset === ownedApplyRangeStart) {
    ownedInitialLedger = ledger;
    ownedInitialNodeLedger = nodeLedger;
    ownedReplayOptions = replayOptions;
    const measuredRuns = [];
    for (let runIndex = 0; runIndex < ownedApplyRangeRuns; runIndex += 1) {
      ownedChainState = await createMarketChainStateForTesting(
        {
          ...replayOptions,
          blocks: [],
          initialLedger: ledger,
          initialNodeLedger: nodeLedger,
          includeStateProjection: false,
          onStateRoot: null,
          onBlockBoundary: null,
        },
        testConfiguration,
      );
      const runBlockTimes = [];
      for (const block of blocks.slice(ownedApplyRangeStart, ownedApplyRangeStart + ownedApplyRangeCount)) {
        const applyStartedAt = performance.now();
        await ownedChainState.apply(block);
        runBlockTimes.push(Number((performance.now() - applyStartedAt).toFixed(4)));
      }
      if (runIndex > 0) measuredRuns.push(runBlockTimes);
    }
    const replayReference = await replayMarketBlocksWithTestConfiguration(
      {
        ...ownedReplayOptions,
        blocks: blocks.slice(ownedApplyRangeStart, ownedApplyRangeStart + ownedApplyRangeCount),
        initialLedger: ownedInitialLedger,
        initialNodeLedger: ownedInitialNodeLedger,
        includeStateProjection: false,
        onStateRoot: null,
      },
      testConfiguration,
      false,
      "v2",
    );
    if (replayReference.stateRoot !== ownedChainState.stateRoot) {
      throw new Error("owned per-block roots differ from replayMarketBlocks");
    }
    console.log(
      JSON.stringify({
        height: ownedChainState.height,
        stateRoot: ownedChainState.stateRoot,
        rootMatchesReplay: true,
        singleBlockApplyElapsedMs: measuredRuns,
      }),
    );
    process.exit(0);
  }
  const applyStartedAt = performance.now();
  result = await replayMarketBlocksWithTestConfiguration(
    replayOptions,
    testConfiguration,
    crossCheckLegacyRoot,
    v1OnlyBenchmark ? "v1-benchmark" : "v2",
  );
  if (applyRangeStart !== null && offset >= applyRangeStart) {
    singleBlockApplyElapsedMs.push(Number((performance.now() - applyStartedAt).toFixed(4)));
  }
  ledger = result.ledger;
  nodeLedger = result.nodeLedger;
  replayEvents.push(...result.events);
  stateRoots.push(...result.stateRoots);
  offset += currentChunkSize;
}
result = { ...result, events: replayEvents, stateRoots };
const chatSnapshots = await summarizeChatSnapshots(chatSnapshotIndex, result.ledger.noteCommitments);
// The chat spend log must hold exactly the ledger's spent nullifiers, each once.
const chatSpendLog = chatSnapshotIndex.spends.map(({ nullifier }) => nullifier);
if (
  chatSpendLog.length !== result.ledger.spentNullifiers.size ||
  chatSpendLog.some((nullifier) => !result.ledger.spentNullifiers.has(nullifier))
) {
  throw new Error("chat spend log differs from the ledger spent nullifiers");
}
let undoVerification = null;
if (undoDepth !== null) {
  const rollbackToHeight = files.at(-1).height - undoDepth;
  const selfTestHeight = files.at(-1).height - 3;
  const selfTestBase = await rollbackMarketBlocksForTesting(
    {
      ...lastReplayOptions,
      blocks,
      rollbackToHeight: selfTestHeight,
      initialLedger: result.ledger,
      initialNodeLedger: result.nodeLedger,
      onStateRoot: null,
    },
    testConfiguration,
    undoWindow,
  );
  const ledgerBeforeUndo = consensusLedgerWithoutUndo(selfTestBase.ledger);
  const nodeLedgerBeforeUndo = structuredClone(selfTestBase.nodeLedger);
  let selfTestLedger = selfTestBase.ledger;
  let selfTestNodeLedger = selfTestBase.nodeLedger;
  const selfTestBlocks = blocks.slice(selfTestHeight + 1);
  const selfTestReplay = await replayMarketBlocksWithTestConfiguration(
    {
      ...lastReplayOptions,
      blocks: selfTestBlocks,
      initialLedger: selfTestLedger,
      initialNodeLedger: selfTestNodeLedger,
      onStateRoot: null,
    },
    testConfiguration,
    false,
    "v2",
    undoWindow,
  );
  selfTestLedger = selfTestReplay.ledger;
  selfTestNodeLedger = selfTestReplay.nodeLedger;
  const selfTestRestored = await rollbackMarketBlocksForTesting(
    {
      ...lastReplayOptions,
      blocks,
      rollbackToHeight: selfTestHeight,
      initialLedger: selfTestLedger,
      initialNodeLedger: selfTestNodeLedger,
      onStateRoot: null,
    },
    testConfiguration,
    undoWindow,
  );
  assert.deepEqual(consensusLedgerWithoutUndo(selfTestRestored.ledger), consensusLedgerWithoutUndo(ledgerBeforeUndo));
  assert.deepEqual(selfTestRestored.nodeLedger, nodeLedgerBeforeUndo);
  const expectedSelfTestRoot = stateRoots.find((row) => row.height === selfTestHeight)?.stateRoot;
  if (selfTestRestored.stateRoot !== expectedSelfTestRoot) {
    throw new Error(`structured-clone undo self-test root mismatch at height ${selfTestHeight}`);
  }
  const rollback = await rollbackMarketBlocksForTesting(
    {
      ...lastReplayOptions,
      blocks,
      rollbackToHeight,
      initialLedger: result.ledger,
      initialNodeLedger: result.nodeLedger,
      onStateRoot: null,
    },
    testConfiguration,
    undoWindow,
  );
  const freshRetained = await replayMarketBlocksWithTestConfiguration(
    {
      ...lastReplayOptions,
      blocks: blocks.slice(0, rollbackToHeight + 1),
      initialLedger: undefined,
      initialNodeLedger: undefined,
      onStateRoot: null,
    },
    testConfiguration,
    false,
    "v2",
    undoWindow,
  );
  assert.deepEqual(consensusLedgerWithoutUndo(rollback.ledger), consensusLedgerWithoutUndo(freshRetained.ledger));
  assert.deepEqual(rollback.nodeLedger, freshRetained.nodeLedger);
  const expectedRollbackRoot = stateRoots.find((row) => row.height === rollbackToHeight)?.stateRoot;
  if (rollback.stateRoot !== expectedRollbackRoot) {
    throw new Error(`undo rollback root mismatch at height ${rollbackToHeight}: ${rollback.stateRoot}`);
  }
  // The rollback reorgs the chat index too; when it crosses an epoch boundary the snapshot is rebuilt on reapply.
  rollbackChatSnapshotIndex(chatSnapshotIndex, rollbackToHeight);
  const chatEpochsAfterRollback = chatSnapshotIndex.epochs.size;
  const reappliedRoots = [];
  let reappliedLedger = rollback.ledger;
  let reappliedNodeLedger = rollback.nodeLedger;
  for (let offset = rollbackToHeight + 1; offset < blocks.length; offset += chunkSize) {
    const replayed = await replayMarketBlocksWithTestConfiguration(
      {
        ...lastReplayOptions,
        blocks: blocks.slice(offset, offset + chunkSize),
        initialLedger: reappliedLedger,
        initialNodeLedger: reappliedNodeLedger,
        onStateRoot: null,
        onBlockBoundary: recordChatSnapshot,
      },
      testConfiguration,
      false,
      "v2",
      undoWindow,
    );
    reappliedLedger = replayed.ledger;
    reappliedNodeLedger = replayed.nodeLedger;
    reappliedRoots.push(...replayed.stateRoots.map(({ height, stateRoot }) => [height, stateRoot]));
  }
  const expectedSuffixRoots = stateRoots
    .filter((row) => row.height > rollbackToHeight)
    .map(({ height, stateRoot }) => [height, stateRoot]);
  if (JSON.stringify(reappliedRoots) !== JSON.stringify(expectedSuffixRoots)) {
    throw new Error("reapplied per-block roots differ from the one-pass replay");
  }
  if (files.length === allFiles.length && result.stateRoot !== expectedM3StateRoots.v2) {
    throw new Error(`M3 final root changed during undo validation: ${result.stateRoot}`);
  }
  const rootHash = createHash("sha256").update(JSON.stringify(reappliedRoots)).digest("hex");
  const expectedRootHash = createHash("sha256").update(JSON.stringify(expectedSuffixRoots)).digest("hex");
  if (rootHash !== expectedRootHash) throw new Error("reapplied per-block root hash mismatch");
  const reappliedChatSnapshots = await summarizeChatSnapshots(chatSnapshotIndex, reappliedLedger.noteCommitments);
  if (JSON.stringify(reappliedChatSnapshots.rows) !== JSON.stringify(chatSnapshots.rows)) {
    throw new Error("chat snapshots differ after rollback and reapply");
  }
  const chatEpochsRecomputed = chatSnapshots.rows.length - chatEpochsAfterRollback;
  undoVerification = { rollbackToHeight, undoDepth, undoWindow, rootHash, chatEpochsRecomputed };
}
// --verify-owned-chain-state: apply every block through the owned chain state (no ledger copies) and require the
// one-pass per-block roots; then roll back 1 and 50 blocks, reapply, and require the same roots and ledger.
let ownedChainVerification = null;
if (process.argv.includes("--verify-owned-chain-state")) {
  const {
    blocks: _blocks,
    initialLedger: _initialLedger,
    initialNodeLedger: _initialNodeLedger,
    onStateRoot: _onStateRoot,
    includeStateProjection: _includeStateProjection,
    ...ownedOptions
  } = lastReplayOptions;
  const owned = await createMarketChainStateForTesting(
    { ...ownedOptions, startHeight: blocks[0].height },
    testConfiguration,
  );
  const expectedRootAt = new Map(stateRoots.map(({ height, stateRoot }) => [height, stateRoot]));
  for (const block of blocks) {
    const row = await owned.apply(block);
    if (row.stateRoot !== expectedRootAt.get(block.height)) {
      throw new Error(`owned chain state root differs from the one-pass replay at height ${block.height}`);
    }
  }
  const tipHeight = blocks.at(-1).height;
  for (const depth of [1, 50]) {
    await owned.rollbackTo(tipHeight - depth);
    if (owned.stateRoot !== expectedRootAt.get(tipHeight - depth)) {
      throw new Error(`owned chain state root after rolling back ${depth} blocks differs from the replay`);
    }
    for (const block of blocks.filter((candidate) => candidate.height > tipHeight - depth)) {
      const row = await owned.apply(block);
      if (row.stateRoot !== expectedRootAt.get(block.height)) {
        throw new Error(`owned chain state reapplied root differs at height ${block.height}`);
      }
    }
  }
  assert.deepEqual(consensusLedgerWithoutUndo(owned.ledger), consensusLedgerWithoutUndo(result.ledger));
  ownedChainVerification = { blocksApplied: blocks.length, rollbackDepths: [1, 50], tipHeight };
}
for (const sample of sampledRoots) {
  const rebuiltRoot = hashStateV2(sample.state);
  if (rebuiltRoot !== sample.stateRoot) {
    throw new Error(`fresh sampled root mismatch at height ${sample.height}: ${rebuiltRoot}`);
  }
}
let v1StateRoot = null;
let v1PerHeightRootsHash = null;
if (crossCheckLegacyRoot) {
  const legacyRootSummary = summarizeLegacyStateRoots(result.stateRoots, "M3");
  v1StateRoot = legacyRootSummary.finalRoot;
  v1PerHeightRootsHash = legacyRootSummary.perHeightRootsHash;
} else {
  v1StateRoot = hashState(result.state);
}
const stateRootAtHeight = new Map(result.stateRoots.map((row) => [row.height, row.stateRoot]));
const acceptedTxidsByType = Object.fromEntries(
  FORMAL_TRANSACTION_TYPES.map((type) => [
    type,
    result.events.filter((row) => row.type === type && row.accepted).map((row) => row.txid),
  ]).filter(([, txids]) => txids.length > 0),
);
const rejectedTransactions = result.events
  .filter((row) => !row.accepted)
  .map((row) => ({
    txid: row.txid,
    type: row.type,
    height: row.height,
    reason: row.reason ?? null,
    stateRootBefore: stateRootAtHeight.get(row.height - 1) ?? null,
    stateRootAfter: stateRootAtHeight.get(row.height) ?? null,
  }));
console.log(
  JSON.stringify({
    stateRoot: result.stateRoot,
    replayElapsedMs: Number((performance.now() - replayStartedAt).toFixed(2)),
    ...(applyRangeStart !== null ? { singleBlockApplyElapsedMs } : {}),
    peakMemoryBytes,
    v1StateRoot,
    v1PerHeightRootsHash,
    perHeightV2RootsHash: createHash("sha256")
      .update(JSON.stringify(result.stateRoots.map(({ height, stateRoot }) => [height, stateRoot])))
      .digest("hex"),
    firstDigestDivergence: result.nodeLedger.firstDigestDivergence,
    deviantStakeTxids: result.nodeLedger.deviantStakeTxids ?? [],
    marketOpenState: {
      mintCloseHeight: result.nodeLedger.mintCloseHeight,
      marketCandidateSinceHeight: result.nodeLedger.marketCandidateSinceHeight,
      marketOpenedAtHeight: result.nodeLedger.marketOpenedAtHeight,
      parameters: {
        minimumNodes: result.nodeLedger.params.minimumNodes,
        marketWarmupBlocks: result.nodeLedger.params.marketWarmupBlocks,
        openFallbackDelayBlocks: result.nodeLedger.params.openFallbackDelayBlocks,
        fallbackMinimumNodes: result.nodeLedger.params.fallbackMinimumNodes,
        digestIntervalBlocks: result.nodeLedger.params.digestIntervalBlocks,
      },
    },
    sampledStateRootsHash:
      sampledRoots.length === 0
        ? null
        : createHash("sha256")
            .update(JSON.stringify(sampledRoots.map(({ height, stateRoot }) => [height, stateRoot])))
            .digest("hex"),
    sampledStateRootCount: sampledRoots.length,
    undoVerification,
    ownedChainVerification,
    chatSnapshots: chatSnapshots.rows,
    chatSnapshotBuildMs: chatSnapshots.buildMs,
    height: files.at(-1).height,
    blockCount: files.length,
    ...(verifyIncrementalRoots ? { incrementalRootsChecked: incrementalRootHeights.size } : {}),
    eventCount: result.events.length,
    acceptedTxidsByType,
    acceptedClaims: result.events
      .filter((event) => event.type === "CLAIM" && event.accepted)
      .map((event) => ({
        txid: event.txid,
        height: event.height,
        totalValueAtomic: event.totalValueAtomic,
        recordCount: event.records.length,
      })),
    rejectedTransactions,
    ...countReplayEvents(result.events),
  }),
);
if (memorySampler) clearInterval(memorySampler);
process.exit(0);

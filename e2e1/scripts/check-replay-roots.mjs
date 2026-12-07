import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { assertReplayCounts, FORMAL_TRANSACTION_TYPES } from "../src/replay-summary.mjs";
import {
  M3_V21_STATE_ROOTS,
  M4_V28_STATE_ROOTS,
  M3_V21_CHAT_SNAPSHOTS,
  M4_V28_CHAT_SNAPSHOTS,
} from "./replay-root-vectors.mjs";

const e2eRoot = resolve(import.meta.dirname, "..");
// M3 v21 accepts UNSTAKE but has no VOUCHER_BUY; M4 v28 covers every formal type.
const REGENERATED_CHAIN_TYPES = Object.freeze(FORMAL_TRANSACTION_TYPES.filter((type) => type !== "VOUCHER_BUY"));
// Every chain sets requireFullCoverage. M4 v28 requires every formal type; M3 v21 requires REGENERATED_CHAIN_TYPES and
// prints what it lacks (coverageIncomplete; docs/REGEN-CHAINS.md).
const replays = [
  {
    label: "M3 v21 regenerated chain full replay",
    coverageIncomplete: true,
    requireFullCoverage: REGENERATED_CHAIN_TYPES,
    evidenceReport: "fixtures/m3-strict-mini-final-v21/step-3-report.json",
    script: "scripts/replay_mini_market.mjs",
    args: ["fixtures/m3-strict-mini-final-v21", "--cross-roots", "--verify-sampled-roots"],
    expectedRoot: M3_V21_STATE_ROOTS.v2,
    expectedV1Root: M3_V21_STATE_ROOTS.v1OnV2Chain,
    expectedV1PerHeightRootsHash: M3_V21_STATE_ROOTS.v1PerHeightHash,
    expectedPerHeightV2RootsHash: M3_V21_STATE_ROOTS.perHeightV2RootsHash,
    expectedSampledStateRootCount: 65,
    oneShotChunkSize: 6_141,
    expectedSampledStateRootsHash: M3_V21_STATE_ROOTS.sampledRootsHash,
    comparePerHeightRoots: true,
    expectedFirstDigestDivergence: M3_V21_STATE_ROOTS.firstDigestDivergence,
    expectedDeviantStakeTxids: M3_V21_STATE_ROOTS.deviantStakeTxids,
    expectedChatSnapshots: M3_V21_CHAT_SNAPSHOTS,
    expectedCounts: {
      acceptedByType: {
        BUY: 32,
        CANCEL: 5,
        CLAIM: 15,
        DIGEST: 15,
        LIST: 12,
        MINT: 101,
        STAKE: 3,
        TRANSFER: 13,
        UNSTAKE: 1,
      },
      rejectedByReason: {
        "TRANSFER reuses a spent note nullifier": 1,
        "lot 0 is below the minimum lot price": 1,
        "no valid BUY envelope on anchor spend": 2,
      },
    },
  },
  {
    label: "M4 v28 regenerated chain full replay",
    requireFullCoverage: true,
    evidenceReport: "fixtures/m4-one-fifth-v28/mini-chain-report.json",
    script: "scripts/replay_mini_market.mjs",
    args: ["fixtures/m4-one-fifth-v28", "--cross-roots", "--verify-sampled-roots"],
    expectedRoot: M4_V28_STATE_ROOTS.v2,
    expectedV1Root: M4_V28_STATE_ROOTS.v1OnV2Chain,
    expectedV1PerHeightRootsHash: M4_V28_STATE_ROOTS.v1PerHeightHash,
    expectedPerHeightV2RootsHash: M4_V28_STATE_ROOTS.perHeightV2RootsHash,
    expectedSampledStateRootCount: 37,
    oneShotChunkSize: 3_412,
    expectedSampledStateRootsHash: M4_V28_STATE_ROOTS.sampledRootsHash,
    comparePerHeightRoots: true,
    expectedFirstDigestDivergence: M4_V28_STATE_ROOTS.firstDigestDivergence,
    expectedDeviantStakeTxids: M4_V28_STATE_ROOTS.deviantStakeTxids,
    expectedChatSnapshots: M4_V28_CHAT_SNAPSHOTS,
    expectedCounts: {
      acceptedByType: {
        BUY: 34,
        CANCEL: 3,
        CLAIM: 43,
        DIGEST: 32,
        LIST: 34,
        MINT: 100,
        STAKE: 4,
        TRANSFER: 95,
        UNSTAKE: 1,
        VOUCHER_BUY: 2,
      },
      rejectedByReason: {
        "CLAIM changes the referrer payout script within 144 blocks of the last change": 1,
        "CLAIM payoutSeq does not match the current referrer sequence": 1,
        "mint cutoff reached": 1,
        "stake already has an UNSTAKE request": 1,
      },
    },
  },
];
const replayTargets =
  process.env.CHECK_SCALE_CHAIN === "1"
    ? replays.filter((replay) => replay.label === "M4 v28 regenerated chain full replay")
    : replays;

for (const replay of replayTargets) {
  let firstPerHeightRootHash = null;
  const processCount = 3;
  for (let processIndex = 1; processIndex <= processCount; processIndex += 1) {
    process.stdout.write(`Running ${replay.label} (process ${processIndex}/${processCount})\n`);
    const replayArguments = [...replay.args];
    if (replay.oneShotChunkSize !== undefined && processIndex === 2) {
      replayArguments.push(`--chunk-size=${replay.oneShotChunkSize}`);
    }
    const fastV2Process = replay.label === "M4 v28 regenerated chain full replay" && processIndex === 3;
    if (fastV2Process) {
      replayArguments.splice(replayArguments.indexOf("--cross-roots"), 1);
      replayArguments.push("--v2-only-benchmark");
    }
    const result = spawnSync(process.execPath, [resolve(e2eRoot, replay.script), ...replayArguments], {
      cwd: e2eRoot,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      process.stderr.write(result.stderr);
      throw new Error(`${replay.label} failed with exit status ${result.status}`);
    }
    const summary = JSON.parse(result.stdout.trim());
    if (summary.stateRoot !== replay.expectedRoot) {
      throw new Error(`${replay.label} root mismatch in process ${processIndex}: ${summary.stateRoot}`);
    }
    if (summary.v1StateRoot !== replay.expectedV1Root) {
      throw new Error(`${replay.label} v1 root mismatch in process ${processIndex}: ${summary.v1StateRoot}`);
    }
    if (
      replay.expectedV1PerHeightRootsHash !== undefined &&
      !fastV2Process &&
      summary.v1PerHeightRootsHash !== replay.expectedV1PerHeightRootsHash
    ) {
      throw new Error(`${replay.label} per-height v1 root hash mismatch`);
    }
    if (replay.comparePerHeightRoots === true) {
      if (summary.perHeightV2RootsHash !== replay.expectedPerHeightV2RootsHash) {
        throw new Error(`${replay.label} per-height v2 root hash differs from the fixed vector`);
      }
      if (firstPerHeightRootHash === null) {
        firstPerHeightRootHash = summary.perHeightV2RootsHash;
      } else if (summary.perHeightV2RootsHash !== firstPerHeightRootHash) {
        throw new Error(`${replay.label} segmented and one-shot per-height roots differ`);
      }
    }
    // Each process (chunked and one-shot) must rebuild identical chat holder snapshots.
    if (
      replay.expectedChatSnapshots !== undefined &&
      JSON.stringify(summary.chatSnapshots) !== JSON.stringify(replay.expectedChatSnapshots)
    ) {
      throw new Error(`${replay.label} chat snapshot mismatch in process ${processIndex}`);
    }
    if (replay.expectedFirstDigestDivergence !== undefined) {
      if (JSON.stringify(summary.firstDigestDivergence) !== JSON.stringify(replay.expectedFirstDigestDivergence)) {
        throw new Error(`${replay.label} first DIGEST divergence mismatch`);
      }
      if (JSON.stringify(summary.deviantStakeTxids) !== JSON.stringify(replay.expectedDeviantStakeTxids)) {
        throw new Error(`${replay.label} deviant stake txids mismatch`);
      }
    }
    if (replay.expectedSampledStateRootsHash !== undefined) {
      if (summary.sampledStateRootCount !== replay.expectedSampledStateRootCount) {
        throw new Error(`${replay.label} sampled state-root count mismatch`);
      }
      if (summary.sampledStateRootsHash !== replay.expectedSampledStateRootsHash) {
        throw new Error(`${replay.label} sampled state-root hash mismatch`);
      }
    }
    assertReplayCounts(summary, {
      ...replay.expectedCounts,
      requireFullCoverage: replay.requireFullCoverage,
    });
    if (replay.evidenceReport) await assertEvidenceReportMatches(replay, summary);
    if (replay.coverageIncomplete === true && processIndex === processCount) {
      const missing = FORMAL_TRANSACTION_TYPES.filter((type) => !summary.acceptedByType?.[type]);
      process.stdout.write(`${replay.label}: coverage incomplete: ${missing.join(", ")} (docs/REGEN-CHAINS.md)\n`);
    }
    process.stdout.write(`${summary.stateRoot}\n`);
  }
}

// A fixture's report.json is evidence read during review; it must describe the chain this replay just produced.
async function assertEvidenceReportMatches(replay, summary) {
  const report = JSON.parse(await readFile(resolve(e2eRoot, replay.evidenceReport), "utf8"));
  if (report.referrerMint !== undefined) {
    const referrerMintTxid = report.referrerMint.txid;
    const checkpoint = report.mintCheckpoints?.find((mint) => mint.txid === referrerMintTxid);
    if (!summary.acceptedTxidsByType?.MINT?.includes(referrerMintTxid)) {
      throw new Error(`${replay.evidenceReport} referrer MINT txid is not accepted by fixture replay`);
    }
    if (checkpoint?.height !== report.referrerMint.height) {
      throw new Error(`${replay.evidenceReport} referrer MINT height disagrees with its mint checkpoint`);
    }
  }
  const reportedRoot = report.stateRoot ?? report.final?.stateRoot ?? report.finalStateRoot;
  const reportedHeight = report.height ?? report.final?.height ?? report.rawBlockCount - 1;
  const reportedBlockCount = report.blockCount ?? report.rawBlockCount ?? reportedHeight + 1;
  const checked = {
    stateRoot: [reportedRoot, summary.stateRoot],
    height: [reportedHeight, summary.height],
    blockCount: [reportedBlockCount, summary.blockCount],
  };
  if (report.acceptedByType !== undefined) {
    checked.acceptedByType = [stableJson(report.acceptedByType), stableJson(summary.acceptedByType)];
  }
  if (report.rejectedByReason !== undefined) {
    checked.rejectedByReason = [stableJson(report.rejectedByReason), stableJson(summary.rejectedByReason)];
  }
  if (report.replay?.acceptedEventCount !== undefined) {
    const acceptedCount = Object.values(summary.acceptedByType).reduce((sum, count) => sum + count, 0);
    checked.acceptedEventCount = [report.replay.acceptedEventCount, acceptedCount];
  }
  if (report.replay?.rejectedEventCount !== undefined) {
    const rejectedCount = Object.values(summary.rejectedByReason).reduce((sum, count) => sum + count, 0);
    checked.rejectedEventCount = [report.replay.rejectedEventCount, rejectedCount];
  }
  if (report.replay?.rejectionReasons !== undefined) {
    checked.rejectionReasons = [stableJson(report.replay.rejectionReasons), stableJson(summary.rejectedByReason)];
  }
  for (const [field, [reported, replayed]] of Object.entries(checked)) {
    if (reported !== replayed) {
      throw new Error(`${replay.evidenceReport} ${field} is ${reported}, but the replay produced ${replayed}`);
    }
  }
}

function stableJson(value) {
  return JSON.stringify(Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right))));
}

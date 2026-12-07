import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { datadir, fixtureDir } from "./m3_strict_mini_claim_stake_support.mjs";
import { M3_STRICT_MINI_TEST_PARAMETERS as TEST } from "./m3-strict-mini-test-parameters.mjs";
import {
  MIN_STAKE_ATOMIC,
  MINT_DURATION_BLOCKS,
  MIN_VALID_NODES_TO_OPEN,
  OPEN_WARMUP_BLOCKS,
} from "../../packages/zsat-core/src/params/consensus.mjs";

export async function writeStep2aEvidence({
  claimRows,
  stakeRows,
  digestRows,
  current,
  replayed,
  openedAt,
  validNodeCountAtOpen,
  fallbackOpenHeight,
  checkpoint,
  closeHeight,
  totalMintedAtomic,
}) {
  const reportClaims = claimRows.map((row) => ({
    txid: row.txid,
    commitTxid: row.commitTxid,
    height: row.event.height,
    accepted: row.event.accepted,
    recordCount: row.recordCount,
    totalValueAtomic: row.event.totalValueAtomic,
    credits: row.credits,
  }));
  const reportStakes = stakeRows.map((row) => ({
    txid: row.event.txid,
    commitTxid: row.commitTxid,
    height: row.event.height,
    accepted: row.event.accepted,
    stakeAtomic: row.stakeAtomic,
  }));
  const reportDigests = digestRows.map((row) => ({
    txid: row.event.txid,
    commitTxid: row.commitTxid,
    height: row.event.height,
    accepted: row.event.accepted,
    amountAtomic: "0",
    stakeTxid: row.stakeTxid,
    digestHeight: row.digestHeight,
    phase: row.phase,
  }));
  const marketCheckpoint = {
    format: "m3-strict-mini-market-open-checkpoint-v1",
    network: "regtest",
    height: current.height,
    blockHash: current.blockHash,
    stateRoot: replayed.stateRoot,
    marketOpenedAtHeight: openedAt,
    testParameters: {
      lockDurationBlocks: TEST.lockDurationBlocks,
      marketMinimumNodes: TEST.marketMinimumNodes,
      marketStakeNodeCount: TEST.marketStakeNodeCount,
      marketWarmupBlocks: TEST.marketWarmupBlocks,
    },
    blocks: current.files,
  };
  await writeFile(join(fixtureDir, "market-open-checkpoint.json"), `${JSON.stringify(marketCheckpoint, null, 2)}\n`);
  const report = {
    step: "2a",
    network: "regtest",
    datadir,
    baseCheckpoint: {
      height: checkpoint.height,
      stateRoot: checkpoint.stateRoot,
    },
    mintCloseHeight: closeHeight,
    mintDurationScale: {
      formalLockDurationBlocks: MINT_DURATION_BLOCKS,
      testLockDurationBlocks: TEST.lockDurationBlocks,
      reason:
        "第 1 步最后一笔 MINT 位于高度 468；测试铸造期 520 块使其在高度 730 到期，避免正式 12,096 块空区块拖长迷你链。正式经济参数未变。",
    },
    claims: reportClaims,
    stakes: reportStakes,
    digests: reportDigests,
    replayAcceptedCount: reportClaims.length + reportStakes.length + reportDigests.length,
    replayRejectedCount: replayed.events.filter((row) => row.accepted === false).length,
    replayRejectedReasons: replayed.events
      .filter((row) => row.accepted === false)
      .reduce((counts, row) => {
        const reason = row.reason ?? "UNKNOWN";
        counts[reason] = (counts[reason] ?? 0) + 1;
        return counts;
      }, {}),
    marketOpen: {
      openedAtHeight: openedAt,
      validNodeCount: validNodeCountAtOpen,
      warmupBlocks: replayed.nodeLedger.params.marketWarmupBlocks,
      fallbackDelayBlocks: replayed.nodeLedger.params.openFallbackDelayBlocks,
      expectedHeight: fallbackOpenHeight,
      heightDerivation:
        `${closeHeight} mint-close + ${replayed.nodeLedger.params.openFallbackDelayBlocks} fallback delay + ` +
        `${replayed.nodeLedger.params.marketWarmupBlocks} warmup`,
      stateRoot: replayed.stateRoot,
    },
    testGateScale: {
      formalMinimumNodes: MIN_VALID_NODES_TO_OPEN,
      testMinimumNodes: TEST.marketMinimumNodes,
      formalWarmupBlocks: OPEN_WARMUP_BLOCKS,
      testWarmupBlocks: TEST.marketWarmupBlocks,
      totalMintedAtomic: String(totalMintedAtomic),
      formalRequiredStakeAtomic: (BigInt(MIN_STAKE_ATOMIC) * BigInt(MIN_VALID_NODES_TO_OPEN)).toString(),
      formalStakeShortfallAtomic: (
        BigInt(MIN_STAKE_ATOMIC) * BigInt(MIN_VALID_NODES_TO_OPEN) -
        BigInt(totalMintedAtomic)
      ).toString(),
      reason: "总铸造额比 20 个正式最低质押额少 200 atomic；保持经济参数时无法达到正式节点门槛。",
    },
    checkpoint: "market-open-checkpoint.json",
  };
  if (report.replayRejectedCount !== 0)
    throw new Error(`unexpected replay rejects: ${JSON.stringify(report.replayRejectedReasons)}`);
  await writeFile(join(fixtureDir, "step-2a-report.json"), `${JSON.stringify(report, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

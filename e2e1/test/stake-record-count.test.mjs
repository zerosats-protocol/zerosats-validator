import test from "node:test";
import assert from "node:assert/strict";
import { createMarketLedger } from "../../packages/zsat-core/src/state/market-ledger.mjs";
import { stateDigest } from "../../packages/zsat-core/src/state/market-state.mjs";
import {
  completeMaturedUnstakes,
  createNodeLedger,
  initializeStakeRecordCount,
  registerStakedNode,
  requestNodeUnstake,
} from "../../packages/zsat-core/src/state/node-ledger.mjs";
import {
  beginMarketBlockUndoScope,
  finishMarketBlockUndo,
  restoreMarketUndoRecord,
} from "../../packages/zsat-core/src/state/market-undo.mjs";
import {
  associateNodeLedgerRootCache,
  invalidateStateRootV2Cache,
} from "../../packages/zsat-core/src/state/state-root-v2-cache.mjs";
import {
  NETWORK_MINT_PARAMETERS,
  UNSTAKE_DELAY_BLOCKS,
  UNSTAKE_RHO_DOMAIN,
} from "../../packages/zsat-core/src/params/consensus.mjs";

const STAKE_ATOMIC = "10000000000000";
const STAKE_A = "a1".repeat(32);
const STAKE_B = "b2".repeat(32);
const STAKE_C = "c3".repeat(32);
const SCRIPT_A = `5120${"61".repeat(32)}`;
const SCRIPT_B = `5120${"62".repeat(32)}`;
const UNSTAKE_HEIGHT = 5;
const MATURITY_HEIGHT = UNSTAKE_HEIGHT + UNSTAKE_DELAY_BLOCKS;

function createLedgers() {
  const ledger = createMarketLedger();
  const nodeLedger = createNodeLedger(
    {
      protocol: { network: "regtest" },
      nodes: {
        stake_atomic_zsat: STAKE_ATOMIC,
        unstake_delay_blocks: UNSTAKE_DELAY_BLOCKS,
        status_digest_interval_blocks: 144,
        unstake_rho_domain: String(UNSTAKE_RHO_DOMAIN),
      },
      market: { min_valid_nodes_to_open: 10, open_warmup_blocks: 144 },
    },
    {
      testConfiguration: {
        nodes: { minimumStakeAtomic: BigInt(STAKE_ATOMIC) },
        market: { minimumNodes: 10, warmupBlocks: 144 },
        mint: {
          maxShares: NETWORK_MINT_PARAMETERS.regtest.totalShares,
          lockDurationBlocks: NETWORK_MINT_PARAMETERS.regtest.durationBlocks,
        },
      },
    },
  );
  associateNodeLedgerRootCache(ledger, nodeLedger);
  return { ledger, nodeLedger };
}

function stake(nodeLedger, stakeTxid, payoutScriptHex, height) {
  return registerStakedNode(nodeLedger, {
    stakeTxid,
    stakeAtomic: STAKE_ATOMIC,
    nodePayoutScriptHex: payoutScriptHex,
    nodeSignPk: "65".repeat(32),
    unstakeRefundPk: "3",
    unstakeRefundViewPkHex: "04".repeat(32),
    height,
    proofValid: true,
    ruleVersion: 1,
  });
}

// The incremental root over the cached trees must equal a rebuild from the full projection at every step.
function rootAfterCheckingBothPaths(ledger, nodeLedger) {
  const incrementalRoot = stateDigest(ledger, nodeLedger).stateRoot;
  invalidateStateRootV2Cache(ledger);
  const fullRoot = stateDigest(ledger, nodeLedger).stateRoot;
  assert.equal(incrementalRoot, fullRoot);
  return fullRoot;
}

// Each step runs inside a block undo scope, as replay does, and records the count and both-path root after it.
async function runStakeLifecycle() {
  const { ledger, nodeLedger } = createLedgers();
  const steps = [
    { name: "empty", count: nodeLedger.stakeRecordCount, root: rootAfterCheckingBothPaths(ledger, nodeLedger) },
  ];
  const undoRecords = [];
  const blocks = [
    ["stake A", 1, () => stake(nodeLedger, STAKE_A, SCRIPT_A, 1)],
    ["stake B", 2, () => stake(nodeLedger, STAKE_B, SCRIPT_B, 2)],
    [
      "unstake A",
      UNSTAKE_HEIGHT,
      () => requestNodeUnstake(nodeLedger, { stakeTxid: STAKE_A, height: UNSTAKE_HEIGHT, signatureValid: true }),
    ],
    ["maturity A", MATURITY_HEIGHT, () => completeMaturedUnstakes(nodeLedger, MATURITY_HEIGHT)],
  ];
  for (const [name, height, apply] of blocks) {
    undoRecords.push(beginMarketBlockUndoScope(ledger, nodeLedger, height));
    await apply();
    finishMarketBlockUndo(ledger);
    steps.push({ name, count: nodeLedger.stakeRecordCount, root: rootAfterCheckingBothPaths(ledger, nodeLedger) });
  }
  return { ledger, nodeLedger, steps, undoRecords };
}

test("stakeRecordCount follows STAKE and completed UNSTAKE, not the UNSTAKE request", async () => {
  const { steps } = await runStakeLifecycle();
  assert.deepEqual(
    steps.map(({ name, count }) => [name, count]),
    [
      ["empty", 0],
      ["stake A", 1],
      ["stake B", 2],
      ["unstake A", 2],
      ["maturity A", 1],
    ],
  );
  const roots = steps.map(({ root }) => root);
  assert.deepEqual(roots, [
    "bd76c748cfb3aaf10d51ec0982193615118f64e58d8bd3c359177443294d56af",
    "3a9894f402a3b72300297a3ba3b60244608b87948c0308d823b1b17e37a84f32",
    "5bc8cb01737ecbc39337ecff9459c3ceddf22fb38c9cac19bf73028df932d25e",
    "1c8169a948c7047bd93cac18efc7903c4d8591eeb2594c17d362598602fb7ce8",
    "5a9b9f1afc19028025aaa7ff0236869c04345452bbabe2bd39504ca210d2faca",
  ]);
});

test("two independent replays of the same lifecycle produce identical roots", async () => {
  const first = await runStakeLifecycle();
  const second = await runStakeLifecycle();
  assert.deepEqual(
    second.steps.map(({ root }) => root),
    first.steps.map(({ root }) => root),
  );
});

test("a second STAKE on an active payout script is rejected and leaves the count unchanged", () => {
  const { ledger, nodeLedger } = createLedgers();
  stake(nodeLedger, STAKE_A, SCRIPT_A, 1);
  const rootWithOne = rootAfterCheckingBothPaths(ledger, nodeLedger);
  assert.throws(() => stake(nodeLedger, STAKE_C, SCRIPT_A, 2), /node payout script already has a registered stake/);
  assert.equal(nodeLedger.stakeRecordCount, 1);
  assert.equal(rootAfterCheckingBothPaths(ledger, nodeLedger), rootWithOne);
});

test("a STAKE reusing a payout script after the earlier stake matured counts once more", async () => {
  const { ledger, nodeLedger } = createLedgers();
  stake(nodeLedger, STAKE_A, SCRIPT_A, 1);
  requestNodeUnstake(nodeLedger, { stakeTxid: STAKE_A, height: UNSTAKE_HEIGHT, signatureValid: true });
  await completeMaturedUnstakes(nodeLedger, MATURITY_HEIGHT);
  assert.equal(nodeLedger.stakeRecordCount, 0);
  stake(nodeLedger, STAKE_C, SCRIPT_A, MATURITY_HEIGHT + 1);
  assert.equal(nodeLedger.stakeRecordCount, 1);
  assert.equal(nodeLedger.stakes.size, 2);
  rootAfterCheckingBothPaths(ledger, nodeLedger);
});

test("block rollback across a maturity and across a STAKE restores the exact count and root", async () => {
  const { ledger, nodeLedger, steps, undoRecords } = await runStakeLifecycle();
  restoreMarketUndoRecord(ledger, nodeLedger, undoRecords[3]);
  assert.equal(nodeLedger.stakeRecordCount, 2);
  assert.equal(nodeLedger.stakes.get(STAKE_A).unstakeCompleted, false);
  assert.equal(rootAfterCheckingBothPaths(ledger, nodeLedger), steps[3].root);
  restoreMarketUndoRecord(ledger, nodeLedger, undoRecords[2]);
  restoreMarketUndoRecord(ledger, nodeLedger, undoRecords[1]);
  assert.equal(nodeLedger.stakeRecordCount, 1);
  assert.equal(nodeLedger.stakes.has(STAKE_B), false);
  assert.equal(rootAfterCheckingBothPaths(ledger, nodeLedger), steps[1].root);
  restoreMarketUndoRecord(ledger, nodeLedger, undoRecords[0]);
  assert.equal(nodeLedger.stakeRecordCount, 0);
  assert.equal(rootAfterCheckingBothPaths(ledger, nodeLedger), steps[0].root);
});

test("a checkpoint without stakeRecordCount derives it once from the stakes map", async () => {
  const { ledger, nodeLedger, steps } = await runStakeLifecycle();
  delete nodeLedger.stakeRecordCount;
  assert.equal(rootAfterCheckingBothPaths(ledger, nodeLedger), steps[4].root);
  assert.equal(initializeStakeRecordCount(nodeLedger), 1);
  assert.equal(nodeLedger.stakeRecordCount, 1);
  nodeLedger.stakeRecordCount = 2;
  assert.throws(() => initializeStakeRecordCount(nodeLedger), /stakeRecordCount must equal the 1 stakes/);
  nodeLedger.stakeRecordCount = "1";
  assert.throws(() => initializeStakeRecordCount(nodeLedger), /stakeRecordCount must equal the 1 stakes/);
});

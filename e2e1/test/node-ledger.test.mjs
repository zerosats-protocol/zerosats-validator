import test from "node:test";
import assert from "node:assert/strict";
import {
  createNodeLedger as createNodeLedgerCore,
  updateMarketGate,
  issueVouchers,
  buildVoucherSettlement,
  verifySettlementPayout,
  findActiveNodeByPayoutScript,
  registerStakedNode,
  submitStakeDigest as submitStakeDigestCore,
  requestNodeUnstake,
  completeMaturedUnstakes,
} from "../src/node-ledger.mjs";
import {
  beginMarketBlockUndoScope,
  finishMarketBlockUndo,
  restoreMarketUndoRecord,
} from "../../packages/zsat-core/src/state/market-undo.mjs";
import {
  adjudicateDigestHeight,
  divergencePausesTrading,
} from "../../packages/zsat-core/src/state/digest-consensus.mjs";
import { hasRecentDigest } from "../../packages/zsat-core/src/state/node-ledger.mjs";
import { associateNodeLedgerRootCache } from "../../packages/zsat-core/src/state/state-root-v2-cache.mjs";
import { NETWORK_MINT_PARAMETERS, UNSTAKE_RHO_DOMAIN } from "../../packages/zsat-core/src/params/consensus.mjs";

const config = {
  protocol: { network: "regtest" },
  nodes: {
    stake_min_zsat: 100000,
    stake_atomic_zsat: "10000000000000",
    unstake_delay_blocks: 2016,
    status_digest_interval_blocks: 144,
    voucher_value_sats: 5000,
    settlement_period_blocks: 1008,
    settlement_multisig_threshold: 3,
    unstake_rho_domain: String(UNSTAKE_RHO_DOMAIN),
    settlement_multisig_participants: 5,
  },
  market: {
    min_valid_nodes_to_open: 10,
    open_warmup_blocks: 144,
    market_remains_open_after_node_drop: true,
  },
};

function createNodeLedger(config) {
  return createNodeLedgerCore(config, {
    testConfiguration: {
      nodes: { minimumStakeAtomic: BigInt(config.nodes.stake_atomic_zsat) },
      market: {
        minimumNodes: config.market.min_valid_nodes_to_open,
        warmupBlocks: config.market.open_warmup_blocks,
      },
      mint: {
        maxShares: NETWORK_MINT_PARAMETERS.regtest.totalShares,
        lockDurationBlocks: NETWORK_MINT_PARAMETERS.regtest.durationBlocks,
      },
    },
  });
}

function submitStakeDigest(ledger, digest) {
  return submitStakeDigestCore(ledger, { ...digest, network: "regtest" });
}

function addStake(ledger, index, height = 1, payoutScriptHex = `5120${String(index).padStart(2, "0").repeat(32)}`) {
  const stake = registerStakedNode(ledger, {
    stakeTxid: index.toString(16).padStart(2, "0").repeat(32),
    stakeAtomic: config.nodes.stake_atomic_zsat,
    nodePayoutScriptHex: payoutScriptHex,
    nodeSignPk: (index + 100).toString(16).padStart(2, "0").repeat(32),
    unstakeRefundPk: "3",
    unstakeRefundViewPkHex: "04".repeat(32),
    height,
    proofValid: true,
    ruleVersion: 1,
  });
  submitStakeDigest(ledger, {
    stakeTxid: stake.stakeTxid,
    height,
    currentHeight: height,
    stateRoot: index.toString(16).padStart(2, "0").repeat(32),
    signatureValid: true,
  });
  return stake;
}

test("F1 accepts exact 100000 ZSAT stake and delays unstake by 2016 blocks", async () => {
  const ledger = createNodeLedger(config);
  assert.equal(Object.hasOwn(ledger.params, "signers"), false);
  assert.throws(
    () =>
      registerStakedNode(ledger, {
        stakeTxid: "01".repeat(32),
        stakeAtomic: "9999999999999",
        nodePayoutScriptHex: `5120${"aa".repeat(32)}`,
        nodeSignPk: "02".repeat(32),
        unstakeRefundPk: "3",
        unstakeRefundViewPkHex: "04".repeat(32),
        height: 1,
        proofValid: true,
        ruleVersion: 1,
      }),
    /minimum stake/,
  );
  const stake = addStake(ledger, 1);
  const pending = requestNodeUnstake(ledger, {
    stakeTxid: stake.stakeTxid,
    height: 10,
    signatureValid: true,
  });
  assert.equal(pending.unlockHeight, 2026);
  assert.equal(findActiveNodeByPayoutScript(ledger, stake.nodePayoutScriptHex, 2025), null);
  assert.equal((await completeMaturedUnstakes(ledger, 2026, config)).length, 1);
});

test("the stake registry is the only node model and counts each active stake once", () => {
  const ledger = createNodeLedger(config);
  assert.equal("nodes" in ledger, false);
  const stake = registerStakedNode(ledger, {
    stakeTxid: "01".repeat(32),
    stakeAtomic: config.nodes.stake_atomic_zsat,
    nodePayoutScriptHex: `5120${"aa".repeat(32)}`,
    nodeSignPk: "02".repeat(32),
    unstakeRefundPk: "3",
    unstakeRefundViewPkHex: "04".repeat(32),
    height: 1,
    proofValid: true,
    ruleVersion: 1,
  });
  submitStakeDigest(ledger, {
    stakeTxid: stake.stakeTxid,
    height: 1,
    currentHeight: 1,
    stateRoot: "11".repeat(32),
    signatureValid: true,
  });

  assert.equal(updateMarketGate(ledger, { height: 1 }).validNodeCount, 1);
});

test("each accepted DIGEST stores its running_version on the corresponding stake", () => {
  const ledger = createNodeLedger(config);
  const stake = addStake(ledger, 9, 10);
  const digest = submitStakeDigest(ledger, {
    stakeTxid: stake.stakeTxid,
    height: 11,
    currentHeight: 11,
    stateRoot: "aa".repeat(32),
    runningVersion: 2,
    signatureValid: true,
  });
  assert.equal(digest.runningVersion, 2);
  assert.equal(stake.runningVersion, 2);
  // V3: a stake reports strictly increasing heights, so a late older-height DIGEST is rejected outright.
  assert.throws(
    () =>
      submitStakeDigest(ledger, {
        stakeTxid: stake.stakeTxid,
        height: 10,
        currentHeight: 11,
        stateRoot: "bb".repeat(32),
        runningVersion: 1,
        signatureValid: true,
      }),
    /DIGEST height 10 is not above this stake's previous DIGEST at 11/,
  );
  assert.equal(stake.runningVersion, 2);
});

test("the derived latest DIGEST height index is restored when a block is rolled back", () => {
  const nodeLedger = createNodeLedger(config);
  const stake = addStake(nodeLedger, 12, 10);
  const marketLedger = {};
  const undo = beginMarketBlockUndoScope(marketLedger, nodeLedger, 11);
  submitStakeDigest(nodeLedger, {
    stakeTxid: stake.stakeTxid,
    height: 11,
    currentHeight: 11,
    stateRoot: "bb".repeat(32),
    signatureValid: true,
  });
  finishMarketBlockUndo(marketLedger);
  assert.equal(nodeLedger.latestDigestHeightByStakeTxid.get(stake.stakeTxid), 11);
  restoreMarketUndoRecord(marketLedger, nodeLedger, undo);
  assert.equal(nodeLedger.latestDigestHeightByStakeTxid.get(stake.stakeTxid), 10);
  assert.equal(nodeLedger.digests.length, 1);
});

test("stake records stay compact while digest history remains in the separate MMR", () => {
  const ledger = createNodeLedger(config);
  const stake = addStake(ledger, 12, 10);
  assert.equal(Object.hasOwn(stake, "digests"), false);
  assert.equal(ledger.digests.length, 1);
  submitStakeDigest(ledger, {
    stakeTxid: stake.stakeTxid,
    height: 11,
    currentHeight: 11,
    stateRoot: "ab".repeat(32),
    signatureValid: true,
  });
  assert.equal(Object.hasOwn(stake, "digests"), false);
  assert.equal(ledger.digests.length, 2);
  assert.equal(findActiveNodeByPayoutScript(ledger, stake.nodePayoutScriptHex, 11)?.stakeTxid, stake.stakeTxid);
});

test("a completed unstake permits the same payout script to stake again", () => {
  const ledger = createNodeLedger(config);
  const payoutScriptHex = "0014" + "ab".repeat(20);
  const first = registerStakedNode(ledger, {
    stakeTxid: "81".repeat(32),
    stakeAtomic: config.nodes.stake_atomic_zsat,
    nodePayoutScriptHex: payoutScriptHex,
    nodeSignPk: "82".repeat(32),
    unstakeRefundPk: "3",
    unstakeRefundViewPkHex: "83".repeat(32),
    height: 1,
    proofValid: true,
    ruleVersion: 1,
  });
  requestNodeUnstake(ledger, { stakeTxid: first.stakeTxid, height: 2, signatureValid: true });
  assert.throws(
    () =>
      registerStakedNode(ledger, {
        stakeTxid: "87".repeat(32),
        stakeAtomic: config.nodes.stake_atomic_zsat,
        nodePayoutScriptHex: payoutScriptHex,
        nodeSignPk: "88".repeat(32),
        unstakeRefundPk: "5",
        unstakeRefundViewPkHex: "89".repeat(32),
        height: 3,
        proofValid: true,
        ruleVersion: 1,
      }),
    /already has a registered stake/,
  );
  first.unstakeCompleted = true;
  ledger.activeStakePayoutScriptIndex = null;
  assert.equal(
    registerStakedNode(ledger, {
      stakeTxid: "84".repeat(32),
      stakeAtomic: config.nodes.stake_atomic_zsat,
      nodePayoutScriptHex: payoutScriptHex,
      nodeSignPk: "85".repeat(32),
      unstakeRefundPk: "4",
      unstakeRefundViewPkHex: "86".repeat(32),
      height: 3,
      proofValid: true,
      ruleVersion: 1,
    }).nodePayoutScriptHex,
    payoutScriptHex,
  );
});

test("LIST payout script resolves only to a current, sufficiently staked node at the listing height", () => {
  const ledger = createNodeLedger(config);
  const payoutScriptHex = `5120${"ab".repeat(32)}`;
  const stake = addStake(ledger, 2, 10, payoutScriptHex);
  assert.equal(findActiveNodeByPayoutScript(ledger, payoutScriptHex, 100)?.stakeTxid, stake.stakeTxid);
  assert.equal(findActiveNodeByPayoutScript(ledger, payoutScriptHex, 165), null);
  assert.equal(findActiveNodeByPayoutScript(ledger, `5120${"cd".repeat(32)}`, 100), null);
});

test("stake digests detect divergence and unlock the stake note at maturity", async () => {
  const ledger = createNodeLedger(config);
  const payoutScriptHex = `5120${"bc".repeat(32)}`;
  const stake = registerStakedNode(ledger, {
    stakeTxid: "11".repeat(32),
    stakeAtomic: config.nodes.stake_atomic_zsat,
    nodePayoutScriptHex: payoutScriptHex,
    nodeSignPk: "22".repeat(32),
    unstakeRefundPk: "123",
    unstakeRefundViewPkHex: "33".repeat(32),
    height: 10,
    proofValid: true,
    ruleVersion: 1,
  });
  submitStakeDigest(ledger, {
    stakeTxid: stake.stakeTxid,
    height: 20,
    currentHeight: 20,
    stateRoot: "a".repeat(64),
    computedStateRoot: "b".repeat(64),
    signatureValid: true,
  });
  assert.equal(ledger.firstDigestDivergence.reportedRoot, "a".repeat(64));
  assert.equal(findActiveNodeByPayoutScript(ledger, payoutScriptHex, 20)?.stakeTxid, stake.stakeTxid);
  requestNodeUnstake(ledger, {
    stakeTxid: stake.stakeTxid,
    height: 30,
    signatureValid: true,
  });
  assert.equal(findActiveNodeByPayoutScript(ledger, payoutScriptHex, 30), null);
  assert.deepEqual(await completeMaturedUnstakes(ledger, 2045, config), []);
  const completed = await completeMaturedUnstakes(ledger, 2046, config);
  assert.equal(completed.length, 1);
  assert.equal(completed[0].note.valueAtomic, config.nodes.stake_atomic_zsat);
  assert.equal(completed[0].note.ownerPk, "123");
});

test("F2 activates after 10 current nodes and 144 blocks, then stays open", () => {
  const ledger = createNodeLedger(config);
  for (let i = 0; i < 10; i++) {
    addStake(ledger, i + 1);
  }
  assert.equal(updateMarketGate(ledger, { height: 1 }).open, false);
  assert.equal(updateMarketGate(ledger, { height: 144 }).open, false);
  assert.equal(updateMarketGate(ledger, { height: 145 }).open, true);
  const lastStakeTxid = (10).toString(16).padStart(2, "0").repeat(32);
  requestNodeUnstake(ledger, {
    stakeTxid: lastStakeTxid,
    height: 146,
    signatureValid: true,
  });
  assert.equal(updateMarketGate(ledger, { height: 146 }).open, true);
  assert.equal(ledger.marketOpenedAtHeight, 145);
});

test("nine current nodes do not open the market before the mint-close fallback height", () => {
  const ledger = createNodeLedger(config);
  for (let i = 0; i < 9; i++) addStake(ledger, i + 1);
  const gate = updateMarketGate(ledger, { height: 145, mintCloseHeight: 100 });
  assert.equal(gate.validNodeCount, 9);
  assert.equal(gate.open, false);
  assert.equal(ledger.marketCandidateSinceHeight, null);
});

function refreshDigests(ledger, height) {
  for (const stake of ledger.stakes.values()) {
    submitStakeDigest(ledger, {
      stakeTxid: stake.stakeTxid,
      height,
      currentHeight: height,
      stateRoot: "ab".repeat(32),
      signatureValid: true,
    });
  }
}

test("fallback: from mintCloseHeight + 1,008 one valid node starts the 144-block warmup", () => {
  const mintCloseHeight = 1_000;
  const fallbackHeight = mintCloseHeight + 1_008;
  const ledger = createNodeLedger(config);
  for (let i = 0; i < 9; i++) addStake(ledger, i + 1, 1_900);
  refreshDigests(ledger, fallbackHeight - 1);
  assert.equal(updateMarketGate(ledger, { height: fallbackHeight - 1, mintCloseHeight }).open, false);
  assert.equal(ledger.marketCandidateSinceHeight, null);
  refreshDigests(ledger, fallbackHeight);
  assert.equal(updateMarketGate(ledger, { height: fallbackHeight, mintCloseHeight }).open, false);
  assert.equal(ledger.marketCandidateSinceHeight, fallbackHeight);
  refreshDigests(ledger, fallbackHeight + 143);
  assert.equal(updateMarketGate(ledger, { height: fallbackHeight + 143, mintCloseHeight }).open, false);
  refreshDigests(ledger, fallbackHeight + 144);
  const opened = updateMarketGate(ledger, { height: fallbackHeight + 144, mintCloseHeight });
  assert.deepEqual(opened, { open: true, validNodeCount: 9, openedAtHeight: fallbackHeight + 144 });
});

test("fallback with a single node opens, and the market stays open after that node leaves", () => {
  const mintCloseHeight = 500;
  const fallbackHeight = mintCloseHeight + 1_008;
  const ledger = createNodeLedger(config);
  const stake = addStake(ledger, 1, fallbackHeight);
  assert.equal(updateMarketGate(ledger, { height: fallbackHeight, mintCloseHeight }).validNodeCount, 1);
  refreshDigests(ledger, fallbackHeight + 144);
  assert.equal(updateMarketGate(ledger, { height: fallbackHeight + 144, mintCloseHeight }).open, true);
  requestNodeUnstake(ledger, { stakeTxid: stake.stakeTxid, height: fallbackHeight + 145, signatureValid: true });
  const afterExit = updateMarketGate(ledger, { height: fallbackHeight + 145, mintCloseHeight });
  assert.deepEqual(afterExit, { open: true, validNodeCount: 0, openedAtHeight: fallbackHeight + 144 });
});

test("fallback never opens the market with zero valid nodes", () => {
  const ledger = createNodeLedger(config);
  const gate = updateMarketGate(ledger, { height: 5_000, mintCloseHeight: 1_000 });
  assert.deepEqual(gate, { open: false, validNodeCount: 0, openedAtHeight: null });
  assert.equal(ledger.marketCandidateSinceHeight, null);
  // Before the mint closes there is no fallback, whatever the height.
  addStake(ledger, 1, 4_999);
  assert.equal(updateMarketGate(ledger, { height: 5_000, mintCloseHeight: null }).open, false);
  assert.equal(ledger.marketCandidateSinceHeight, null);
});

test("the fallback height follows the mint close height of the branch being replayed", () => {
  const ledger = createNodeLedger(config);
  addStake(ledger, 1, 2_000);
  const beforeFallback = structuredClone(ledger);
  // Original branch: the mint closed at 1,000, so height 2,008 is the fallback height.
  updateMarketGate(ledger, { height: 2_008, mintCloseHeight: 1_000 });
  assert.equal(ledger.marketCandidateSinceHeight, 2_008);
  // Replacement branch: the mint closed at 1,010 instead; replaying 2,008 from the pre-fork ledger finds no fallback.
  updateMarketGate(beforeFallback, { height: 2_008, mintCloseHeight: 1_010 });
  assert.equal(beforeFallback.marketCandidateSinceHeight, null);
  updateMarketGate(beforeFallback, { height: 2_018, mintCloseHeight: 1_010 });
  assert.equal(beforeFallback.marketCandidateSinceHeight, 2_018);
});

test("status digests expire after 144 blocks and divergent roots report first block", () => {
  const ledger = createNodeLedger(config);
  const first = addStake(ledger, 31, 143);
  submitStakeDigest(ledger, {
    stakeTxid: first.stakeTxid,
    height: 144,
    currentHeight: 144,
    stateRoot: "a".repeat(64),
    computedStateRoot: "b".repeat(64),
    signatureValid: true,
  });
  assert.equal(ledger.firstDigestDivergence.reportedRoot, "a".repeat(64));
  assert.equal(updateMarketGate(ledger, { height: 289 }).validNodeCount, 0);
});

test("voucher settlement remains inactive before its implementation step and batches have no expiry", () => {
  const ledger = createNodeLedger(config);
  issueVouchers(ledger, { mintTxid: "mint-1", count: 5, height: 1 });
  assert.throws(() => buildVoucherSettlement(ledger, { periodStart: 0, periodEnd: 1008 }), /not active before M5/);
  assert.throws(() => verifySettlementPayout({}, []), /not active before M5/);
  assert.equal(ledger.voucherBatches.get("mint-1").remainingCount, 5);
  assert.equal(Object.hasOwn(ledger.voucherBatches.get("mint-1"), "expired"), false);
  assert.deepEqual(ledger.settlements, []);
});

function adjudicateWithRoots(roots) {
  const ledger = createNodeLedger(config);
  ledger.computedStateRootHistory = [{ height: 144, stateRoot: "aa".repeat(32) }];
  roots.forEach((stateRoot, index) => {
    const stake = addStake(ledger, index + 1, 1);
    submitStakeDigest(ledger, {
      stakeTxid: stake.stakeTxid,
      height: 144,
      currentHeight: 144,
      stateRoot,
      signatureValid: true,
    });
  });
  return adjudicateDigestHeight(ledger, 144);
}

test("divergence never pauses trading regardless of stake count", () => {
  const rootA = "aa".repeat(32);
  const rootB = "bb".repeat(32);
  const two = adjudicateWithRoots([rootA, rootB]);
  assert.equal(two.status, "CONSISTENT");
  assert.equal(two.activeStakeCount, 2);
  assert.equal(divergencePausesTrading(two), false);
  const threeSplit = adjudicateWithRoots([rootA, rootB, "cc".repeat(32)]);
  assert.equal(threeSplit.status, "CONSISTENT");
  assert.equal(divergencePausesTrading(threeSplit), false);
  const threeMajority = adjudicateWithRoots([rootA, rootA, rootB]);
  assert.equal(threeMajority.status, "CONSISTENT");
  assert.equal(threeMajority.computedStateRoot, rootA);
  assert.equal(threeMajority.deviantStakeTxids.length, 1);
  assert.equal(divergencePausesTrading(threeMajority), false);
  const four = adjudicateWithRoots([rootA, rootA, rootB, rootB]);
  assert.equal(four.status, "CONSISTENT");
  assert.equal(four.activeStakeCount, 4);
  assert.equal(divergencePausesTrading(four), false);
  const fourConsistent = adjudicateWithRoots([rootA, rootA, rootA, rootB]);
  assert.equal(fourConsistent.status, "CONSISTENT");
  assert.equal(divergencePausesTrading(fourConsistent), false);
  assert.equal(divergencePausesTrading(null), false);
});

test("associating a ledger rebuilds a stale latest-DIGEST index from the digest list", () => {
  const nodeLedger = createNodeLedger(config);
  const stake = addStake(nodeLedger, 1, 10);
  assert.equal(hasRecentDigest(nodeLedger, stake, 100), true);
  // A carried-in index that disagrees with the digests (here: a DIGEST that is not in the list).
  nodeLedger.latestDigestHeightByStakeTxid = new Map([[stake.stakeTxid, 500]]);
  associateNodeLedgerRootCache({}, nodeLedger);
  assert.deepEqual([...nodeLedger.latestDigestHeightByStakeTxid], [[stake.stakeTxid, 10]]);
  assert.equal(hasRecentDigest(nodeLedger, stake, 100), true);
  assert.equal(hasRecentDigest(nodeLedger, stake, 600), false);
});

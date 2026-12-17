import test from "node:test";
import assert from "node:assert/strict";
import { createMarketLedger } from "../../packages/zsat-core/src/state/market-ledger.mjs";
import { associateNodeLedgerRootCache } from "../../packages/zsat-core/src/state/state-root-v2-cache.mjs";
import { beginMarketBlockUndoScope, restoreMarketUndoRecord } from "../../packages/zsat-core/src/state/market-undo.mjs";
import {
  EMERGENCY_ACTIVATION_DELAY,
  EMERGENCY_SIGNAL_BLOCKS,
  MIN_VALID_NODES_TO_LOCK_IN,
  NETWORK_MINT_PARAMETERS,
  NETWORK_UPGRADE_PARAMETERS,
  NORMAL_ACTIVATION_DELAY,
  NORMAL_SIGNAL_BLOCKS,
  UPGRADE_GUARDIAN_BLOCKS_AFTER_SOLD_OUT,
  UPGRADE_GUARDIAN_MAX_BLOCKS_FROM_START,
  isInUpgradeGuardianPeriod,
  upgradeGuardianEndHeight,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { mintSoldOutHeightFromClose } from "../../packages/zsat-core/src/rules/mint-claim.mjs";
import {
  advanceUpgradeVoting,
  createUpgradeVotingState,
  observeUpgradeDigest,
} from "../../packages/zsat-core/src/state/upgrade-voting.mjs";
import { ruleVersionsFor } from "../../packages/zsat-core/src/params/rule-versions.mjs";

const RULE_VERSIONS = ruleVersionsFor("regtest");

// B1 upgrade rule v3 (project decision): signet parameters, never regtest ones (review gap 2026-11-09).
const NETWORK = "signet";
const SIGNET = NETWORK_UPGRADE_PARAMETERS.signet;
const ANCHOR_PK = SIGNET.anchorNodeSignPkHex;
const START = NETWORK_MINT_PARAMETERS.signet.mintStartHeight;
const DURATION = NETWORK_MINT_PARAMETERS.signet.durationBlocks;
const RULE_HASH = "11".repeat(32);
const ANCHOR_INDEX = 0;

function stakeId(index) {
  return index.toString(16).padStart(64, "0");
}

function otherPk(index) {
  return (index + 1).toString(16).padStart(64, "f");
}

// Stake 0 is the anchor (official node); the others are ordinary stakes. Every stake has a fresh DIGEST so that all
// of them count as valid nodes unless a test says otherwise.
function makeLedger(nodeCount, { anchorPk = ANCHOR_PK, digestHeight = START } = {}) {
  const stakes = new Map();
  for (let index = 0; index < nodeCount; index += 1) {
    const stakeTxid = stakeId(index);
    stakes.set(stakeTxid, {
      stakeTxid,
      nodeSignPk: index === ANCHOR_INDEX ? anchorPk : otherPk(index),
      stakedAtHeight: START,
      unstakeRequestedHeight: null,
      unstakeCompleted: false,
      runningVersion: 0xffff,
    });
  }
  return {
    stakes,
    params: { digestIntervalBlocks: 144 },
    digests: [...stakes.values()].map((stake) => ({ stakeTxid: stake.stakeTxid, height: digestHeight })),
    deviantStakeTxids: [],
    firstDigestDivergence: null,
    marketOpenedAtHeight: null,
    marketCandidateSinceHeight: null,
    ruleVersions: RULE_VERSIONS,
    upgradeVoting: createUpgradeVotingState(),
    network: NETWORK,
  };
}

function normalSignal(height, version = 2) {
  return { V: version, H: height + NORMAL_SIGNAL_BLOCKS + NORMAL_ACTIVATION_DELAY, rule_hash: RULE_HASH };
}

function emergencySignal(height, version = 3) {
  return { V: version, H: height + EMERGENCY_SIGNAL_BLOCKS + EMERGENCY_ACTIVATION_DELAY, rule_hash: RULE_HASH };
}

function observe(ledger, index, height, signal) {
  observeUpgradeDigest(ledger, { stakeTxid: stakeId(index), height, signal });
}

// Votes at `first`, closes the window, and returns the proposal. `voters` lists stake indexes that signal yes.
function runNormalProposal(ledger, { first, voters, mintContext, windowEnd = first + NORMAL_SIGNAL_BLOCKS - 1 }) {
  const signal = normalSignal(first);
  for (const index of voters) observe(ledger, index, first, signal);
  // Keep every stake's DIGEST fresh at the closing height so valid-node counting depends only on the test's setup.
  for (const stake of ledger.stakes.values()) ledger.digests.push({ stakeTxid: stake.stakeTxid, height: windowEnd });
  advanceUpgradeVoting(ledger, windowEnd, mintContext);
  return ledger.upgradeVoting.proposals[0];
}

const GUARDIAN = { mintStartHeight: START, mintSoldOutHeight: null };
const SOLD_OUT_AT = START + 50;
const GUARDIAN_END = SOLD_OUT_AT + UPGRADE_GUARDIAN_BLOCKS_AFTER_SOLD_OUT;
const SOLD = { mintStartHeight: START, mintSoldOutHeight: SOLD_OUT_AT };

test("B1 v3 parameters stay pinned and the signet anchor key is frozen before the signet mint", () => {
  assert.equal(UPGRADE_GUARDIAN_BLOCKS_AFTER_SOLD_OUT, 26_280);
  assert.equal(UPGRADE_GUARDIAN_MAX_BLOCKS_FROM_START, 78_840);
  assert.equal(MIN_VALID_NODES_TO_LOCK_IN, 10);
  for (const network of ["signet", "mainnet"]) {
    const parameters = NETWORK_UPGRADE_PARAMETERS[network];
    assert.equal(parameters.guardianEnabled, true);
    assert.equal(parameters.guardianBlocksAfterSoldOut, 26_280);
    assert.equal(parameters.guardianMaxBlocksFromStart, 78_840);
    assert.equal(parameters.minValidNodesToLockIn, 10);
  }
  assert.equal(NETWORK_UPGRADE_PARAMETERS.regtest.guardianEnabled, false);
  // FROZEN_BEFORE_MINT: the signet official node's x-only DIGEST signing key.
  assert.match(ANCHOR_PK, /^[0-9a-f]{64}$/);
});

test("guardian period ends six months after sold-out, never past the hard cap, and is absent on regtest", () => {
  assert.equal(upgradeGuardianEndHeight(NETWORK, GUARDIAN), START + 78_840);
  assert.equal(upgradeGuardianEndHeight(NETWORK, SOLD), SOLD_OUT_AT + 26_280);
  const lateSoldOut = START + 78_840 - 100;
  assert.equal(
    upgradeGuardianEndHeight(NETWORK, { mintStartHeight: START, mintSoldOutHeight: lateSoldOut }),
    START + 78_840,
  );
  assert.equal(upgradeGuardianEndHeight("regtest", { mintStartHeight: 0, mintSoldOutHeight: 10 }), null);
  assert.equal(isInUpgradeGuardianPeriod(NETWORK, GUARDIAN_END, SOLD), true);
  assert.equal(isInUpgradeGuardianPeriod(NETWORK, GUARDIAN_END + 1, SOLD), false);
  assert.equal(isInUpgradeGuardianPeriod(NETWORK, START - 1, SOLD), false);
  assert.throws(
    () => upgradeGuardianEndHeight(NETWORK, { mintStartHeight: START, mintSoldOutHeight: START - 1 }),
    RangeError,
  );
});

test("sold-out height is recovered from the mint close height only when the mint closed early", () => {
  const timeout = START + DURATION;
  assert.equal(mintSoldOutHeightFromClose({ startHeight: START, closeHeight: null, durationBlocks: DURATION }), null);
  assert.equal(
    mintSoldOutHeightFromClose({ startHeight: START, closeHeight: timeout, durationBlocks: DURATION }),
    null,
  );
  assert.equal(
    mintSoldOutHeightFromClose({ startHeight: START, closeHeight: SOLD_OUT_AT, durationBlocks: DURATION }),
    SOLD_OUT_AT,
  );
  assert.throws(
    () => mintSoldOutHeightFromClose({ startHeight: START, closeHeight: START - 1, durationBlocks: DURATION }),
    RangeError,
  );
});

test("guardian period: nine attacker stakes signaling yes fail while the anchor stays silent", () => {
  const ledger = makeLedger(10);
  const proposal = runNormalProposal(ledger, {
    first: START + 10,
    voters: [1, 2, 3, 4, 5, 6, 7, 8, 9],
    mintContext: GUARDIAN,
  });
  assert.equal(proposal.status, "FAILED");
  assert.equal(proposal.votes.length, 9);
  assert.equal(proposal.requiredVotes, 9);
  assert.equal(ledger.upgradeRequired, undefined);
});

test("guardian period: the anchor's yes alone locks in a normal and an emergency proposal", () => {
  const normal = makeLedger(10);
  const proposal = runNormalProposal(normal, { first: START + 10, voters: [ANCHOR_INDEX], mintContext: GUARDIAN });
  assert.equal(proposal.status, "LOCKED_IN");
  assert.deepEqual(proposal.votes, [stakeId(ANCHOR_INDEX)]);
  assert.deepEqual(normal.upgradeRequired, { V: 2, H: proposal.activationHeight });

  // Two valid nodes only: the emergency lane would be closed after the guardian period, but the anchor decides now.
  const emergency = makeLedger(2);
  const first = START + 10;
  observe(emergency, ANCHOR_INDEX, first, emergencySignal(first));
  advanceUpgradeVoting(emergency, first + EMERGENCY_SIGNAL_BLOCKS - 1, GUARDIAN);
  assert.equal(emergency.upgradeVoting.proposals[0].channel, "emergency");
  assert.equal(emergency.upgradeVoting.proposals[0].status, "LOCKED_IN");
});

test("guardian period: a stake that is not the anchor cannot lock in even when it is the only stake", () => {
  const ledger = makeLedger(1, { anchorPk: otherPk(99) });
  const proposal = runNormalProposal(ledger, { first: START + 10, voters: [0], mintContext: GUARDIAN });
  assert.equal(proposal.status, "FAILED");
});

test("guardian period: an unstaking or DEVIANT anchor fails every proposal, even with unanimous other votes", () => {
  const unstaking = makeLedger(10);
  const first = START + 10;
  const windowEnd = first + NORMAL_SIGNAL_BLOCKS - 1;
  unstaking.stakes.get(stakeId(ANCHOR_INDEX)).unstakeRequestedHeight = windowEnd;
  const proposal = runNormalProposal(unstaking, {
    first,
    voters: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
    mintContext: GUARDIAN,
  });
  assert.equal(proposal.status, "FAILED");

  const deviant = makeLedger(10);
  deviant.deviantStakeTxids = [stakeId(ANCHOR_INDEX)];
  const deviantProposal = runNormalProposal(deviant, {
    first,
    voters: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
    mintContext: GUARDIAN,
  });
  assert.equal(deviantProposal.status, "FAILED");
});

test("guardian boundary: the anchor rule applies at the last guardian height and not one block later", () => {
  const atEnd = makeLedger(10);
  const endProposal = runNormalProposal(atEnd, {
    first: GUARDIAN_END - NORMAL_SIGNAL_BLOCKS + 1,
    voters: [1, 2, 3, 4, 5, 6, 7, 8, 9],
    mintContext: SOLD,
  });
  assert.equal(endProposal.closedHeight, GUARDIAN_END);
  assert.equal(endProposal.status, "FAILED");

  const afterEnd = makeLedger(10);
  const afterProposal = runNormalProposal(afterEnd, {
    first: GUARDIAN_END + 1 - NORMAL_SIGNAL_BLOCKS + 1,
    voters: [1, 2, 3, 4, 5, 6, 7, 8, 9],
    mintContext: SOLD,
  });
  assert.equal(afterProposal.closedHeight, GUARDIAN_END + 1);
  assert.equal(afterProposal.status, "LOCKED_IN");
});

test("hard cap: without a sold-out the guardian lasts until START + 78,840 and stake votes count afterwards", () => {
  const cap = START + UPGRADE_GUARDIAN_MAX_BLOCKS_FROM_START;
  const inside = makeLedger(10);
  const insideProposal = runNormalProposal(inside, {
    first: cap - NORMAL_SIGNAL_BLOCKS + 1,
    voters: [1, 2, 3, 4, 5, 6, 7, 8, 9],
    mintContext: GUARDIAN,
  });
  assert.equal(insideProposal.closedHeight, cap);
  assert.equal(insideProposal.status, "FAILED");

  const outside = makeLedger(10);
  const outsideProposal = runNormalProposal(outside, {
    first: cap + 2 - NORMAL_SIGNAL_BLOCKS,
    voters: [1, 2, 3, 4, 5, 6, 7, 8, 9],
    mintContext: GUARDIAN,
  });
  assert.equal(outsideProposal.closedHeight, cap + 1);
  assert.equal(outsideProposal.status, "LOCKED_IN");
});

test("after the guardian period: ten valid nodes and 90% lock in; nine valid nodes or the anchor alone do not", () => {
  const first = GUARDIAN_END + 100;
  const tenNodes = makeLedger(10);
  assert.equal(
    runNormalProposal(tenNodes, { first, voters: [1, 2, 3, 4, 5, 6, 7, 8, 9], mintContext: SOLD }).status,
    "LOCKED_IN",
  );

  // Ten active stakes but one without a recent DIGEST: nine valid nodes, so no lock-in even with ten yes votes.
  const nineValid = makeLedger(10);
  nineValid.digests = nineValid.digests.filter((digest) => digest.stakeTxid !== stakeId(9));
  const signal = normalSignal(first);
  for (let index = 0; index < 10; index += 1) observe(nineValid, index, first, signal);
  const windowEnd = first + NORMAL_SIGNAL_BLOCKS - 1;
  for (let index = 0; index < 9; index += 1) nineValid.digests.push({ stakeTxid: stakeId(index), height: windowEnd });
  advanceUpgradeVoting(nineValid, windowEnd, SOLD);
  assert.equal(nineValid.upgradeVoting.proposals[0].votes.length, 10);
  assert.equal(nineValid.upgradeVoting.proposals[0].status, "FAILED");

  const anchorOnly = makeLedger(10);
  assert.equal(runNormalProposal(anchorOnly, { first, voters: [ANCHOR_INDEX], mintContext: SOLD }).status, "FAILED");

  const eightyNine = makeLedger(100);
  const voters = Array.from({ length: 89 }, (_, index) => index + 1);
  assert.equal(runNormalProposal(eightyNine, { first, voters, mintContext: SOLD }).status, "FAILED");
});

test("a signet proposal cannot close without the mint context", () => {
  const ledger = makeLedger(10);
  const first = START + 10;
  observe(ledger, ANCHOR_INDEX, first, normalSignal(first));
  assert.throws(() => advanceUpgradeVoting(ledger, first + NORMAL_SIGNAL_BLOCKS - 1), {
    code: "UPGRADE_GUARDIAN_CONTEXT_REQUIRED",
  });
  // Blocks that close no window do not need it.
  advanceUpgradeVoting(ledger, first + 1);
  assert.equal(ledger.upgradeVoting.proposals[0].status, "SIGNALING");
});

test("undo across the sold-out height: the same window closes differently once the sold-out is rolled back", () => {
  // The window closes at GUARDIAN_END + 1: after the guardian if the mint sold out at SOLD_OUT_AT, inside it otherwise.
  const ledger = createMarketLedger();
  const first = GUARDIAN_END + 1 - NORMAL_SIGNAL_BLOCKS + 1;
  const windowEnd = GUARDIAN_END + 1;
  // The root cache builds the DIGEST index up front, so the fresh DIGESTs are part of the initial ledger here.
  const nodeLedger = makeLedger(10, { digestHeight: windowEnd });
  associateNodeLedgerRootCache(ledger, nodeLedger);
  const signal = normalSignal(first);
  for (const index of [1, 2, 3, 4, 5, 6, 7, 8, 9]) observe(nodeLedger, index, first, signal);
  const before = structuredClone(nodeLedger.upgradeVoting);

  const undoRecord = beginMarketBlockUndoScope(ledger, nodeLedger, windowEnd);
  advanceUpgradeVoting(nodeLedger, windowEnd, SOLD);
  assert.equal(nodeLedger.upgradeVoting.proposals[0].status, "LOCKED_IN");
  restoreMarketUndoRecord(ledger, nodeLedger, undoRecord);
  assert.deepEqual(nodeLedger.upgradeVoting, before);
  assert.equal(nodeLedger.upgradeProposalIndex.get(nodeLedger.upgradeVoting.proposals[0].id)?.status, "DEFINED");

  // Replaying the block on a branch where the sold-out MINT was reorged out keeps the guardian in force.
  advanceUpgradeVoting(nodeLedger, windowEnd, GUARDIAN);
  assert.equal(nodeLedger.upgradeVoting.proposals[0].status, "FAILED");
});

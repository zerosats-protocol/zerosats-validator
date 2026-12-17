import test from "node:test";
import assert from "node:assert/strict";
import { createMarketLedger } from "../../packages/zsat-core/src/state/market-ledger.mjs";
import { stateDigest } from "../../packages/zsat-core/src/state/market-state.mjs";
import {
  associateNodeLedgerRootCache,
  stateRootV2CacheFor,
} from "../../packages/zsat-core/src/state/state-root-v2-cache.mjs";
import { beginMarketBlockUndoScope, restoreMarketUndoRecord } from "../../packages/zsat-core/src/state/market-undo.mjs";
import {
  EMERGENCY_ACTIVATION_DELAY,
  EMERGENCY_MAX_CONCURRENT_PROPOSALS,
  EMERGENCY_PROPOSAL_FAILURE_COOLDOWN_BLOCKS,
  EMERGENCY_SIGNAL_BLOCKS,
  MAX_CONCURRENT_PROPOSALS_PER_LANE,
  NORMAL_ACTIVATION_DELAY,
  NORMAL_SIGNAL_BLOCKS,
  PROPOSAL_FAILURE_COOLDOWN_BLOCKS,
  QUIET_PERIOD_BLOCKS,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import {
  advanceUpgradeVoting,
  createUpgradeVotingState,
  isInWalletQuietPeriod,
  observeUpgradeDigest,
} from "../../packages/zsat-core/src/state/upgrade-voting.mjs";
import { adjudicateDigestHeight } from "../../packages/zsat-core/src/state/digest-consensus.mjs";
import { ruleVersionsFor } from "../../packages/zsat-core/src/params/rule-versions.mjs";

const RULE_VERSIONS = ruleVersionsFor("regtest");

const RULE_HASH_A = "11".repeat(32);
const RULE_HASH_B = "22".repeat(32);

function makeLedger(nodeCount) {
  const stakes = new Map();
  for (let index = 0; index < nodeCount; index += 1) {
    const stakeTxid = index.toString(16).padStart(64, "0");
    stakes.set(stakeTxid, {
      stakeTxid,
      stakedAtHeight: 0,
      unstakeRequestedHeight: null,
      unstakeCompleted: false,
      runningVersion: 0xffff,
    });
  }
  return {
    stakes,
    params: { digestIntervalBlocks: 100_000 },
    digests: [...stakes.values()].map((stake) => ({ stakeTxid: stake.stakeTxid, height: 0 })),
    firstDigestDivergence: null,
    marketOpenedAtHeight: null,
    marketCandidateSinceHeight: null,
    ruleVersions: RULE_VERSIONS,
    upgradeVoting: createUpgradeVotingState(),
    network: "regtest",
  };
}

function stakeId(index) {
  return index.toString(16).padStart(64, "0");
}

function normalSignal(height, version = 2, ruleHash = RULE_HASH_A) {
  return {
    V: version,
    H: height + NORMAL_SIGNAL_BLOCKS + NORMAL_ACTIVATION_DELAY,
    rule_hash: ruleHash,
  };
}

function emergencySignal(height, version = 3, ruleHash = RULE_HASH_B) {
  return {
    V: version,
    H: height + EMERGENCY_SIGNAL_BLOCKS + EMERGENCY_ACTIVATION_DELAY,
    rule_hash: ruleHash,
  };
}

function observe(ledger, index, height, signal) {
  ledger.digests.push({ stakeTxid: stakeId(index), height });
  observeUpgradeDigest(ledger, { stakeTxid: stakeId(index), height, signal });
}

test("ten stakes without any DIGEST cannot open the emergency upgrade channel", () => {
  const ledger = makeLedger(10);
  ledger.digests = [];
  const signal = emergencySignal(10, 3, RULE_HASH_B);
  for (let index = 0; index < 10; index += 1) {
    observeUpgradeDigest(ledger, { stakeTxid: stakeId(index), height: 10, signal });
  }
  advanceUpgradeVoting(ledger, 10 + EMERGENCY_SIGNAL_BLOCKS - 1);
  // All ten voted, but none is a valid node (no recent DIGEST), so the emergency channel is unavailable. The vote
  // denominator is still the ten active stakes: ceil(10 * 75%) = 8.
  assert.equal(ledger.upgradeVoting.proposals[0].status, "FAILED");
  assert.equal(ledger.upgradeVoting.proposals[0].requiredVotes, 8);
  assert.equal(ledger.upgradeVoting.proposals[0].votes.length, 10);
});

function rootFor(nodeLedger) {
  const ledger = createMarketLedger();
  ledger.noteTreeRoot = "0";
  return stateDigest(ledger, nodeLedger).stateRoot;
}

test("wallet quiet period is half-open [H - 12, H) and does not depend on transaction type", () => {
  const activationHeight = 1_000;
  const upgradeRequired = { V: 2, H: activationHeight };
  assert.equal(isInWalletQuietPeriod(activationHeight - QUIET_PERIOD_BLOCKS - 1, upgradeRequired), false);
  assert.equal(isInWalletQuietPeriod(activationHeight - QUIET_PERIOD_BLOCKS, upgradeRequired), true);
  assert.equal(isInWalletQuietPeriod(activationHeight - 1, upgradeRequired), true);
  assert.equal(isInWalletQuietPeriod(activationHeight, upgradeRequired), false);
});

test("formal upgrade window, cooldown, and concurrency parameters stay pinned", () => {
  assert.equal(NORMAL_SIGNAL_BLOCKS, 1_008);
  assert.equal(PROPOSAL_FAILURE_COOLDOWN_BLOCKS, 1_008);
  assert.equal(EMERGENCY_PROPOSAL_FAILURE_COOLDOWN_BLOCKS, 1_008);
  assert.equal(MAX_CONCURRENT_PROPOSALS_PER_LANE, 8);
  assert.equal(EMERGENCY_MAX_CONCURRENT_PROPOSALS, 8);
});

test("advancing an unchanged proposal only dirties the two shared upgrade-voting leaves", () => {
  const nodeLedger = makeLedger(1);
  observe(nodeLedger, 0, 100, normalSignal(100));
  const proposal = nodeLedger.upgradeVoting.proposals[0];
  proposal.status = "SIGNALING";
  const ledger = createMarketLedger();
  ledger.noteTreeRoot = "0";
  stateDigest(ledger, nodeLedger);

  advanceUpgradeVoting(nodeLedger, 101);

  const dirtyKeys = stateRootV2CacheFor(ledger).dirtySparseKeys["upgrade-voting"];
  assert.deepEqual([...dirtyKeys.values()].sort(), ["failureCooldowns", "latestSignals"]);
});

test("undo removes the derived proposal index entry when rolling back proposal creation", () => {
  const ledger = createMarketLedger();
  const nodeLedger = makeLedger(1);
  associateNodeLedgerRootCache(ledger, nodeLedger);
  const undoRecord = beginMarketBlockUndoScope(ledger, nodeLedger, 100);

  observe(nodeLedger, 0, 100, normalSignal(100));

  assert.equal(nodeLedger.upgradeVoting.proposals.length, 1);
  assert.equal(nodeLedger.upgradeProposalIndex.size, 1);

  restoreMarketUndoRecord(ledger, nodeLedger, undoRecord);

  assert.equal(nodeLedger.upgradeVoting.proposals.length, 0);
  assert.equal(nodeLedger.upgradeProposalIndex.size, 0);
});

test("undo restores the proposal status and derived index before activation", () => {
  const ledger = createMarketLedger();
  const nodeLedger = makeLedger(1);
  const proposal = {
    id: "normal:3:100:rule:0",
    channel: "normal",
    version: 3,
    activationHeight: 100,
    ruleHash: RULE_HASH_A,
    proposerStakeTxid: stakeId(0),
    firstSignalHeight: 1,
    windowEndHeight: 10,
    status: "LOCKED_IN",
    latestSignals: [],
    votes: [stakeId(0)],
    requiredVotes: 1,
    closedHeight: 10,
  };
  nodeLedger.upgradeVoting.proposals.push(proposal);
  associateNodeLedgerRootCache(ledger, nodeLedger);
  const undoRecord = beginMarketBlockUndoScope(ledger, nodeLedger, 100);

  advanceUpgradeVoting(nodeLedger, 100);

  assert.equal(nodeLedger.upgradeVoting.proposals[0].status, "ACTIVE");
  assert.equal(nodeLedger.upgradeProposalIndex.get(proposal.id)?.status, "ACTIVE");

  restoreMarketUndoRecord(ledger, nodeLedger, undoRecord);

  assert.equal(nodeLedger.upgradeVoting.proposals[0].status, "LOCKED_IN");
  assert.equal(nodeLedger.upgradeProposalIndex.get(proposal.id)?.status, "LOCKED_IN");
});

test("normal H lower bound is inclusive and an earlier activation height does not occupy a channel", () => {
  const ledger = makeLedger(1);
  const minimumHeight = 100 + NORMAL_SIGNAL_BLOCKS + NORMAL_ACTIVATION_DELAY;
  observe(ledger, 0, 100, {
    V: 2,
    H: minimumHeight - 1,
    rule_hash: RULE_HASH_A,
  });
  assert.equal(ledger.upgradeVoting.proposals.length, 0);
  observe(ledger, 0, 100, { V: 2, H: minimumHeight, rule_hash: RULE_HASH_A });
  assert.equal(ledger.upgradeVoting.proposals.length, 1);
  assert.equal(ledger.upgradeVoting.proposals[0].status, "DEFINED");
});

test("ordinary 90% threshold locks identically and becomes active at H", () => {
  const left = makeLedger(10);
  const right = makeLedger(10);
  for (let index = 0; index < 9; index += 1) {
    const signal = normalSignal(100);
    observe(left, index, 100, signal);
    observe(right, index, 100, signal);
  }
  const windowEnd = 100 + NORMAL_SIGNAL_BLOCKS - 1;
  advanceUpgradeVoting(left, windowEnd);
  advanceUpgradeVoting(right, windowEnd);
  assert.equal(left.upgradeVoting.proposals[0].status, "LOCKED_IN");
  assert.equal(left.upgradeVoting.proposals[0].requiredVotes, 9);
  assert.deepEqual(left.upgradeVoting, right.upgradeVoting);
  advanceUpgradeVoting(left, 100 + NORMAL_SIGNAL_BLOCKS + NORMAL_ACTIVATION_DELAY);
  assert.equal(left.upgradeVoting.proposals[0].status, "ACTIVE");
});

test("89 of 100 ordinary votes fail and the failed version/hash cannot be reused", () => {
  const ledger = makeLedger(100);
  for (let index = 0; index < 89; index += 1) observe(ledger, index, 200, normalSignal(200));
  advanceUpgradeVoting(ledger, 200 + NORMAL_SIGNAL_BLOCKS - 1);
  assert.equal(ledger.upgradeVoting.proposals[0].status, "FAILED");
  assert.equal(ledger.upgradeVoting.proposals[0].requiredVotes, 90);
  observe(ledger, 0, 1_207, normalSignal(1_207));
  assert.equal(ledger.upgradeVoting.proposals.length, 1);
});

test("upgrade proposals fail when no stake is active or when active stake votes are zero", () => {
  const noStakes = makeLedger(0);
  observe(noStakes, 0, 10, normalSignal(10));
  advanceUpgradeVoting(noStakes, 10 + NORMAL_SIGNAL_BLOCKS - 1);
  assert.equal(noStakes.upgradeVoting.proposals[0].requiredVotes, 0);
  assert.equal(noStakes.upgradeVoting.proposals[0].votes.length, 0);
  assert.equal(noStakes.upgradeVoting.proposals[0].status, "FAILED");

  const zeroVotes = makeLedger(1);
  observe(zeroVotes, 99, 10, normalSignal(10));
  advanceUpgradeVoting(zeroVotes, 10 + NORMAL_SIGNAL_BLOCKS - 1);
  assert.equal(zeroVotes.upgradeVoting.proposals[0].requiredVotes, 1);
  assert.equal(zeroVotes.upgradeVoting.proposals[0].votes.length, 0);
  assert.equal(zeroVotes.upgradeVoting.proposals[0].status, "FAILED");
});

test("all-zero DIGEST clears a node's earlier vote within the active window", () => {
  const ledger = makeLedger(10);
  for (let index = 0; index < 9; index += 1) observe(ledger, index, 100, normalSignal(100));
  observe(ledger, MAX_CONCURRENT_PROPOSALS_PER_LANE, 200, {
    V: 0,
    H: 0,
    rule_hash: "00".repeat(32),
  });
  advanceUpgradeVoting(ledger, 100 + NORMAL_SIGNAL_BLOCKS - 1);
  assert.equal(ledger.upgradeVoting.proposals[0].status, "FAILED");
  const empty = makeLedger(1);
  observe(empty, 0, 1, { V: 0, H: 0, rule_hash: "00".repeat(32) });
  assert.equal(empty.upgradeVoting.proposals.length, 0);
});

test("parallel normal proposals lock independently and cancel the losing signaling proposal", () => {
  const ledger = makeLedger(2);
  const first = normalSignal(11, 2, RULE_HASH_A);
  const second = normalSignal(10, 4, RULE_HASH_B);
  observe(ledger, 1, 10, second);
  observe(ledger, 0, 11, first);
  observe(ledger, 0, 11, { V: 4, H: 2_026, rule_hash: RULE_HASH_B });
  assert.equal(ledger.upgradeVoting.proposals.length, 2);
  assert.equal(ledger.upgradeVoting.proposals[0].latestSignals.length, 2);
  assert.equal(ledger.upgradeVoting.proposals[1].latestSignals.length, 0);
  advanceUpgradeVoting(ledger, 10 + NORMAL_SIGNAL_BLOCKS - 1);
  assert.equal(ledger.upgradeVoting.proposals[0].status, "LOCKED_IN");
  assert.equal(ledger.upgradeVoting.proposals[1].status, "CANCELLED_BY_LOCK");
});

test("emergency and normal channels run together; emergency lock cancels normal, failure does not", () => {
  const lockedLedger = makeLedger(10);
  observe(lockedLedger, 0, 10, normalSignal(10));
  observe(lockedLedger, 1, 11, emergencySignal(11));
  observe(lockedLedger, 2, 11, emergencySignal(11));
  for (let index = 3; index < 10; index += 1) observe(lockedLedger, index, 11, emergencySignal(11));
  assert.equal(lockedLedger.upgradeVoting.proposals.length, 2);
  advanceUpgradeVoting(lockedLedger, 11 + EMERGENCY_SIGNAL_BLOCKS - 1);
  assert.equal(lockedLedger.upgradeVoting.proposals[1].status, "LOCKED_IN");
  assert.equal(lockedLedger.upgradeVoting.proposals[0].status, "CANCELLED_BY_EMERGENCY");

  const failedLedger = makeLedger(4);
  for (let index = 0; index < 4; index += 1) observe(failedLedger, index, 10, normalSignal(10));
  observe(failedLedger, 0, 11, emergencySignal(11));
  observe(failedLedger, 1, 11, emergencySignal(11));
  advanceUpgradeVoting(failedLedger, 11 + EMERGENCY_SIGNAL_BLOCKS - 1);
  assert.equal(failedLedger.upgradeVoting.proposals[1].status, "FAILED");
  assert.equal(failedLedger.upgradeVoting.proposals[0].status, "SIGNALING");
});

test("window-boundary reorg changes rooted result and replaying a branch is deterministic", () => {
  const common = makeLedger(10);
  for (let index = 0; index < MAX_CONCURRENT_PROPOSALS_PER_LANE; index += 1) {
    observe(common, index, 100, normalSignal(100));
  }
  const lockedBranch = structuredClone(common);
  const failedBranch = structuredClone(common);
  const windowEnd = 100 + NORMAL_SIGNAL_BLOCKS - 1;
  observe(lockedBranch, MAX_CONCURRENT_PROPOSALS_PER_LANE, windowEnd, normalSignal(100));
  advanceUpgradeVoting(lockedBranch, windowEnd);
  advanceUpgradeVoting(failedBranch, windowEnd);
  assert.equal(lockedBranch.upgradeVoting.proposals[0].status, "LOCKED_IN");
  assert.equal(failedBranch.upgradeVoting.proposals[0].status, "FAILED");
  assert.notEqual(rootFor(lockedBranch), rootFor(failedBranch));

  const replayedBranch = structuredClone(common);
  observe(replayedBranch, MAX_CONCURRENT_PROPOSALS_PER_LANE, windowEnd, normalSignal(100));
  advanceUpgradeVoting(replayedBranch, windowEnd);
  assert.equal(rootFor(replayedBranch), rootFor(lockedBranch));
});

test("emergency window needs 75% and activates after its configured delay", () => {
  const ledger = makeLedger(10);
  for (let index = 0; index < 8; index += 1) observe(ledger, index, 50, emergencySignal(50));
  advanceUpgradeVoting(ledger, 50 + EMERGENCY_SIGNAL_BLOCKS - 1);
  const proposal = ledger.upgradeVoting.proposals[0];
  assert.equal(proposal.status, "LOCKED_IN");
  assert.equal(proposal.requiredVotes, 8);
  assert.equal(proposal.windowEndHeight, 50 + EMERGENCY_SIGNAL_BLOCKS - 1);
  assert.equal(proposal.activationHeight, 50 + EMERGENCY_SIGNAL_BLOCKS + EMERGENCY_ACTIVATION_DELAY);
  advanceUpgradeVoting(ledger, 50 + EMERGENCY_SIGNAL_BLOCKS + EMERGENCY_ACTIVATION_DELAY);
  assert.equal(proposal.status, "ACTIVE");
});

test("emergency upgrade cannot lock with fewer than ten locally valid stakes", () => {
  const ledger = makeLedger(4);
  ledger.deviantStakeTxids = [stakeId(1), stakeId(2), stakeId(3)];
  for (let index = 0; index < 4; index += 1) observe(ledger, index, 50, emergencySignal(50));
  advanceUpgradeVoting(ledger, 50 + EMERGENCY_SIGNAL_BLOCKS - 1);
  assert.equal(ledger.upgradeVoting.proposals[0].status, "FAILED");
  assert.equal(ledger.upgradeVoting.proposals[0].votes.length, 1);
  assert.equal(ledger.upgradeVoting.proposals[0].requiredVotes, 1);
});

test("normal upgrade excludes one DEVIANT stake from votes and denominator", () => {
  const ledger = makeLedger(3);
  const signal = normalSignal(50);
  const computedRoot = "aa".repeat(32);
  ledger.computedStateRootHistory = [{ height: 50, stateRoot: computedRoot }];
  ledger.digests = [...ledger.stakes.values()].map((stake, index) => ({
    stakeTxid: stake.stakeTxid,
    height: 50,
    stateRoot: index === 2 ? "ff".repeat(32) : computedRoot,
  }));
  const digestResult = adjudicateDigestHeight(ledger, 50);
  assert.deepEqual(digestResult.deviantStakeTxids, [stakeId(2)]);
  observe(ledger, 0, 50, signal);
  observe(ledger, 1, 50, signal);
  observe(ledger, 2, 50, signal);

  advanceUpgradeVoting(ledger, 50 + NORMAL_SIGNAL_BLOCKS - 1);

  const proposal = ledger.upgradeVoting.proposals[0];
  assert.equal(proposal.status, "LOCKED_IN");
  assert.equal(proposal.votes.length, 2);
  assert.equal(proposal.requiredVotes, 2);
  assert.deepEqual(proposal.votes, [stakeId(0), stakeId(1)]);
});

test("emergency activation height accepts exactly first signal plus its configured delay", () => {
  const before = makeLedger(1);
  observe(before, 0, 100, {
    V: 3,
    H: 100 + EMERGENCY_SIGNAL_BLOCKS + EMERGENCY_ACTIVATION_DELAY - 1,
    rule_hash: RULE_HASH_B,
  });
  assert.equal(before.upgradeVoting.proposals.length, 0, "+287 is invalid");

  const exact = makeLedger(1);
  observe(exact, 0, 100, {
    V: 3,
    H: 100 + EMERGENCY_SIGNAL_BLOCKS + EMERGENCY_ACTIVATION_DELAY,
    rule_hash: RULE_HASH_B,
  });
  assert.equal(exact.upgradeVoting.proposals.length, 1, "exact emergency activation boundary is valid");
  assert.equal(
    exact.upgradeVoting.proposals[0].activationHeight,
    100 + EMERGENCY_SIGNAL_BLOCKS + EMERGENCY_ACTIVATION_DELAY,
  );

  const after = makeLedger(1);
  observe(after, 0, 100, {
    V: 3,
    H: 100 + EMERGENCY_SIGNAL_BLOCKS + EMERGENCY_ACTIVATION_DELAY + 1,
    rule_hash: RULE_HASH_B,
  });
  assert.equal(after.upgradeVoting.proposals.length, 0, "+289 is invalid");
});

test("a node changing proposals is removed from its previous tally", () => {
  const ledger = makeLedger(3);
  observe(ledger, 0, 10, normalSignal(10, 2, RULE_HASH_A));
  observe(ledger, 1, 10, normalSignal(10, 4, RULE_HASH_B));
  observe(ledger, 0, 11, { V: 4, H: 2_026, rule_hash: RULE_HASH_B });
  assert.deepEqual(
    ledger.upgradeVoting.proposals[0].latestSignals.map((vote) => vote.stakeTxid),
    [],
  );
  assert.deepEqual(
    ledger.upgradeVoting.proposals[1].latestSignals.map((vote) => vote.stakeTxid),
    [stakeId(0), stakeId(1)],
  );
});

test("a proposer cannot start another proposal in the same channel", () => {
  const ledger = makeLedger(3);
  observe(ledger, 0, 10, normalSignal(10, 2, RULE_HASH_A));
  observe(ledger, 1, 10, normalSignal(10, 4, RULE_HASH_B));
  observe(ledger, 0, 11, { V: 6, H: 2_026, rule_hash: "33".repeat(32) });
  assert.equal(ledger.upgradeVoting.proposals.length, 2);
  assert.equal(ledger.upgradeVoting.proposals[1].latestSignals.length, 1);
});

test("a normal proposer can start and vote in an emergency proposal", () => {
  const ledger = makeLedger(10);
  observe(ledger, 0, 10, normalSignal(10));

  const emergency = emergencySignal(11, 3, RULE_HASH_B);
  observe(ledger, 0, 11, emergency);
  observe(ledger, 1, 11, emergency);
  for (let index = 2; index < 8; index += 1) observe(ledger, index, 11, emergency);
  assert.equal(ledger.upgradeVoting.proposals.length, 2);
  assert.deepEqual(
    ledger.upgradeVoting.proposals[1].latestSignals.map((vote) => vote.stakeTxid),
    Array.from({ length: 8 }, (_, index) => stakeId(index)),
  );

  advanceUpgradeVoting(ledger, 11 + EMERGENCY_SIGNAL_BLOCKS - 1);
  assert.equal(ledger.upgradeVoting.proposals[1].status, "LOCKED_IN");
  assert.deepEqual(
    ledger.upgradeVoting.proposals[1].votes,
    Array.from({ length: 8 }, (_, index) => stakeId(index)),
  );
});

test("failure cooldown permits voting and expires exactly at F plus 1,008", () => {
  const ledger = makeLedger(2);
  const failed = normalSignal(10, 2, RULE_HASH_A);
  observe(ledger, 0, 10, failed);
  advanceUpgradeVoting(ledger, 10 + NORMAL_SIGNAL_BLOCKS - 1);
  const failureHeight = 10 + NORMAL_SIGNAL_BLOCKS - 1;
  observe(
    ledger,
    0,
    failureHeight + (PROPOSAL_FAILURE_COOLDOWN_BLOCKS - 1),
    normalSignal(failureHeight + (PROPOSAL_FAILURE_COOLDOWN_BLOCKS - 1), 4, RULE_HASH_B),
  );
  assert.equal(ledger.upgradeVoting.proposals.length, 1);
  observe(
    ledger,
    0,
    failureHeight + PROPOSAL_FAILURE_COOLDOWN_BLOCKS,
    normalSignal(failureHeight + PROPOSAL_FAILURE_COOLDOWN_BLOCKS, 4, RULE_HASH_B),
  );
  assert.equal(ledger.upgradeVoting.proposals.length, 2);
  assert.equal(ledger.upgradeVoting.proposals[1].proposerStakeTxid, stakeId(0));
});

test("lane concurrency limit is eight and a finished proposal frees a slot", () => {
  const ledger = makeLedger(9);
  for (let index = 0; index < MAX_CONCURRENT_PROPOSALS_PER_LANE; index += 1) {
    observe(ledger, index, 10, normalSignal(10, 2 + index, index.toString(16).padStart(2, "0").repeat(32)));
  }
  observe(ledger, MAX_CONCURRENT_PROPOSALS_PER_LANE, 10, normalSignal(10, 20, "aa".repeat(32)));
  assert.equal(ledger.upgradeVoting.proposals.length, MAX_CONCURRENT_PROPOSALS_PER_LANE);
  advanceUpgradeVoting(ledger, 10 + NORMAL_SIGNAL_BLOCKS - 1);
  observe(
    ledger,
    MAX_CONCURRENT_PROPOSALS_PER_LANE,
    10 + PROPOSAL_FAILURE_COOLDOWN_BLOCKS,
    normalSignal(10 + PROPOSAL_FAILURE_COOLDOWN_BLOCKS, 20, "aa".repeat(32)),
  );
  assert.equal(ledger.upgradeVoting.proposals.length, 9);
});

test("emergency lock cancels all normal proposals while emergency failure leaves them signaling", () => {
  const ledger = makeLedger(10);
  observe(ledger, 0, 10, normalSignal(10, 2, RULE_HASH_A));
  observe(ledger, 1, 10, normalSignal(10, 4, RULE_HASH_B));
  for (let index = 2; index < 10; index += 1) {
    observe(ledger, index, 11, emergencySignal(11));
  }
  advanceUpgradeVoting(ledger, 11 + EMERGENCY_SIGNAL_BLOCKS - 1);
  assert.deepEqual(
    ledger.upgradeVoting.proposals.slice(0, 2).map((proposal) => proposal.status),
    ["CANCELLED_BY_EMERGENCY", "CANCELLED_BY_EMERGENCY"],
  );
});

test("emergency lane enforces proposer, cooldown, and eight proposal limit", () => {
  const ledger = makeLedger(9);
  observe(ledger, 0, 10, emergencySignal(10, 3, RULE_HASH_A));
  observe(ledger, 0, 11, emergencySignal(11, 4, RULE_HASH_B));
  assert.equal(ledger.upgradeVoting.proposals.length, 1);
  for (let index = 1; index < EMERGENCY_MAX_CONCURRENT_PROPOSALS; index += 1) {
    observe(ledger, index, 10, emergencySignal(10, index + 4, index.toString(16).padStart(2, "0").repeat(32)));
  }
  observe(ledger, EMERGENCY_MAX_CONCURRENT_PROPOSALS, 10, emergencySignal(10, 20, "aa".repeat(32)));
  assert.equal(ledger.upgradeVoting.proposals.length, EMERGENCY_MAX_CONCURRENT_PROPOSALS);
});

test("reorg replay across window and cooldown boundaries yields identical rooted proposal state", () => {
  const common = makeLedger(2);
  observe(common, 0, 10, normalSignal(10));
  const branch = structuredClone(common);
  advanceUpgradeVoting(branch, 10 + NORMAL_SIGNAL_BLOCKS - 1);
  const replayed = structuredClone(common);
  advanceUpgradeVoting(replayed, 10 + NORMAL_SIGNAL_BLOCKS - 1);
  observe(
    branch,
    0,
    10 + NORMAL_SIGNAL_BLOCKS - 1 + PROPOSAL_FAILURE_COOLDOWN_BLOCKS,
    normalSignal(10 + NORMAL_SIGNAL_BLOCKS - 1 + PROPOSAL_FAILURE_COOLDOWN_BLOCKS, 4, RULE_HASH_B),
  );
  observe(
    replayed,
    0,
    10 + NORMAL_SIGNAL_BLOCKS - 1 + PROPOSAL_FAILURE_COOLDOWN_BLOCKS,
    normalSignal(10 + NORMAL_SIGNAL_BLOCKS - 1 + PROPOSAL_FAILURE_COOLDOWN_BLOCKS, 4, RULE_HASH_B),
  );
  assert.deepEqual(branch.upgradeVoting, replayed.upgradeVoting);
  assert.equal(rootFor(branch), rootFor(replayed));
});

test("different replay cadence with the same ordered block submissions has identical state and root", () => {
  const left = makeLedger(2);
  const right = makeLedger(2);
  const signalA = normalSignal(10, 2, RULE_HASH_A);
  const signalB = normalSignal(10, 4, RULE_HASH_B);
  observe(left, 0, 10, signalA);
  observe(left, 1, 10, signalB);
  observe(right, 0, 10, signalA);
  observe(right, 1, 10, signalB);
  advanceUpgradeVoting(right, 10 + 500);
  advanceUpgradeVoting(left, 10 + NORMAL_SIGNAL_BLOCKS - 1);
  advanceUpgradeVoting(right, 10 + NORMAL_SIGNAL_BLOCKS - 1);
  assert.deepEqual(left.upgradeVoting, right.upgradeVoting);
  assert.equal(rootFor(left), rootFor(right));
});

test("emergency same-lane lock cancels the other signaling proposal", () => {
  const ledger = makeLedger(10);
  const competingProposalSignal = emergencySignal(10, 4, RULE_HASH_B);
  observe(ledger, 1, 10, emergencySignal(10, 4, RULE_HASH_B));
  observe(ledger, 0, 11, emergencySignal(11, 3, RULE_HASH_A));
  observe(ledger, 2, 11, competingProposalSignal);
  observe(ledger, 3, 11, competingProposalSignal);
  for (let index = 4; index < 10; index += 1) observe(ledger, index, 11, competingProposalSignal);
  advanceUpgradeVoting(ledger, 10 + EMERGENCY_SIGNAL_BLOCKS - 1);
  assert.equal(ledger.upgradeVoting.proposals[0].status, "LOCKED_IN");
  assert.equal(ledger.upgradeVoting.proposals[1].status, "CANCELLED_BY_LOCK");
});

test("emergency failure cooldown ends at exactly F plus 1,008", () => {
  const ledger = makeLedger(2);
  observe(ledger, 0, 10, emergencySignal(10, 3, RULE_HASH_A));
  advanceUpgradeVoting(ledger, 10 + EMERGENCY_SIGNAL_BLOCKS - 1);
  const failureHeight = 10 + EMERGENCY_SIGNAL_BLOCKS - 1;
  const beforeCooldownEnd = failureHeight + EMERGENCY_PROPOSAL_FAILURE_COOLDOWN_BLOCKS - 1;
  const cooldownEnd = failureHeight + EMERGENCY_PROPOSAL_FAILURE_COOLDOWN_BLOCKS;
  observe(ledger, 0, beforeCooldownEnd, emergencySignal(beforeCooldownEnd, 4, RULE_HASH_B));
  assert.equal(ledger.upgradeVoting.proposals.length, 1);
  observe(ledger, 0, cooldownEnd, emergencySignal(cooldownEnd, 4, RULE_HASH_B));
  assert.equal(ledger.upgradeVoting.proposals.length, 2);
  assert.equal(ledger.upgradeVoting.proposals[1].proposerStakeTxid, stakeId(0));
});

test("cancelled ordinary tuple can be proposed again and reaches lock", () => {
  const ledger = makeLedger(10);
  const normal = { V: 2, H: 5_000, rule_hash: RULE_HASH_A };
  observe(ledger, 0, 10, normal);

  const emergency = emergencySignal(11, 3, RULE_HASH_B);
  observe(ledger, 1, 11, emergency);
  for (let index = 2; index < 9; index += 1) observe(ledger, index, 12, emergency);
  const emergencyEnd = 11 + EMERGENCY_SIGNAL_BLOCKS - 1;
  advanceUpgradeVoting(ledger, emergencyEnd);
  assert.equal(ledger.upgradeVoting.proposals[1].status, "LOCKED_IN");
  assert.equal(ledger.upgradeVoting.proposals[0].status, "CANCELLED_BY_EMERGENCY");

  observe(ledger, 0, emergencyEnd, normal);
  assert.equal(ledger.upgradeVoting.proposals.length, 3);
  assert.notEqual(ledger.upgradeVoting.proposals[0].id, ledger.upgradeVoting.proposals[2].id);
  assert.equal(ledger.upgradeVoting.proposals[2].proposerStakeTxid, stakeId(0));
  for (let index = 1; index < 10; index += 1) observe(ledger, index, emergencyEnd + 1, normal);
  advanceUpgradeVoting(ledger, emergencyEnd + NORMAL_SIGNAL_BLOCKS - 1);
  assert.equal(ledger.upgradeVoting.proposals[2].votes.length, 10);
  assert.equal(ledger.upgradeVoting.proposals[2].status, "LOCKED_IN");
});

test("expired cooldown records are pruned at the exact boundary and replay deterministically", () => {
  const ledger = makeLedger(2);
  observe(ledger, 0, 10, normalSignal(10));
  const failureHeight = 10 + NORMAL_SIGNAL_BLOCKS - 1;
  advanceUpgradeVoting(ledger, failureHeight);
  assert.equal(ledger.upgradeVoting.failureCooldowns.length, 1);

  const expirationHeight = failureHeight + PROPOSAL_FAILURE_COOLDOWN_BLOCKS;
  const justBeforeExpiration = structuredClone(ledger);
  const firstReplay = structuredClone(ledger);
  const secondReplay = structuredClone(ledger);
  advanceUpgradeVoting(justBeforeExpiration, expirationHeight - 1);
  assert.equal(justBeforeExpiration.upgradeVoting.failureCooldowns.length, 1);
  advanceUpgradeVoting(firstReplay, expirationHeight);
  advanceUpgradeVoting(secondReplay, expirationHeight);
  assert.equal(firstReplay.upgradeVoting.failureCooldowns.length, 0);
  assert.deepEqual(firstReplay.upgradeVoting, secondReplay.upgradeVoting);
  assert.equal(rootFor(firstReplay), rootFor(secondReplay));
});

test("normal failure cooldown does not prevent an emergency proposal", () => {
  const ledger = makeLedger(2);
  observe(ledger, 0, 10, normalSignal(10));
  const failureHeight = 10 + NORMAL_SIGNAL_BLOCKS - 1;
  advanceUpgradeVoting(ledger, failureHeight);
  observe(ledger, 0, failureHeight + 1, emergencySignal(failureHeight + 1, 3, RULE_HASH_B));
  assert.equal(ledger.upgradeVoting.proposals.length, 2);
  assert.equal(ledger.upgradeVoting.proposals[1].channel, "emergency");
  assert.equal(ledger.upgradeVoting.proposals[1].proposerStakeTxid, stakeId(0));
});

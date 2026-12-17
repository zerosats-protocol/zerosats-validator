// M9 step 0: the rule version 2 upgrade rehearsed end to end with this release's real version 2 rule hash
// (docs/rules/zsat-rules-v2.md). Signet tests use the guardian period (the anchor decides); regtest tests use the
// v0.4 stake vote, which regtest keeps so the frozen fixture roots stay unchanged.
import test from "node:test";
import assert from "node:assert/strict";
import { createMarketLedger } from "../../packages/zsat-core/src/state/market-ledger.mjs";
import { stateDigest } from "../../packages/zsat-core/src/state/market-state.mjs";
import {
  EMERGENCY_ACTIVATION_DELAY,
  EMERGENCY_SIGNAL_BLOCKS,
  NETWORK_MINT_PARAMETERS,
  NETWORK_UPGRADE_PARAMETERS,
  NORMAL_ACTIVATION_DELAY,
  NORMAL_SIGNAL_BLOCKS,
  QUIET_PERIOD_BLOCKS,
  UPGRADE_GUARDIAN_BLOCKS_AFTER_SOLD_OUT,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { implementedUpgradeRuleHash } from "../../packages/zsat-core/src/params/upgrade-rule-hashes.mjs";
import { getValidMarketNodes } from "../../packages/zsat-core/src/state/node-ledger.mjs";
import {
  activeRuleVersionAt,
  getNodeUpgradeStatus,
  validatePayloadRuleVersion,
} from "../../packages/zsat-core/src/state/upgrade-enforcement.mjs";
import {
  advanceUpgradeVoting,
  createUpgradeVotingState,
  isInWalletQuietPeriod,
  observeUpgradeDigest,
} from "../../packages/zsat-core/src/state/upgrade-voting.mjs";
import { ruleVersionsFor } from "../../packages/zsat-core/src/params/rule-versions.mjs";

const RULE_VERSIONS = ruleVersionsFor("regtest");

const V2_RULE_HASH = implementedUpgradeRuleHash(2);
const V1_SOFTWARE = { genesisVersion: 1, maxSupportedVersion: 1, ruleHashes: new Map() };
const SIGNET_START = NETWORK_MINT_PARAMETERS.signet.mintStartHeight;
const SIGNET_ANCHOR_PK = NETWORK_UPGRADE_PARAMETERS.signet.anchorNodeSignPkHex;
const GUARDIAN = { mintStartHeight: SIGNET_START, mintSoldOutHeight: null };

function stakeId(index) {
  return index.toString(16).padStart(64, "0");
}

// Stake 0 carries `anchorPk` (the signet official node); every stake has a DIGEST at `digestHeight`.
function makeNodeLedger(network, nodeCount, { anchorPk = null, startHeight = 0, runningVersions = [] } = {}) {
  const stakes = new Map();
  for (let index = 0; index < nodeCount; index += 1) {
    stakes.set(stakeId(index), {
      stakeTxid: stakeId(index),
      nodeSignPk: index === 0 && anchorPk ? anchorPk : (index + 1).toString(16).padStart(64, "f"),
      stakedAtHeight: startHeight,
      unstakeRequestedHeight: null,
      unstakeCompleted: false,
      runningVersion: runningVersions[index] ?? 2,
    });
  }
  return {
    stakes,
    params: { digestIntervalBlocks: 144 },
    digests: [...stakes.keys()].map((stakeTxid) => ({ stakeTxid, height: startHeight })),
    deviantStakeTxids: [],
    firstDigestDivergence: null,
    marketOpenedAtHeight: null,
    marketCandidateSinceHeight: null,
    ruleVersions: RULE_VERSIONS,
    upgradeVoting: createUpgradeVotingState(),
    network,
  };
}

// Records a DIGEST for every stake at `height` and drops the derived latest-DIGEST index so it is rebuilt.
function freshDigests(nodeLedger, height) {
  for (const stakeTxid of nodeLedger.stakes.keys()) nodeLedger.digests.push({ stakeTxid, height });
  delete nodeLedger.latestDigestHeightByStakeTxid;
}

function signal(nodeLedger, index, height, v2Signal) {
  nodeLedger.digests.push({ stakeTxid: stakeId(index), height });
  delete nodeLedger.latestDigestHeightByStakeTxid;
  observeUpgradeDigest(nodeLedger, { stakeTxid: stakeId(index), height, signal: v2Signal });
}

function rootOf(nodeLedger) {
  const ledger = createMarketLedger();
  ledger.noteTreeRoot = "0";
  return stateDigest(ledger, nodeLedger).stateRoot;
}

test("signet guardian, normal lane: the anchor's v2 signal locks in, the quiet period runs, v2 activates at H", () => {
  // Node 1 is the anchor (official node); node 2 is an ordinary stake that stays silent.
  const nodeLedger = makeNodeLedger("signet", 2, { anchorPk: SIGNET_ANCHOR_PK, startHeight: SIGNET_START });
  const first = SIGNET_START + 10;
  const H = first + NORMAL_SIGNAL_BLOCKS + NORMAL_ACTIVATION_DELAY;
  assert.equal(H, SIGNET_START + 10 + 2_016);
  signal(nodeLedger, 0, first, { V: 2, H, rule_hash: V2_RULE_HASH });
  const proposal = nodeLedger.upgradeVoting.proposals[0];
  assert.equal(proposal.channel, "normal");
  assert.equal(proposal.windowEndHeight, first + 1_007);

  const windowEnd = first + NORMAL_SIGNAL_BLOCKS - 1;
  freshDigests(nodeLedger, windowEnd - 1);
  advanceUpgradeVoting(nodeLedger, windowEnd - 1, GUARDIAN);
  assert.equal(proposal.status, "SIGNALING");
  const rootBeforeLock = rootOf(nodeLedger);
  advanceUpgradeVoting(nodeLedger, windowEnd, GUARDIAN);
  assert.equal(proposal.status, "LOCKED_IN");
  assert.deepEqual(proposal.votes, [stakeId(0)]);
  assert.equal(proposal.closedHeight, windowEnd);
  assert.deepEqual(nodeLedger.upgradeRequired, { V: 2, H });
  assert.equal(nodeLedger.upgradeStatus, "UPGRADE_REQUIRED");
  assert.notEqual(rootOf(nodeLedger), rootBeforeLock);

  // This release runs v2: CURRENT throughout. Version 1 software: UPGRADE_REQUIRED, then OUTDATED at H.
  assert.equal(getNodeUpgradeStatus(nodeLedger, H - 1), "CURRENT");
  assert.equal(getNodeUpgradeStatus(nodeLedger, H), "CURRENT");
  assert.equal(getNodeUpgradeStatus(nodeLedger, windowEnd, V1_SOFTWARE), "UPGRADE_REQUIRED");
  assert.equal(getNodeUpgradeStatus(nodeLedger, H - 1, V1_SOFTWARE), "UPGRADE_REQUIRED");
  assert.equal(getNodeUpgradeStatus(nodeLedger, H, V1_SOFTWARE), "OUTDATED");

  // Quiet period [H - 12, H): wallets build no LIST, BUY or TRANSFER for these next-block heights.
  assert.equal(QUIET_PERIOD_BLOCKS, 12);
  assert.equal(isInWalletQuietPeriod(H - 13, nodeLedger.upgradeRequired), false);
  assert.equal(isInWalletQuietPeriod(H - 12, nodeLedger.upgradeRequired), true);
  assert.equal(isInWalletQuietPeriod(H - 1, nodeLedger.upgradeRequired), true);
  assert.equal(isInWalletQuietPeriod(H, nodeLedger.upgradeRequired), false);

  // The active version switches exactly at H and payloads must follow it.
  assert.equal(activeRuleVersionAt(nodeLedger, H - 1), 1);
  assert.equal(activeRuleVersionAt(nodeLedger, H), 2);
  const v1Payload = { type: "BUY", protocolRuleVersion: 1 };
  const v2Payload = { type: "BUY", protocolRuleVersion: 2 };
  assert.deepEqual(validatePayloadRuleVersion(v1Payload, activeRuleVersionAt(nodeLedger, H - 1)), { ok: true });
  assert.deepEqual(validatePayloadRuleVersion(v2Payload, activeRuleVersionAt(nodeLedger, H - 1)), {
    ok: false,
    reason: "BUY rule_version 2 is not the active rule version 1",
  });
  assert.deepEqual(validatePayloadRuleVersion(v1Payload, activeRuleVersionAt(nodeLedger, H)), {
    ok: false,
    reason: "BUY rule_version 1 is not the active rule version 2",
  });
  assert.deepEqual(validatePayloadRuleVersion(v2Payload, activeRuleVersionAt(nodeLedger, H)), { ok: true });

  freshDigests(nodeLedger, H);
  advanceUpgradeVoting(nodeLedger, H, GUARDIAN);
  assert.equal(proposal.status, "ACTIVE");
  assert.equal(nodeLedger.upgradeStatus, "OUTDATED");
  assert.equal(activeRuleVersionAt(nodeLedger, H + 10_000), 2);
});

test("signet guardian, emergency lane: the anchor locks v2 in 144 + 144 blocks and cancels a normal proposal", () => {
  const nodeLedger = makeNodeLedger("signet", 2, { anchorPk: SIGNET_ANCHOR_PK, startHeight: SIGNET_START });
  const first = SIGNET_START + 10;
  // Node 2 opens a normal v2 proposal; the anchor then signals the emergency v2 proposal one block later.
  const normalH = first + NORMAL_SIGNAL_BLOCKS + NORMAL_ACTIVATION_DELAY;
  signal(nodeLedger, 1, first, { V: 2, H: normalH, rule_hash: V2_RULE_HASH });
  const emergencyFirst = first + 1;
  const emergencyH = emergencyFirst + EMERGENCY_SIGNAL_BLOCKS + EMERGENCY_ACTIVATION_DELAY;
  assert.equal(emergencyH, emergencyFirst + 288);
  signal(nodeLedger, 0, emergencyFirst, { V: 2, H: emergencyH, rule_hash: V2_RULE_HASH });
  const [normal, emergency] = nodeLedger.upgradeVoting.proposals;
  assert.equal(normal.channel, "normal");
  assert.equal(emergency.channel, "emergency");
  assert.equal(emergency.windowEndHeight, emergencyFirst + 143);

  const windowEnd = emergencyFirst + EMERGENCY_SIGNAL_BLOCKS - 1;
  freshDigests(nodeLedger, windowEnd);
  advanceUpgradeVoting(nodeLedger, windowEnd, GUARDIAN);
  assert.equal(emergency.status, "LOCKED_IN");
  assert.equal(normal.status, "CANCELLED_BY_EMERGENCY");
  assert.deepEqual(nodeLedger.upgradeRequired, { V: 2, H: emergencyH });
  assert.equal(activeRuleVersionAt(nodeLedger, emergencyH - 1), 1);
  assert.equal(activeRuleVersionAt(nodeLedger, emergencyH), 2);
});

test("regtest normal lane: 9 of 10 stakes lock v2 after 1,008 blocks and v2 activates 1,008 blocks later", () => {
  const nodeLedger = makeNodeLedger("regtest", 10);
  const first = 100;
  const H = first + 2_016;
  for (let index = 0; index < 9; index += 1) signal(nodeLedger, index, first, { V: 2, H, rule_hash: V2_RULE_HASH });
  const proposal = nodeLedger.upgradeVoting.proposals[0];
  freshDigests(nodeLedger, first + 1_007);
  advanceUpgradeVoting(nodeLedger, first + 1_007);
  assert.equal(proposal.status, "LOCKED_IN");
  assert.equal(proposal.votes.length, 9);
  assert.equal(proposal.requiredVotes, 9);
  assert.equal(activeRuleVersionAt(nodeLedger, H - 1), 1);
  assert.equal(activeRuleVersionAt(nodeLedger, H), 2);

  // 8 of 10 is below 90%: the same proposal fails and v2 never activates.
  const failed = makeNodeLedger("regtest", 10);
  for (let index = 0; index < 8; index += 1) signal(failed, index, first, { V: 2, H, rule_hash: V2_RULE_HASH });
  freshDigests(failed, first + 1_007);
  advanceUpgradeVoting(failed, first + 1_007);
  assert.equal(failed.upgradeVoting.proposals[0].status, "FAILED");
  assert.equal(failed.upgradeRequired, undefined);
  assert.equal(activeRuleVersionAt(failed, H), 1);
});

test("regtest emergency lane: 8 of 10 stakes (75%) lock v2 after 144 blocks; it activates 144 blocks later", () => {
  const nodeLedger = makeNodeLedger("regtest", 10);
  const first = 100;
  const H = first + 288;
  // A normal v2 proposal is signalling when the emergency one locks: it is cancelled.
  signal(nodeLedger, 9, first, { V: 2, H: first + 2_016, rule_hash: V2_RULE_HASH });
  for (let index = 0; index < 8; index += 1) signal(nodeLedger, index, first, { V: 2, H, rule_hash: V2_RULE_HASH });
  const [normal, emergency] = nodeLedger.upgradeVoting.proposals;
  freshDigests(nodeLedger, first + 143);
  advanceUpgradeVoting(nodeLedger, first + 143);
  assert.equal(emergency.channel, "emergency");
  assert.equal(emergency.status, "LOCKED_IN");
  assert.equal(emergency.requiredVotes, 8);
  assert.equal(normal.status, "CANCELLED_BY_EMERGENCY");
  assert.equal(activeRuleVersionAt(nodeLedger, H - 1), 1);
  assert.equal(activeRuleVersionAt(nodeLedger, H), 2);
  advanceUpgradeVoting(nodeLedger, H);
  assert.equal(emergency.status, "ACTIVE");
});

test("a node still running v1 is UPGRADE_REQUIRED, then OUTDATED at H and no longer a valid node", () => {
  // Stakes 0-8 report running_version 2, stake 9 still reports 1.
  const runningVersions = [2, 2, 2, 2, 2, 2, 2, 2, 2, 1];
  const nodeLedger = makeNodeLedger("regtest", 10, { runningVersions });
  const first = 100;
  const H = first + 2_016;
  for (let index = 0; index < 9; index += 1) signal(nodeLedger, index, first, { V: 2, H, rule_hash: V2_RULE_HASH });
  freshDigests(nodeLedger, first + 1_007);
  advanceUpgradeVoting(nodeLedger, first + 1_007);
  assert.deepEqual(nodeLedger.upgradeRequired, { V: 2, H });
  assert.equal(getNodeUpgradeStatus(nodeLedger, H - 1, V1_SOFTWARE), "UPGRADE_REQUIRED");
  assert.equal(getNodeUpgradeStatus(nodeLedger, H, V1_SOFTWARE), "OUTDATED");

  freshDigests(nodeLedger, H - 1);
  assert.equal(getValidMarketNodes(nodeLedger, H - 1).length, 10);
  freshDigests(nodeLedger, H);
  const validAtH = getValidMarketNodes(nodeLedger, H).map((stake) => stake.stakeTxid);
  assert.equal(validAtH.length, 9);
  assert.equal(validAtH.includes(stakeId(9)), false);
});

test("after the signet guardian: fewer than ten valid nodes cannot lock v2, ten nodes with 90% can", () => {
  const soldOut = SIGNET_START + 50;
  const mintContext = { mintStartHeight: SIGNET_START, mintSoldOutHeight: soldOut };
  const first = soldOut + UPGRADE_GUARDIAN_BLOCKS_AFTER_SOLD_OUT + 100;
  const H = first + 2_016;
  const run = (nodeCount, voters) => {
    const nodeLedger = makeNodeLedger("signet", nodeCount, { anchorPk: SIGNET_ANCHOR_PK, startHeight: first });
    for (const index of voters) signal(nodeLedger, index, first, { V: 2, H, rule_hash: V2_RULE_HASH });
    freshDigests(nodeLedger, first + 1_007);
    advanceUpgradeVoting(nodeLedger, first + 1_007, mintContext);
    return nodeLedger;
  };
  const nine = run(9, [0, 1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(nine.upgradeVoting.proposals[0].status, "FAILED");
  assert.equal(activeRuleVersionAt(nine, H), 1);
  const ten = run(10, [0, 1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(ten.upgradeVoting.proposals[0].status, "LOCKED_IN");
  assert.equal(ten.upgradeVoting.proposals[0].requiredVotes, 9);
  assert.equal(activeRuleVersionAt(ten, H), 2);
  // The anchor alone has no privilege any more.
  assert.equal(run(10, [0]).upgradeVoting.proposals[0].status, "FAILED");
});

test("a v2 signal with another rule hash locks in as a different rule set: this release becomes OUTDATED", () => {
  const nodeLedger = makeNodeLedger("regtest", 10);
  const first = 100;
  const H = first + 2_016;
  const otherHash = "ab".repeat(32);
  for (let index = 0; index < 9; index += 1) signal(nodeLedger, index, first, { V: 2, H, rule_hash: otherHash });
  freshDigests(nodeLedger, first + 1_007);
  advanceUpgradeVoting(nodeLedger, first + 1_007);
  assert.equal(nodeLedger.upgradeVoting.proposals[0].status, "LOCKED_IN");
  assert.equal(activeRuleVersionAt(nodeLedger, H), 1);
  assert.equal(getNodeUpgradeStatus(nodeLedger, H - 1), "UPGRADE_REQUIRED");
  assert.equal(getNodeUpgradeStatus(nodeLedger, H), "OUTDATED");
});

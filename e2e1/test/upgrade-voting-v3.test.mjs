// Rule version 3 (docs/rules/zsat-rules-v3.md): the opening checks of an upgrade proposal. The three attacks of Fable
// review round 1, finding 2 (burn a (V, rule_hash) through a failing proposal, open from an unstaked stake, fill a lane
// so the anchor cannot propose) are replayed through the real voting code on signet with its guardian period: once on
// a chain where version 2 is active (unchanged behaviour) and once where version 3 is active.
import test from "node:test";
import assert from "node:assert/strict";
import {
  NETWORK_MINT_PARAMETERS,
  NETWORK_UPGRADE_PARAMETERS,
  UPGRADE_GUARDIAN_MAX_BLOCKS_FROM_START,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { implementedUpgradeRuleHash } from "../../packages/zsat-core/src/params/upgrade-rule-hashes.mjs";
import { activeRuleVersionAt, getNodeUpgradeStatus } from "../../packages/zsat-core/src/state/upgrade-enforcement.mjs";
import {
  PROPOSAL_OPENING_RULE_VERSION,
  advanceUpgradeVoting,
  createUpgradeVotingState,
  isGuardianAnchorStake,
  observeUpgradeDigest,
} from "../../packages/zsat-core/src/state/upgrade-voting.mjs";
import { ruleVersionsFor } from "../../packages/zsat-core/src/params/rule-versions.mjs";

const RULE_VERSIONS = ruleVersionsFor("regtest");

const V2_HASH = implementedUpgradeRuleHash(2);
const V3_HASH = implementedUpgradeRuleHash(3);
// The next upgrade the attacks target: any (V, rule_hash) above the active version.
const X = "44".repeat(32);
const START = NETWORK_MINT_PARAMETERS.signet.mintStartHeight;
const ANCHOR = NETWORK_UPGRADE_PARAMETERS.signet.anchorNodeSignPkHex;
const GUARDIAN = { network: "signet", mintStartHeight: START, mintSoldOutHeight: null };
// A mint start so early that every height used here is after the guardian period's hard cap.
const AFTER_GUARDIAN = {
  network: "signet",
  mintStartHeight: START - UPGRADE_GUARDIAN_MAX_BLOCKS_FROM_START - 20_000,
  mintSoldOutHeight: null,
};
const V2_SOFTWARE = { maxSupportedVersion: 2, ruleHashes: new Map([[2, V2_HASH]]) };
const id = (index) => index.toString(16).padStart(64, "0");
const ANCHOR_ID = id(0);

function ledgerWith(stakeCount) {
  const stakes = new Map();
  for (let index = 0; index < stakeCount; index += 1) {
    stakes.set(id(index), {
      stakeTxid: id(index),
      nodeSignPk: index === 0 ? ANCHOR : (index + 1).toString(16).padStart(64, "f"),
      stakedAtHeight: START,
      unstakeRequestedHeight: null,
      unstakeCompleted: false,
      runningVersion: 3,
    });
  }
  return {
    stakes,
    params: { digestIntervalBlocks: 144 },
    digests: [...stakes.keys()].map((stakeTxid) => ({ stakeTxid, height: START })),
    deviantStakeTxids: [],
    firstDigestDivergence: null,
    marketOpenedAtHeight: null,
    marketCandidateSinceHeight: null,
    ruleVersions: RULE_VERSIONS,
    upgradeVoting: createUpgradeVotingState(),
    network: "signet",
  };
}

const signal = (V, H, rule_hash) => ({ V, H, rule_hash });
const observe = (ledger, index, height, digestSignal, context = GUARDIAN) =>
  observeUpgradeDigest(ledger, { stakeTxid: id(index), height, signal: digestSignal }, context);
function advance(ledger, from, to, context = GUARDIAN) {
  for (let height = from; height <= to; height += 1) advanceUpgradeVoting(ledger, height, context);
}
const proposals = (ledger) => ledger.upgradeVoting.proposals;
const find = (ledger, V, H) => proposals(ledger).find((p) => p.version === V && p.activationHeight === H) ?? null;

// The anchor proposes version 2 in the emergency lane and, in the block where version 2 activates, version 3 in `lane`.
// Returns the ledger once version 3 is active (or only version 2 when `withV3` is false) and the next free height.
function activatedLedger({ stakeCount = 10, withV3 = true, v3Lane = "emergency" } = {}) {
  const ledger = ledgerWith(stakeCount);
  const h = START + 200;
  const H2 = h + 288;
  observe(ledger, 0, h, signal(2, H2, V2_HASH));
  advance(ledger, h, H2 - 1);
  assert.equal(activeRuleVersionAt(ledger, H2), 2);
  if (!withV3) {
    advance(ledger, H2, H2);
    return { ledger, height: H2 + 1 };
  }
  const H3 = v3Lane === "emergency" ? H2 + 288 : H2 + 2_016 + 50;
  const windowEnd = H2 + (v3Lane === "emergency" ? 143 : 1_007);
  observe(ledger, 0, H2, signal(3, H3, V3_HASH));
  advance(ledger, H2, H3);
  const v3 = find(ledger, 3, H3);
  assert.equal(v3.channel, v3Lane);
  assert.equal(v3.closedHeight, windowEnd);
  assert.equal(v3.status, "ACTIVE");
  assert.equal(activeRuleVersionAt(ledger, H3 - 1), 2);
  assert.equal(activeRuleVersionAt(ledger, H3), PROPOSAL_OPENING_RULE_VERSION);
  return { ledger, height: H3 + 1 };
}

test("the anchor proposes version 3 in either lane in the block where version 2 activates", () => {
  for (const lane of ["emergency", "normal"]) {
    const { ledger } = activatedLedger({ v3Lane: lane });
    assert.deepEqual(
      proposals(ledger).map((p) => [p.version, p.channel, p.status, p.votes]),
      [
        [2, "emergency", "ACTIVE", [ANCHOR_ID]],
        [3, lane, "ACTIVE", [ANCHOR_ID]],
      ],
    );
    assert.equal(ledger.upgradeRequired.V, 3);
    assert.equal(ledger.upgradeVoting.failureCooldowns.length, 0);
  }
});

test("two locked versions: v2 ACTIVE then v3 LOCKED, and v2 normal with v3 emergency locked at once (F1)", () => {
  // v2 is active and v3 has locked in: the rooted record names v3; v2 software must upgrade, v3 software is current.
  const ledger = ledgerWith(2);
  const h = START + 200;
  const H2 = h + 288;
  observe(ledger, 0, h, signal(2, H2, V2_HASH));
  advance(ledger, h, H2);
  const H3 = H2 + 2_016 + 50;
  observe(ledger, 0, H2 + 5, signal(3, H3, V3_HASH));
  advance(ledger, H2 + 1, H2 + 5 + 1_007);
  assert.equal(find(ledger, 3, H3).status, "LOCKED_IN");
  assert.deepEqual(ledger.upgradeRequired, { V: 3, H: H3 });
  assert.equal(ledger.upgradeStatus, "UPGRADE_REQUIRED");
  assert.equal(getNodeUpgradeStatus(ledger, H3 - 1), "CURRENT");
  assert.equal(getNodeUpgradeStatus(ledger, H3 - 1, V2_SOFTWARE), "UPGRADE_REQUIRED");
  assert.equal(getNodeUpgradeStatus(ledger, H3, V2_SOFTWARE), "OUTDATED");
  assert.equal(activeRuleVersionAt(ledger, H3 - 1), 2);
  assert.equal(activeRuleVersionAt(ledger, H3), 3);
  assert.equal(activeRuleVersionAt(ledger, H3, V2_SOFTWARE), 2);

  // F1: v2 normal locks first, then v3 emergency locks with an earlier H; before any H the earliest H is recorded.
  const both = ledgerWith(2);
  const H2n = h + 2_016 + 3_000;
  observe(both, 0, h, signal(2, H2n, V2_HASH));
  advance(both, h, h + 1_007);
  const g = h + 1_100;
  const H3e = g + 288;
  observe(both, 0, g, signal(3, H3e, V3_HASH));
  advance(both, h + 1_008, g + 143);
  assert.deepEqual(
    proposals(both).map((p) => [p.version, p.channel, p.status]),
    [
      [2, "normal", "LOCKED_IN"],
      [3, "emergency", "LOCKED_IN"],
    ],
  );
  assert.deepEqual(both.upgradeRequired, { V: 3, H: H3e });
  advance(both, g + 144, H2n);
  assert.deepEqual(both.upgradeRequired, { V: 3, H: H3e });
  // v3 software runs version 3 from H3 and stays there at H2; v2 software runs version 1 until it is OUTDATED at H3.
  assert.equal(activeRuleVersionAt(both, H3e - 1), 1);
  assert.equal(activeRuleVersionAt(both, H3e), 3);
  assert.equal(activeRuleVersionAt(both, H2n), 3);
  assert.equal(activeRuleVersionAt(both, H3e, V2_SOFTWARE), 1);
  assert.equal(activeRuleVersionAt(both, H2n, V2_SOFTWARE), 2);
  assert.equal(getNodeUpgradeStatus(both, H3e, V2_SOFTWARE), "OUTDATED");
  assert.equal(getNodeUpgradeStatus(both, H3e), "CURRENT");
});

// Attack 1 (burn): a non-anchor stake opens an emergency proposal for (4, X) that fails; the anchor then proposes the
// same (V, rule_hash) with another H.
function burnAttack(withV3) {
  const { ledger, height: h } = activatedLedger({ withV3 });
  observe(ledger, 1, h, signal(4, h + 288, X));
  advance(ledger, h, h + 143);
  assert.equal(find(ledger, 4, h + 288).status, "FAILED");
  const cooldowns = ledger.upgradeVoting.failureCooldowns.map((record) => [record.stakeTxid, record.channel]);
  const h2 = h + 200;
  const H = h2 + 2_016 + 50;
  observe(ledger, 0, h2, signal(4, H, X));
  advance(ledger, h2, h2 + 1_007);
  return { ledger, H, cooldowns };
}

test("attack 1, burn: under version 2 the failed (V, rule_hash) can never be proposed again", () => {
  const { ledger, H } = burnAttack(false);
  assert.equal(find(ledger, 4, H), null);
  assert.equal(proposals(ledger).filter((p) => p.version === 4).length, 1);
  assert.equal(ledger.upgradeRequired.V, 2);
});

test("attack 1, burn: under version 3 the anchor proposes the same (V, rule_hash) with another H and it locks", () => {
  const { ledger, H, cooldowns } = burnAttack(true);
  assert.equal(find(ledger, 4, H).status, "LOCKED_IN");
  assert.deepEqual(find(ledger, 4, H).votes, [ANCHOR_ID]);
  assert.deepEqual(ledger.upgradeRequired, { V: 4, H });
  // The attacker's failure still starts its own emergency cooldown.
  assert.deepEqual(cooldowns, [[id(1), "emergency"]]);
});

test("attack 1, burn: under version 3 the exact failed (V, H, rule_hash) stays blocked in either lane", () => {
  const { ledger, height: h } = activatedLedger();
  const Hx = h + 5_000;
  observe(ledger, 1, h, signal(4, Hx, X));
  advance(ledger, h, h + 1_007);
  assert.equal(find(ledger, 4, Hx).status, "FAILED");
  observe(ledger, 0, h + 1_100, signal(4, Hx, X));
  assert.equal(proposals(ledger).filter((p) => p.version === 4).length, 1);
  observe(ledger, 0, h + 1_101, signal(4, Hx + 1, X));
  assert.equal(find(ledger, 4, Hx + 1).status, "DEFINED");
  // Under version 2 the same (V, H + 1, rule_hash) is refused because of the failed (V, rule_hash).
  const { ledger: v2, height: g } = activatedLedger({ withV3: false });
  observe(v2, 1, g, signal(4, g + 5_000, X));
  advance(v2, g, g + 1_007);
  observe(v2, 0, g + 1_101, signal(4, g + 5_001, X));
  assert.equal(find(v2, 4, g + 5_001), null);
});

// Attack 2 (unstaked proposer): an unstaking stake and a fully unstaked stake open proposals for (4, X).
function unstakedAttack(withV3) {
  const { ledger, height: h } = activatedLedger({ withV3 });
  ledger.stakes.get(id(2)).unstakeRequestedHeight = h - 10;
  ledger.stakes.get(id(3)).unstakeRequestedHeight = h - 3_000;
  ledger.stakes.get(id(3)).unstakeCompleted = true;
  observe(ledger, 2, h, signal(4, h + 288, X));
  observe(ledger, 3, h, signal(4, h + 5_000, X));
  return { ledger, h };
}

test("attack 2, unstaked proposer: under version 2 it opens proposals that burn the upgrade", () => {
  const { ledger, h } = unstakedAttack(false);
  assert.deepEqual(
    proposals(ledger)
      .filter((p) => p.version === 4)
      .map((p) => [p.proposerStakeTxid, p.channel]),
    [
      [id(2), "emergency"],
      [id(3), "normal"],
    ],
  );
  advance(ledger, h, h + 1_007);
  observe(ledger, 0, h + 1_100, signal(4, h + 1_100 + 2_100, X));
  assert.equal(find(ledger, 4, h + 1_100 + 2_100), null);
});

test("attack 2, unstaked proposer: under version 3 it opens nothing, can still vote, and the anchor proposes", () => {
  const { ledger, h } = unstakedAttack(true);
  assert.equal(proposals(ledger).filter((p) => p.version === 4).length, 0);
  assert.equal(ledger.upgradeVoting.latestSignals.length, 0);
  // An active stake opens (4, X); the unstaking stake's later signal for it is recorded as a vote.
  observe(ledger, 1, h + 1, signal(4, h + 1 + 288, X));
  observe(ledger, 2, h + 2, signal(4, h + 1 + 288, X));
  assert.deepEqual(
    find(ledger, 4, h + 289).latestSignals.map((vote) => vote.stakeTxid),
    [id(1), id(2)],
  );
  observe(ledger, 0, h + 3, signal(4, h + 3 + 2_100, X));
  advance(ledger, h, h + 3 + 1_007);
  assert.equal(find(ledger, 4, h + 3 + 2_100).status, "LOCKED_IN");
  // A stake staked after the DIGEST height is not active either.
  const later = activatedLedger();
  later.ledger.stakes.get(id(4)).stakedAtHeight = later.height + 1;
  observe(later.ledger, 4, later.height, signal(4, later.height + 288, X));
  assert.equal(proposals(later.ledger).filter((p) => p.version === 4).length, 0);
});

// Attack 3 (lane-cap flood): eight non-anchor stakes fill the normal lane with far H values, then the anchor signals.
function floodAttack(withV3, context = GUARDIAN) {
  const { ledger, height: h } = activatedLedger({ withV3 });
  for (let index = 1; index <= 8; index += 1) observe(ledger, index, h, signal(4, 4_000_000_000 - index, X), context);
  observe(ledger, 9, h, signal(4, 4_000_000_000 - 9, X), context);
  observe(ledger, 0, h + 1, signal(4, h + 3_000, X), context);
  return { ledger, h };
}

test("attack 3, lane flood: under version 2 the full lane keeps the anchor from proposing", () => {
  const { ledger, h } = floodAttack(false);
  assert.equal(proposals(ledger).filter((p) => p.version === 4 && p.status === "DEFINED").length, 8);
  assert.equal(find(ledger, 4, h + 3_000), null);
});

test("attack 3, lane flood: under version 3 the anchor opens a ninth proposal during the guardian period", () => {
  const { ledger, h } = floodAttack(true);
  const open = proposals(ledger).filter((p) => p.version === 4);
  // The ninth non-anchor stake is still held to the cap; the anchor is not.
  assert.equal(open.length, 9);
  assert.equal(find(ledger, 4, 4_000_000_000 - 9), null);
  assert.equal(find(ledger, 4, h + 3_000).proposerStakeTxid, ANCHOR_ID);
  // A second anchor proposal in the same lane is still refused (one per proposer and lane).
  observe(ledger, 0, h + 2, signal(4, h + 3_001, X));
  assert.equal(find(ledger, 4, h + 3_001), null);
  observe(ledger, 0, h + 3, signal(4, h + 3_000, X));
  advance(ledger, h, h + 1 + 1_007);
  assert.equal(find(ledger, 4, h + 3_000).status, "LOCKED_IN");
  // The flood proposals end FAILED at their own window end; under version 3 that blocks only their own far H values.
  assert.equal(proposals(ledger).filter((p) => p.version === 4 && p.status === "FAILED").length, 8);
});

test("attack 3, lane flood: the exemption covers one proposal per lane, whatever the anchor-key stakes", () => {
  const { ledger, h } = floodAttack(true);
  // A second stake registered with the anchor key (the guardian rule treats it as the anchor too).
  ledger.stakes.get(id(9)).nodeSignPk = ANCHOR;
  observe(ledger, 9, h + 2, signal(4, h + 3_005, X));
  assert.equal(find(ledger, 4, h + 3_005), null);
  // In the emergency lane, where no anchor-key proposal is signalling yet, it is not limited by this rule.
  observe(ledger, 9, h + 3, signal(4, h + 3 + 288, X));
  assert.equal(find(ledger, 4, h + 3 + 288).proposerStakeTxid, id(9));
});

test("v3 exemption: the anchor still has at most one signalling proposal in a lane that is not full", () => {
  const { ledger, height: h } = activatedLedger();
  observe(ledger, 0, h, signal(4, h + 2_100, X));
  assert.equal(find(ledger, 4, h + 2_100).proposerStakeTxid, ANCHOR_ID);
  // The lane holds one proposal, far from full: a second one by the same anchor stake is refused.
  observe(ledger, 0, h + 1, signal(4, h + 2_200, X));
  assert.equal(find(ledger, 4, h + 2_200), null);
  assert.equal(proposals(ledger).filter((p) => p.version === 4).length, 1);
});

test("v3 exemption: it returns once the anchor's earlier proposal in the lane is decided", () => {
  const NO_SIGNAL = signal(0, 0, "00".repeat(32));
  const { ledger, height: h } = activatedLedger();
  // The anchor opens a normal proposal and withdraws its vote, so the proposal fails at the window end.
  observe(ledger, 0, h, signal(4, h + 2_100, X));
  observe(ledger, 0, h + 1, NO_SIGNAL);
  advance(ledger, h, h + 1_007);
  assert.equal(find(ledger, 4, h + 2_100).status, "FAILED");
  // Eight other stakes fill the normal lane after that.
  const fill = h + 1_500;
  for (let index = 1; index <= 8; index += 1) observe(ledger, index, fill, signal(4, 4_000_000_000 - index, X));
  advance(ledger, h + 1_008, h + 1_007 + 1_008);
  // Once its cooldown ended, the anchor opens into the full lane again: its decided proposal does not count.
  const reopen = h + 1_007 + 1_008;
  observe(ledger, 0, reopen, signal(4, reopen + 2_100, X));
  assert.equal(find(ledger, 4, reopen + 2_100).proposerStakeTxid, ANCHOR_ID);
  const signalling = proposals(ledger).filter((p) => p.version === 4 && ["DEFINED", "SIGNALING"].includes(p.status));
  assert.equal(signalling.length, 9);
});

test("attack 3, lane flood: after the guardian period the cap applies to the anchor under version 3 too", () => {
  const { ledger, h } = floodAttack(true, AFTER_GUARDIAN);
  assert.equal(find(ledger, 4, h + 3_000), null);
  assert.equal(isGuardianAnchorStake(ledger, ledger.stakes.get(ANCHOR_ID), h, AFTER_GUARDIAN), false);
  assert.equal(isGuardianAnchorStake(ledger, ledger.stakes.get(ANCHOR_ID), h, GUARDIAN), true);
  assert.equal(isGuardianAnchorStake(ledger, ledger.stakes.get(id(1)), h, GUARDIAN), false);
  const regtest = { ...ledger, network: "regtest" };
  assert.equal(
    isGuardianAnchorStake(regtest, ledger.stakes.get(ANCHOR_ID), h, { ...GUARDIAN, network: "regtest" }),
    false,
  );
});

test("v3: a failed normal (V, H, rule_hash) also blocks an emergency DIGEST for the same triple at H - 288", () => {
  const { ledger, height: h } = activatedLedger();
  const Hx = h + 3_000;
  observe(ledger, 1, h, signal(4, Hx, X));
  advance(ledger, h, h + 1_007);
  assert.equal(find(ledger, 4, Hx).status, "FAILED");
  // At Hx - 288 the same (4, Hx, X) classifies as emergency; the failed normal triple refuses it across lanes.
  advance(ledger, h + 1_008, Hx - 289);
  observe(ledger, 2, Hx - 288, signal(4, Hx, X));
  assert.equal(proposals(ledger).filter((p) => p.version === 4).length, 1);
  // The emergency (4, Hx + 1, X) at Hx - 287 is another triple and opens.
  observe(ledger, 3, Hx - 287, signal(4, Hx + 1, X));
  assert.equal(find(ledger, 4, Hx + 1).channel, "emergency");
});

test("v3: a proposer's failure cooldown still applies in its lane, and only there", () => {
  const { ledger, height: h } = activatedLedger();
  observe(ledger, 1, h, signal(4, h + 288, X));
  advance(ledger, h, h + 143);
  const failedAt = h + 143;
  assert.equal(find(ledger, 4, h + 288).status, "FAILED");
  // Within the emergency cooldown stake 1 cannot open another emergency proposal (another H), only a normal one.
  observe(ledger, 1, failedAt + 10, signal(4, failedAt + 10 + 288, X));
  assert.equal(find(ledger, 4, failedAt + 10 + 288), null);
  observe(ledger, 1, failedAt + 11, signal(4, failedAt + 11 + 2_100, X));
  assert.equal(find(ledger, 4, failedAt + 11 + 2_100).channel, "normal");
  // From failedAt + 1,008 the emergency lane is open to it again.
  advance(ledger, failedAt + 1, failedAt + 1_008);
  const reopen = failedAt + 1_008;
  observe(ledger, 1, reopen, signal(4, reopen + 288, X));
  assert.equal(find(ledger, 4, reopen + 288).proposerStakeTxid, id(1));
});

test("rule 2 follows chain order: an UNSTAKE before the DIGEST blocks the opening, one after it does not", () => {
  // Replay sets unstakeRequestedHeight when it processes the UNSTAKE, so its position relative to the DIGEST is the
  // chain order within the block.
  const after = activatedLedger();
  observe(after.ledger, 5, after.height, signal(4, after.height + 288, X));
  after.ledger.stakes.get(id(5)).unstakeRequestedHeight = after.height;
  assert.equal(find(after.ledger, 4, after.height + 288).proposerStakeTxid, id(5));
  const before = activatedLedger();
  before.ledger.stakes.get(id(5)).unstakeRequestedHeight = before.height;
  observe(before.ledger, 5, before.height, signal(4, before.height + 288, X));
  assert.equal(find(before.ledger, 4, before.height + 288), null);
});

test("v3: a missing guardian context fails before the ledger changes, so the previous vote stays", () => {
  const { ledger, height: h } = activatedLedger();
  observe(ledger, 0, h, signal(4, h + 288, X));
  const before = JSON.stringify(ledger.upgradeVoting.latestSignals);
  assert.throws(
    () => observeUpgradeDigest(ledger, { stakeTxid: ANCHOR_ID, height: h + 1, signal: signal(4, h + 1 + 288, X) }),
    { code: "UPGRADE_GUARDIAN_CONTEXT_REQUIRED" },
  );
  assert.equal(JSON.stringify(ledger.upgradeVoting.latestSignals), before);
  assert.equal(proposals(ledger).filter((p) => p.version === 4).length, 1);
});

test("the version 3 opening checks apply from the block at H on, not before", () => {
  // At H3 - 1 the version 2 checks apply: an unstaking stake still opens (and the proposal would burn the tuple).
  const ledger = activatedLedger({ withV3: true }).ledger;
  const H = START + 200 + 288 + 288;
  assert.equal(activeRuleVersionAt(ledger, H - 1), 2);
  ledger.stakes.get(id(5)).unstakeRequestedHeight = START + 10;
  observe(ledger, 5, H - 1, signal(4, H - 1 + 288, X));
  assert.notEqual(find(ledger, 4, H - 1 + 288), null);
  ledger.stakes.get(id(6)).unstakeRequestedHeight = START + 10;
  observe(ledger, 6, H, signal(4, H + 288, X));
  assert.equal(find(ledger, 4, H + 288), null);
});

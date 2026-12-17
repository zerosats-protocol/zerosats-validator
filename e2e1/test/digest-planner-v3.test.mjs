// The DIGEST signal planner under rule version 3 (docs/rules/zsat-rules-v3.md): a failed proposal no longer stops the
// node, the chosen H avoids failed (V, H, rule_hash) triples, and the anchor ignores a full lane during the guardian
// period. The rules protect the upgrade after version 3, so these plans signal a version 4 with a test hash on a chain
// where version 3 is active; on a chain where only version 2 is active the planner behaves as before.
import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_CONSECUTIVE_OWN_FAILED_PROPOSALS,
  createDigestAutomation,
  nextPersistedUpgradeSignal,
  parseUpgradeSignalSetting,
  planUpgradeSignal,
} from "../node-api/digest-automation.mjs";
import {
  EMERGENCY_PROPOSAL_FAILURE_COOLDOWN_BLOCKS,
  NETWORK_MINT_PARAMETERS,
  NETWORK_UPGRADE_PARAMETERS,
  UPGRADE_GUARDIAN_MAX_BLOCKS_FROM_START,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { implementedUpgradeRuleHash } from "../../packages/zsat-core/src/params/upgrade-rule-hashes.mjs";
import { activeRuleVersionAt } from "../../packages/zsat-core/src/state/upgrade-enforcement.mjs";
import {
  advanceUpgradeVoting,
  createUpgradeVotingState,
  observeUpgradeDigest,
} from "../../packages/zsat-core/src/state/upgrade-voting.mjs";
import { ruleVersionsFor } from "../../packages/zsat-core/src/params/rule-versions.mjs";

const RULE_VERSIONS = ruleVersionsFor("regtest");

const V2_HASH = implementedUpgradeRuleHash(2);
const V3_HASH = implementedUpgradeRuleHash(3);
const X = "44".repeat(32);
const START = NETWORK_MINT_PARAMETERS.signet.mintStartHeight;
const ANCHOR = NETWORK_UPGRADE_PARAMETERS.signet.anchorNodeSignPkHex;
const GUARDIAN = { network: "signet", mintStartHeight: START, mintSoldOutHeight: null };
const AFTER_GUARDIAN = {
  network: "signet",
  mintStartHeight: START - UPGRADE_GUARDIAN_MAX_BLOCKS_FROM_START - 20_000,
  mintSoldOutHeight: null,
};
const id = (index) => index.toString(16).padStart(64, "0");
const normal4 = { lane: "normal", V: 4, ruleHash: X };
const emergency4 = { lane: "emergency", V: 4, ruleHash: X };
// The next version after the active one: 3 on a chain where only version 2 is active, 4 once version 3 is. A setting
// for V waits until V - 1 is LOCKED_IN or ACTIVE, so each chain's attack targets its own next version.
const nextVersion = (withV3) => (withV3 ? 4 : 3);
const settingFor = (lane, withV3) => ({ lane, V: nextVersion(withV3), ruleHash: X });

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
    latestDigestHeightByStakeTxid: new Map(),
    deviantStakeTxids: [],
    firstDigestDivergence: null,
    marketOpenedAtHeight: null,
    marketCandidateSinceHeight: null,
    ruleVersions: RULE_VERSIONS,
    upgradeVoting: createUpgradeVotingState(),
    network: "signet",
  };
}
const observe = (ledger, index, height, signal) =>
  observeUpgradeDigest(ledger, { stakeTxid: id(index), height, signal }, GUARDIAN);
function advance(ledger, from, to) {
  for (let height = from; height <= to; height += 1) advanceUpgradeVoting(ledger, height, GUARDIAN);
}

// Version 2 active (and version 3 too when `withV3`), both proposed by the anchor; returns the next free height.
function activated(withV3, stakeCount = 10) {
  const ledger = ledgerWith(stakeCount);
  const h = START + 200;
  observe(ledger, 0, h, { V: 2, H: h + 288, rule_hash: V2_HASH });
  advance(ledger, h, h + 288);
  if (!withV3) return { ledger, height: h + 289 };
  const g = h + 288;
  observe(ledger, 0, g, { V: 3, H: g + 288, rule_hash: V3_HASH });
  advance(ledger, g + 1, g + 288);
  assert.equal(activeRuleVersionAt(ledger, g + 288), 3);
  return { ledger, height: g + 289 };
}

// A foreign emergency proposal for (4, X) opened at `height` and failed 144 blocks later.
function withForeignFailure(withV3) {
  const { ledger, height } = activated(withV3);
  observe(ledger, 1, height, { V: nextVersion(withV3), H: height + 288, rule_hash: X });
  advance(ledger, height, height + 143);
  return { ledger, height: height + 150, failedH: height + 288 };
}

test("a foreign failed proposal stops the planner under version 2 but not under version 3", () => {
  const v2 = withForeignFailure(false);
  const stopped = planUpgradeSignal({
    setting: settingFor("normal", false),
    nodeLedger: v2.ledger,
    height: v2.height,
    ownStakeTxid: id(0),
  });
  assert.equal(stopped.state, "stopped");
  assert.match(stopped.reason, /can no longer be proposed/);

  const v3 = withForeignFailure(true);
  for (const setting of [normal4, emergency4]) {
    const plan = planUpgradeSignal({ setting, nodeLedger: v3.ledger, height: v3.height, ownStakeTxid: id(0) });
    assert.equal(plan.state, "opening");
    assert.equal(plan.sendNow, true);
    assert.notEqual(plan.H, v3.failedH);
  }
  // The plan opens a proposal that the anchor's vote locks.
  const plan = planUpgradeSignal({ setting: normal4, nodeLedger: v3.ledger, height: v3.height, ownStakeTxid: id(0) });
  observe(v3.ledger, 0, v3.height + 1, plan.signal);
  advance(v3.ledger, v3.height + 1, v3.height + 1 + 1_007);
  assert.deepEqual(v3.ledger.upgradeRequired, { V: 4, H: plan.H });
});

test("under version 3 the normal H skips failed heights and a persisted H that failed", () => {
  const { ledger, height } = activated(true);
  const base = planUpgradeSignal({ setting: normal4, nodeLedger: ledger, height: height + 1_100, ownStakeTxid: id(0) });
  // Another stake burns exactly the H the planner would choose, and the next one, in the normal lane.
  for (const [index, H] of [
    [1, base.H],
    [2, base.H + 1],
  ]) {
    observe(ledger, index, height, { V: 4, H, rule_hash: X });
  }
  advance(ledger, height, height + 1_007);
  const plan = planUpgradeSignal({ setting: normal4, nodeLedger: ledger, height: height + 1_100, ownStakeTxid: id(0) });
  assert.equal(plan.state, "opening");
  assert.equal(plan.H, base.H + 2);
  // A persisted H that has since failed is not reused.
  const persisted = { lane: "normal", V: 4, ruleHash: X, H: base.H, sentHeight: height + 1_050, retries: 0 };
  const again = planUpgradeSignal({
    setting: normal4,
    nodeLedger: ledger,
    height: height + 1_100,
    ownStakeTxid: id(0),
    persisted,
    acceptedHeight: height + 1_000,
  });
  assert.equal(again.H, base.H + 2);
});

test("under version 3 an emergency H that already failed waits a block instead of sending", () => {
  const { ledger, height } = activated(true);
  const tip = height + 2_000;
  const burnedH = tip + 1 + 288;
  // A normal proposal with that exact H, opened long before and failed.
  observe(ledger, 1, height, { V: 4, H: burnedH, rule_hash: X });
  advance(ledger, height, height + 1_007);
  assert.equal(ledger.upgradeVoting.proposals.find((p) => p.activationHeight === burnedH).status, "FAILED");
  const blocked = planUpgradeSignal({ setting: emergency4, nodeLedger: ledger, height: tip, ownStakeTxid: id(0) });
  assert.equal(blocked.state, "blocked");
  assert.equal(blocked.sendNow, false);
  assert.match(blocked.reason, /already FAILED/);
  const next = planUpgradeSignal({ setting: emergency4, nodeLedger: ledger, height: tip + 1, ownStakeTxid: id(0) });
  assert.equal(next.state, "opening");
  assert.equal(next.H, burnedH + 1);
});

test("the node's own failed proposal: stopped under version 2; cooldown, then a new H under version 3", () => {
  for (const withV3 of [false, true]) {
    const { ledger, height } = activated(withV3);
    // Stake 1 opens its own emergency proposal; the anchor does not vote, so it fails.
    observe(ledger, 1, height, { V: nextVersion(withV3), H: height + 288, rule_hash: X });
    advance(ledger, height, height + 143);
    const failedAt = height + 143;
    const during = planUpgradeSignal({
      setting: settingFor("emergency", withV3),
      nodeLedger: ledger,
      height: failedAt + 10,
      ownStakeTxid: id(1),
    });
    if (!withV3) {
      assert.equal(during.state, "stopped");
      continue;
    }
    assert.equal(during.state, "blocked");
    assert.match(during.reason, /cooldown/);
    advance(ledger, failedAt + 1, failedAt + EMERGENCY_PROPOSAL_FAILURE_COOLDOWN_BLOCKS);
    const after = planUpgradeSignal({
      setting: emergency4,
      nodeLedger: ledger,
      height: failedAt + EMERGENCY_PROPOSAL_FAILURE_COOLDOWN_BLOCKS,
      ownStakeTxid: id(1),
    });
    assert.equal(after.state, "opening");
    assert.notEqual(after.H, height + 288);
  }
});

// Eight non-anchor stakes fill the normal lane with far H values.
function flooded(withV3) {
  const { ledger, height } = activated(withV3);
  for (let index = 1; index <= 8; index += 1)
    observe(ledger, index, height, { V: nextVersion(withV3), H: 4_000_000_000 - index, rule_hash: X });
  return { ledger, height: height + 1, setting: settingFor("normal", withV3) };
}

test("a full lane blocks the anchor under v2 and after the guardian period, not inside it under v3", () => {
  const plan = ({ ledger, height, setting }, ownStakeTxid, mintContext) =>
    planUpgradeSignal({ setting, nodeLedger: ledger, height, ownStakeTxid, mintContext });
  const v2 = flooded(false);
  assert.equal(plan(v2, id(0), GUARDIAN).state, "blocked");
  const v3 = flooded(true);
  const anchor = plan(v3, id(0), GUARDIAN);
  assert.equal(anchor.state, "opening");
  assert.match(anchor.reason, /ignoring/);
  assert.equal(plan(v3, id(9), GUARDIAN).state, "blocked");
  // Once a stake with the anchor key has a signalling proposal in the lane (here with a far H, so it is not followed),
  // another anchor-key stake is held to the cap.
  const second = flooded(true);
  observe(second.ledger, 0, second.height, { V: 4, H: 4_000_000_000 - 100, rule_hash: X });
  assert.equal(second.ledger.upgradeVoting.proposals.filter((p) => p.version === 4).length, 9);
  second.ledger.stakes.get(id(9)).nodeSignPk = ANCHOR;
  assert.equal(plan({ ...second, height: second.height + 1 }, id(9), GUARDIAN).state, "blocked");
  assert.equal(plan(v3, id(0), AFTER_GUARDIAN).state, "blocked");
  // Without a guardian context the anchor is treated like any stake.
  assert.equal(plan(v3, id(0), null).state, "blocked");
  // The anchor's plan opens its proposal in consensus.
  observe(v3.ledger, 0, v3.height + 1, anchor.signal);
  assert.equal(v3.ledger.upgradeVoting.proposals.filter((p) => p.version === 4).length, 9);
});

test("the automation passes the guardian context: the anchor's DIGEST goes out into a full lane", async () => {
  const { ledger, height } = flooded(true);
  ledger.latestDigestHeightByStakeTxid.set(id(0), height - 10);
  const sent = [];
  const automation = createDigestAutomation({
    secretHex: "01".repeat(32),
    publicKey: ANCHOR,
    follower: {
      height,
      read: async (read) =>
        read({
          height,
          nodeLedger: ledger,
          ledger: { mintStartHeight: START, mintCloseHeight: null },
          stateRoot: "22".repeat(32),
          blockRecords: new Map([[height, { hash: "33".repeat(32) }]]),
        }),
    },
    network: "signet",
    genesisHash: "aa".repeat(32),
    getBlockHash: async () => "33".repeat(32),
    buildAndBroadcast: async (args) => {
      sent.push(args);
      return { txid: "ab".repeat(32) };
    },
    upgradeSignalSetting: normal4,
  });
  await automation.poll();
  assert.equal(automation.status.upgradeSignal.state, "opening");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].upgradeSignal.V, 4);
});

// Fable v3 review, item 2: the anchor's own v2 emergency proposal is SIGNALING when its setting switches to v3. Every
// DIGEST replaces the stake's vote, so the planner holds the v2 vote until v2 is decided, then proposes v3.
test("switching the setting to v3 while the node's v2 vote is live holds the vote, and v2 still locks", () => {
  const NO_SIGNAL = { V: 0, H: 0, rule_hash: "00".repeat(32) };
  for (const lane of ["emergency", "normal"]) {
    const ledger = ledgerWith(3);
    const h = START + 100;
    const v2Setting = parseUpgradeSignalSetting(`emergency:2:${V2_HASH}`, RULE_VERSIONS);
    const v3Setting = parseUpgradeSignalSetting(`${lane}:3:${V3_HASH}`, RULE_VERSIONS);
    let persisted = null;
    const states = [];
    for (let x = h; x <= h + 2_400; x += 1) {
      const setting = x < h + 50 ? v2Setting : v3Setting;
      const plan = planUpgradeSignal({ setting, nodeLedger: ledger, height: x - 1, ownStakeTxid: id(0), persisted });
      if (x === h || (x - h) % 120 === 0 || plan.sendNow) {
        if (states.at(-1) !== plan.state) states.push(plan.state);
        if (plan.state === "opening" || plan.state === "unbacked")
          persisted = nextPersistedUpgradeSignal(persisted, plan, x - 1);
        observe(ledger, 0, x, plan.signal ?? NO_SIGNAL);
      }
      advance(ledger, x, x);
    }
    const [v2, v3] = ledger.upgradeVoting.proposals;
    assert.equal(v2.version, 2);
    assert.equal(v2.status, "ACTIVE");
    assert.deepEqual(v2.votes, [id(0)]);
    assert.equal(v3.version, 3);
    assert.equal(v3.channel, lane);
    assert.ok(["LOCKED_IN", "ACTIVE"].includes(v3.status), `${lane}: v3 is ${v3.status}`);
    assert.ok(v3.firstSignalHeight > v2.closedHeight);
    assert.equal(ledger.upgradeVoting.failureCooldowns.length, 0);
    // The v2 opening, the held v2 vote in the regular DIGESTs until v2 locks, then the v3 opening and its votes.
    assert.deepEqual(states.slice(0, 4), ["opening", "holding", "opening", "signaling"]);
  }
});

test("a setting for V waits until V - 1 is LOCKED_IN or ACTIVE, and sends no signal meanwhile", () => {
  const ledger = ledgerWith(3);
  const setting = parseUpgradeSignalSetting(`emergency:3:${V3_HASH}`, RULE_VERSIONS);
  const waiting = planUpgradeSignal({ setting, nodeLedger: ledger, height: START + 100, ownStakeTxid: id(0) });
  assert.equal(waiting.state, "waiting");
  assert.equal(waiting.signal, null);
  assert.equal(waiting.sendNow, false);
  assert.match(waiting.reason, /version 2 is not LOCKED_IN or ACTIVE/);
  // A v2 proposal that is still signalling (another stake's) does not count; a locked one does.
  observe(ledger, 1, START + 100, { V: 2, H: START + 388, rule_hash: V2_HASH });
  assert.equal(
    planUpgradeSignal({ setting, nodeLedger: ledger, height: START + 101, ownStakeTxid: id(0) }).state,
    "waiting",
  );
  observe(ledger, 0, START + 101, { V: 2, H: START + 388, rule_hash: V2_HASH });
  advance(ledger, START + 100, START + 243);
  const plan = planUpgradeSignal({ setting, nodeLedger: ledger, height: START + 244, ownStakeTxid: id(0) });
  assert.equal(plan.state, "opening");
});

test("switching lanes for the same (V, rule_hash) is not held: the live normal-to-emergency switch still opens", () => {
  const ledger = ledgerWith(3);
  const h = START + 100;
  observe(ledger, 0, h, { V: 2, H: h + 2_158, rule_hash: V2_HASH });
  advance(ledger, h, h + 10);
  const plan = planUpgradeSignal({
    setting: parseUpgradeSignalSetting(`emergency:2:${V2_HASH}`, RULE_VERSIONS),
    nodeLedger: ledger,
    height: h + 10,
    ownStakeTxid: id(0),
  });
  assert.equal(plan.state, "opening");
  assert.equal(plan.H, h + 11 + 288);
});

// Fable v3 review, item 7: a non-anchor node keeps a v4 setting during the guardian period, so each of its proposals
// fails (only the anchor decides). Under version 3 it proposes again after each cooldown, then stops after 3 in a row.
test("under version 3 the planner stops after 3 consecutive failed proposals of its own", () => {
  const NO_SIGNAL = { V: 0, H: 0, rule_hash: "00".repeat(32) };
  assert.equal(MAX_CONSECUTIVE_OWN_FAILED_PROPOSALS, 3);
  for (const lane of ["emergency", "normal"]) {
    const { ledger, height: h } = activated(true);
    const setting = { lane, V: 4, ruleHash: X };
    let persisted = null;
    let lastAccepted = null;
    let plan = null;
    for (let x = h; x <= h + 12_000; x += 1) {
      plan = planUpgradeSignal({
        setting,
        nodeLedger: ledger,
        height: x - 1,
        ownStakeTxid: id(1),
        persisted,
        acceptedHeight: lastAccepted,
        mintContext: GUARDIAN,
      });
      if (plan.sendNow || lastAccepted === null || x - 1 - lastAccepted >= 120) {
        if (plan.state === "opening" || plan.state === "unbacked")
          persisted = nextPersistedUpgradeSignal(persisted, plan, x - 1);
        observe(ledger, 1, x, plan.signal ?? NO_SIGNAL);
        lastAccepted = x - 1;
      }
      advance(ledger, x, x);
    }
    const own = ledger.upgradeVoting.proposals.filter((p) => p.version === 4);
    assert.deepEqual(
      own.map((p) => p.status),
      ["FAILED", "FAILED", "FAILED"],
      lane,
    );
    assert.equal(plan.state, "stopped");
    assert.match(plan.reason, /repeated failures/);
    assert.equal(plan.signal, null);
  }
});

// Fable v3 review round 2, N1: v2 FAILED under the version 2 rules, so (2, hash) can never be proposed again and a v3
// setting would wait forever. The planner stops with a clear reason instead of jumping from 1 to 3 on its own.
test("a v3 setting stops when v2 FAILED and can no longer be proposed, and waits while a v2 proposal is live", () => {
  const ledger = ledgerWith(3);
  const h = START + 100;
  const setting = parseUpgradeSignalSetting(`emergency:3:${V3_HASH}`, RULE_VERSIONS);
  // Stake 1 opens a v2 emergency proposal; the anchor never votes, so it fails.
  observe(ledger, 1, h, { V: 2, H: h + 288, rule_hash: V2_HASH });
  advance(ledger, h, h + 143);
  const stopped = planUpgradeSignal({ setting, nodeLedger: ledger, height: h + 150, ownStakeTxid: id(0) });
  assert.equal(stopped.state, "stopped");
  assert.equal(stopped.signal, null);
  assert.match(stopped.reason, /version 2 FAILED .* version 3 cannot follow it automatically/);
  // A v2 proposal opened before the failure and still live keeps the v3 setting waiting.
  const live = ledgerWith(3);
  observe(live, 2, h, { V: 2, H: h + 2_200, rule_hash: V2_HASH });
  observe(live, 1, h + 1, { V: 2, H: h + 1 + 288, rule_hash: V2_HASH });
  advance(live, h, h + 150);
  assert.equal(live.upgradeVoting.proposals.find((p) => p.channel === "emergency").status, "FAILED");
  assert.equal(planUpgradeSignal({ setting, nodeLedger: live, height: h + 150, ownStakeTxid: id(0) }).state, "waiting");
});

// Fable v3 review round 2, N2: the node's vote already backs a live proposal for the setting's own (V, rule_hash), for
// example one opened by other software or kept across a reorg, while V - 1 is not decided. The plan keeps that vote.
test("a waiting or stopped v3 setting keeps this node's live vote for its own (V, rule_hash)", () => {
  const setting = parseUpgradeSignalSetting(`emergency:3:${V3_HASH}`, RULE_VERSIONS);
  const h = START + 100;
  const v3 = { V: 3, H: h + 2 + 288, rule_hash: V3_HASH };
  // v2 undecided (nothing proposed): the anchor's vote for a live v3 proposal is repeated, not withdrawn.
  const pending = ledgerWith(3);
  observe(pending, 0, h + 2, v3);
  const plan = planUpgradeSignal({ setting, nodeLedger: pending, height: h + 10, ownStakeTxid: id(0) });
  assert.equal(plan.state, "holding");
  assert.deepEqual(plan.signal, v3);
  // v2 failed for good: still holding while the v3 vote is live.
  const failed = ledgerWith(3);
  observe(failed, 1, h, { V: 2, H: h + 288, rule_hash: V2_HASH });
  advance(failed, h, h + 143);
  observe(failed, 0, h + 150, { V: 3, H: h + 150 + 288, rule_hash: V3_HASH });
  const kept = planUpgradeSignal({ setting, nodeLedger: failed, height: h + 160, ownStakeTxid: id(0) });
  assert.equal(kept.state, "holding");
  assert.equal(kept.signal.H, h + 150 + 288);
  // Without a live vote the same ledgers give waiting and stopped.
  assert.equal(
    planUpgradeSignal({ setting, nodeLedger: pending, height: h + 10, ownStakeTxid: id(1) }).state,
    "waiting",
  );
  assert.equal(
    planUpgradeSignal({ setting, nodeLedger: failed, height: h + 160, ownStakeTxid: id(2) }).state,
    "stopped",
  );
});

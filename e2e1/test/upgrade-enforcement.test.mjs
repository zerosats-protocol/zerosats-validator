import test from "node:test";
import assert from "node:assert/strict";
import { BUY_RHO_DOMAIN, MAX_SUPPORTED_RULE_VERSION } from "../../packages/zsat-core/src/params/consensus.mjs";
import {
  createMarketLedger,
  registerMarketListing,
  settleMarketAnchorSpend,
} from "../../packages/zsat-core/src/state/market-ledger.mjs";
import { stateDigest } from "../../packages/zsat-core/src/state/market-state.mjs";
import { adjudicateDigestHeight } from "../../packages/zsat-core/src/state/digest-consensus.mjs";
import { findActiveNodeByPayoutScript, updateMarketGate } from "../../packages/zsat-core/src/state/node-ledger.mjs";
import {
  activeRuleVersionAt,
  expireListingsConfirmedBefore,
  expirePreUpgradeListings,
  isImplementedUpgrade,
  latestActivatedKnownUpgrade,
} from "../../packages/zsat-core/src/state/upgrade-enforcement.mjs";
import {
  getNodeUpgradeStatus,
  validatePayloadRuleVersion,
} from "../../packages/zsat-core/src/state/upgrade-enforcement.mjs";
import { replayMarketBlocksForTesting } from "./helpers/market-replay-testing.mjs";
import { implementedUpgradeRuleHash } from "../../packages/zsat-core/src/params/upgrade-rule-hashes.mjs";
import { createBuyPayload, createCancelPayload } from "../src/market-payload.mjs";
import {
  advanceUpgradeVoting,
  createUpgradeVotingState,
  observeUpgradeDigest,
} from "../../packages/zsat-core/src/state/upgrade-voting.mjs";
import { ruleVersionsFor } from "../../packages/zsat-core/src/params/rule-versions.mjs";

const RULE_VERSIONS = ruleVersionsFor("regtest");

const RULE_HASH = "11".repeat(32);
const ROOT_A = "aa".repeat(32);
const ROOT_B = "bb".repeat(32);

function makeNodeLedger(nodeCount) {
  const stakes = new Map();
  for (let index = 0; index < nodeCount; index += 1) {
    const stakeTxid = index.toString(16).padStart(64, "0");
    stakes.set(stakeTxid, {
      stakeTxid,
      stakedAtHeight: 0,
      unstakeRequestedHeight: null,
      unstakeCompleted: false,
      digests: [],
    });
  }
  return {
    stakes,
    params: { digestIntervalBlocks: 100_000 },
    digests: [],
    digestConsensusByHeight: [],
    deviantStakeTxids: [],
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

function normalSignal(height) {
  return { V: 2, H: height + 2_016, rule_hash: RULE_HASH };
}

function observe(nodeLedger, index, height, signal) {
  nodeLedger.stakes.get(stakeId(index)).digests.push({ height });
  observeUpgradeDigest(nodeLedger, {
    stakeTxid: stakeId(index),
    height,
    signal,
  });
}

function stateRootFor(nodeLedger) {
  const ledger = createMarketLedger();
  ledger.noteTreeRoot = "0";
  return stateDigest(ledger, nodeLedger);
}

test("locked unknown upgrade is rooted and the v1 node becomes OUTDATED exactly at H", () => {
  // Version 2 with RULE_HASH is not the version 2 this software implements, so it counts as unknown.
  assert.equal(MAX_SUPPORTED_RULE_VERSION, 3);
  assert.notEqual(implementedUpgradeRuleHash(2), RULE_HASH);
  const nodeLedger = makeNodeLedger(10);
  for (let index = 0; index < 9; index += 1) observe(nodeLedger, index, 100, normalSignal(100));
  advanceUpgradeVoting(nodeLedger, 100 + 1_008 - 1);

  assert.deepEqual(nodeLedger.upgradeRequired, { V: 2, H: 2_116 });
  assert.equal(getNodeUpgradeStatus(nodeLedger, 2_115), "UPGRADE_REQUIRED");
  const lockedState = stateRootFor(nodeLedger);
  assert.deepEqual(lockedState.state.nodes.upgradeRequired, { V: 2, H: 2_116 });
  assert.equal(lockedState.state.nodes.upgradeStatus, "UPGRADE_REQUIRED");

  const rollbackSnapshot = structuredClone(nodeLedger);
  advanceUpgradeVoting(nodeLedger, 2_116);
  assert.equal(getNodeUpgradeStatus(nodeLedger, 2_116), "OUTDATED");
  assert.equal(nodeLedger.upgradeStatus, "OUTDATED");
  assert.notEqual(stateRootFor(nodeLedger).stateRoot, lockedState.stateRoot);
  assert.equal(stateRootFor(rollbackSnapshot).stateRoot, lockedState.stateRoot);
});

test("a payload must carry the rule version active at its height", () => {
  // An unknown upgrade never changes the active version, so rule version 1 payloads stay valid at and after its H.
  assert.deepEqual(validatePayloadRuleVersion({ type: "BUY", protocolRuleVersion: 1 }, 1), { ok: true });
  assert.deepEqual(validatePayloadRuleVersion({ type: "BUY", protocolRuleVersion: 2 }, 1), {
    ok: false,
    reason: "BUY rule_version 2 is not the active rule version 1",
  });
  assert.deepEqual(validatePayloadRuleVersion({ type: "BUY", protocolRuleVersion: 1 }, 2), {
    ok: false,
    reason: "BUY rule_version 1 is not the active rule version 2",
  });
  assert.deepEqual(validatePayloadRuleVersion({ type: "BUY", protocolRuleVersion: 2 }, 2), { ok: true });
  assert.throws(() => validatePayloadRuleVersion({ type: "BUY", protocolRuleVersion: 1 }), {
    message: "the active rule version is required",
  });
});

test("raw replay accepts a v1 payload at H for an unknown upgrade", async () => {
  const listingId = "33".repeat(32);
  const cancelOutputs = [{ sats: 1, scriptHex: "51" }];
  const cancel = createCancelPayload({ listingTxid: listingId, lotIndexes: [0], outputs: cancelOutputs });
  const initialLedger = createMarketLedger();
  initialLedger.mintedAtomic = 1000n;
  initialLedger.circulatingAtomic = 1000n;
  const { listing } = registerMarketListing(initialLedger, {
    listingTxid: listingId,
    lots: [{ valueAtomic: "1000", unitPriceSats: 10, anchorScriptHex: "51" }],
    sellerRefundPk: "3",
    sellerRefundViewPkHex: "04".repeat(32),
    sellerRecognitionCiphertextHex: "00".repeat(176),
  });
  listing.lots[0].confirmedHeight = 2_000;
  initialLedger.rawUtxos.set(`${listingId}:0`, { sats: 330n, scriptHex: "51" });
  const initialNodeLedger = {
    ruleVersions: RULE_VERSIONS,
    ...makeNodeLedger(0),
    upgradeRequired: { V: 2, H: 2_116 },
    upgradeStatus: "OUTDATED",
  };
  const replayOptions = {
    config: {
      mint: {},
      market: {
        opening_price_fallback_unit_price: 10,
        refund_rho_domain: "6508617716810206805",
        buy_rho_domain: String(BUY_RHO_DOMAIN),
      },
    },
    initialLedger,
    initialNodeLedger,
  };
  const result = await replayMarketBlocksForTesting({
    ...replayOptions,
    blocks: [
      {
        height: 2_116,
        transactions: [
          {
            txid: "44".repeat(32),
            inputs: [{ txid: listingId, vout: 0 }],
            outputs: cancelOutputs,
            marketPayloadHex: cancel.payloadHex,
          },
        ],
      },
    ],
  });
  const withoutCancel = await replayMarketBlocksForTesting({
    ...replayOptions,
    blocks: [{ height: 2_116, transactions: [] }],
  });
  assert.equal(result.events[0].type, "CANCEL");
  assert.equal(result.events[0].accepted, true);
  assert.equal(result.events[0].outcome, "refunded");
  assert.equal(result.ledger.noteCommitments.length, 1);
  assert.notEqual(result.stateRoot, withoutCancel.stateRoot);
});

test("an unknown activated upgrade leaves v1 listings open and sellable", async () => {
  const ledger = createMarketLedger();
  const listingId = "01".repeat(32);
  const { listing } = registerMarketListing(ledger, {
    listingTxid: listingId,
    lots: [{ valueAtomic: "1000", unitPriceSats: 10, anchorScriptHex: "51" }],
    sellerRefundPk: "3",
    sellerRefundViewPkHex: "04".repeat(32),
    sellerRecognitionCiphertextHex: "00".repeat(176),
  });
  listing.lots[0].confirmedHeight = 2_115;

  assert.equal(
    expirePreUpgradeListings(ledger, { ruleVersions: RULE_VERSIONS, upgradeRequired: { V: 2, H: 2_116 } }, 2_115),
    0,
  );
  assert.equal(
    expirePreUpgradeListings(ledger, { ruleVersions: RULE_VERSIONS, upgradeRequired: { V: 2, H: 2_116 } }, 2_116),
    0,
  );
  assert.equal(listing.lots[0].status, "open");

  const result = await settleMarketAnchorSpend(ledger, {
    listingId,
    lotIndex: 0,
    spendingTxid: "02".repeat(32),
    kind: "BUY",
    valid: true,
    buyerPk: "5",
    config: { market: { refund_rho_domain: "6508617716810206805", buy_rho_domain: String(BUY_RHO_DOMAIN) } },
  });
  assert.equal(result.accepted, true);
  assert.equal(result.outcome, "sold");
  assert.equal(result.note.ownerPk, "5");
  assert.equal(result.note.valueAtomic, "1000");
});

test("2 of 3 same-height roots makes one node DEVIANT without DIVERGED", () => {
  const nodeLedger = makeNodeLedger(3);
  nodeLedger.computedStateRootHistory = [
    { height: 50, stateRoot: ROOT_B },
    { height: 51, stateRoot: ROOT_B },
  ];
  for (let index = 0; index < 3; index += 1) {
    const root = index === 0 ? ROOT_A : ROOT_B;
    const digest = { stakeTxid: stakeId(index), height: 50, stateRoot: root };
    nodeLedger.stakes.get(digest.stakeTxid).digests.push(digest);
    nodeLedger.digests.push(digest);
  }

  const result = adjudicateDigestHeight(nodeLedger, 50);
  assert.equal(result.status, "CONSISTENT");
  assert.equal(result.computedStateRoot, ROOT_B);
  assert.deepEqual(result.deviantStakeTxids, [stakeId(0)]);
  const majorityStateRoot = stateRootFor(nodeLedger).stateRoot;
  const rollbackSnapshot = structuredClone(nodeLedger);
  const updatedDigest = { ...nodeLedger.digests[0], stateRoot: ROOT_B };
  nodeLedger.digests = [updatedDigest, ...nodeLedger.digests.slice(1)];
  nodeLedger.stakes.get(stakeId(0)).digests = [updatedDigest];
  const recovered = adjudicateDigestHeight(nodeLedger, 50);
  assert.deepEqual(recovered.deviantStakeTxids, []);
  assert.notEqual(stateRootFor(nodeLedger).stateRoot, majorityStateRoot);
  assert.equal(stateRootFor(rollbackSnapshot).stateRoot, majorityStateRoot);
});

test("DEVIANT status does not invalidate a node payout script, and matching the local root clears it", () => {
  const nodeLedger = makeNodeLedger(3);
  nodeLedger.computedStateRootHistory = [
    { height: 50, stateRoot: ROOT_B },
    { height: 51, stateRoot: ROOT_B },
  ];
  nodeLedger.params = { digestIntervalBlocks: 100 };
  const payoutScripts = ["11", "22", "33"].map((byte) => `0014${byte.repeat(20)}`);
  for (let index = 0; index < 3; index += 1) {
    const stake = nodeLedger.stakes.get(stakeId(index));
    stake.runningVersion = index === 0 ? 1 : 2;
    stake.nodePayoutScriptHex = payoutScripts[index];
    const digest = {
      stakeTxid: stake.stakeTxid,
      height: 50,
      stateRoot: index === 0 ? ROOT_A : ROOT_B,
    };
    stake.digests.push(digest);
    nodeLedger.digests.push(digest);
  }

  adjudicateDigestHeight(nodeLedger, 50);
  assert.deepEqual(nodeLedger.deviantStakeTxids, [stakeId(0)]);
  assert.equal(findActiveNodeByPayoutScript(nodeLedger, payoutScripts[0], 50)?.stakeTxid, stakeId(0));
  assert.equal(findActiveNodeByPayoutScript(nodeLedger, payoutScripts[1], 50)?.stakeTxid, stakeId(1));

  for (const stake of nodeLedger.stakes.values()) {
    const digest = {
      stakeTxid: stake.stakeTxid,
      height: 51,
      stateRoot: ROOT_B,
    };
    stake.digests.push(digest);
    nodeLedger.digests.push(digest);
  }
  adjudicateDigestHeight(nodeLedger, 51);
  assert.equal(nodeLedger.deviantStakeTxids.length, 0);
  assert.equal(findActiveNodeByPayoutScript(nodeLedger, payoutScripts[0], 51)?.stakeTxid, stakeId(0));
});

test("market opening count excludes DEVIANT and OUTDATED nodes and never closes an opened market", () => {
  const nodeLedger = makeNodeLedger(3);
  nodeLedger.computedStateRootHistory = [
    { height: 70, stateRoot: ROOT_B },
    { height: 71, stateRoot: ROOT_B },
  ];
  nodeLedger.params = {
    digestIntervalBlocks: 100,
    minimumNodes: 3,
    marketWarmupBlocks: 0,
  };
  for (let index = 0; index < 3; index += 1) {
    const stake = nodeLedger.stakes.get(stakeId(index));
    stake.runningVersion = index === 0 ? 1 : 2;
    stake.digests.push({
      stakeTxid: stake.stakeTxid,
      height: 70,
      stateRoot: index === 0 ? ROOT_A : ROOT_B,
      runningVersion: index === 0 ? 1 : 2,
    });
    nodeLedger.digests.push(stake.digests[0]);
  }
  adjudicateDigestHeight(nodeLedger, 70);

  const beforeRecovery = updateMarketGate(nodeLedger, { height: 70 });
  assert.equal(beforeRecovery.validNodeCount, 2);
  assert.equal(beforeRecovery.open, false);
  assert.equal(nodeLedger.marketCandidateSinceHeight, null);

  for (const [index, stake] of [...nodeLedger.stakes.values()].entries()) {
    const digest = {
      stakeTxid: stake.stakeTxid,
      height: 71,
      stateRoot: ROOT_B,
      runningVersion: index === 0 ? 1 : 2,
    };
    stake.digests.push(digest);
    nodeLedger.digests.push(digest);
  }
  adjudicateDigestHeight(nodeLedger, 71);
  const opened = updateMarketGate(nodeLedger, { height: 71 });
  assert.equal(opened.validNodeCount, 3);
  assert.equal(opened.open, true);
  assert.equal(opened.openedAtHeight, 71);

  nodeLedger.upgradeRequired = { V: 2, H: 72 };
  nodeLedger.deviantStakeTxids = [stakeId(0)];
  const stillOpen = updateMarketGate(nodeLedger, { height: 72 });
  assert.equal(stillOpen.validNodeCount, 2);
  assert.equal(stillOpen.open, true);
  assert.equal(stillOpen.openedAtHeight, 71);
});

test("an even split never overrides the locally computed root", () => {
  const nodeLedger = makeNodeLedger(4);
  nodeLedger.computedStateRootHistory = [{ height: 60, stateRoot: ROOT_A }];
  for (let index = 0; index < 4; index += 1) {
    const digest = {
      stakeTxid: stakeId(index),
      height: 60,
      stateRoot: index < 2 ? ROOT_A : ROOT_B,
    };
    nodeLedger.stakes.get(digest.stakeTxid).digests.push(digest);
    nodeLedger.digests.push(digest);
  }

  const result = adjudicateDigestHeight(nodeLedger, 60);
  assert.equal(result.status, "CONSISTENT");
  assert.equal(result.computedStateRoot, ROOT_A);
  assert.deepEqual(result.deviantStakeTxids, [stakeId(2), stakeId(3)]);
});

test("a lot listed between two known upgrades expires when the later one activates", () => {
  const ledger = createMarketLedger();
  const { listing } = registerMarketListing(ledger, {
    listingTxid: "02".repeat(32),
    lots: [{ valueAtomic: "1000", unitPriceSats: 10, anchorScriptHex: "51" }],
    sellerRefundPk: "3",
    sellerRefundViewPkHex: "04".repeat(32),
    sellerRecognitionCiphertextHex: "00".repeat(176),
  });
  listing.lots[0].confirmedHeight = 150;
  // Software that implements versions 2 and 3 (v1 software knows no upgrade at all).
  const ruleHashes = new Map([
    [2, "22".repeat(32)],
    [3, "33".repeat(32)],
    [4, "44".repeat(32)],
  ]);
  const versions = { genesisVersion: 1, maxSupportedVersion: 3, ruleHashes };
  const proposals = [
    { status: "ACTIVE", version: 2, activationHeight: 100, ruleHash: "22".repeat(32) },
    { status: "ACTIVE", version: 3, activationHeight: 200, ruleHash: "33".repeat(32) },
    { status: "ACTIVE", version: 4, activationHeight: 300, ruleHash: "44".repeat(32) },
    { status: "ACTIVE", version: 1, activationHeight: 350, ruleHash: "11".repeat(32) },
  ];
  assert.equal(latestActivatedKnownUpgrade(proposals, 199, versions).activationHeight, 100);
  const later = latestActivatedKnownUpgrade(proposals, 400, versions);
  assert.deepEqual(later, { status: "ACTIVE", version: 3, activationHeight: 200, ruleHash: "33".repeat(32) });
  assert.equal(expireListingsConfirmedBefore(ledger, 100), 0);
  assert.equal(listing.lots[0].status, "open");
  assert.equal(expireListingsConfirmedBefore(ledger, later.activationHeight), 1);
  assert.equal(listing.lots[0].status, "upgrade_expired");
  // v1 software: no proposal counts as known, so nothing ever expires.
  assert.equal(latestActivatedKnownUpgrade(proposals, 400), null);
});

test("the active version is the highest activated known version and never falls back", () => {
  const ruleHashes = new Map([
    [2, "22".repeat(32)],
    [3, "33".repeat(32)],
  ]);
  const software = { genesisVersion: 1, maxSupportedVersion: 3, ruleHashes };
  const nodeLedger = {
    ruleVersions: RULE_VERSIONS,
    upgradeVoting: {
      proposals: [
        { status: "ACTIVE", version: 3, activationHeight: 100, ruleHash: "33".repeat(32) },
        { status: "ACTIVE", version: 2, activationHeight: 200, ruleHash: "22".repeat(32) },
      ],
    },
  };
  assert.equal(activeRuleVersionAt(nodeLedger, 99, software), 1);
  assert.equal(activeRuleVersionAt(nodeLedger, 100, software), 3);
  // Version 2 activating later does not lower the active version.
  assert.equal(activeRuleVersionAt(nodeLedger, 200, software), 3);
  assert.equal(activeRuleVersionAt(nodeLedger, 10_000, software), 3);
});

test("a known version counts only with the implemented rule hash", () => {
  const software = { genesisVersion: 1, maxSupportedVersion: 2, ruleHashes: new Map([[2, "22".repeat(32)]]) };
  const proposal = (ruleHash) => ({ status: "LOCKED_IN", version: 2, activationHeight: 50, ruleHash });
  assert.equal(isImplementedUpgrade(proposal("22".repeat(32)), software), true);
  assert.equal(isImplementedUpgrade(proposal("23".repeat(32)), software), false);
  assert.equal(isImplementedUpgrade(proposal(undefined), software), false);
  assert.equal(isImplementedUpgrade({ ...proposal("22".repeat(32)), version: 3 }, software), false);
  const withHash = (ruleHash) => ({ ruleVersions: RULE_VERSIONS, upgradeVoting: { proposals: [proposal(ruleHash)] } });
  assert.equal(activeRuleVersionAt(withHash("22".repeat(32)), 50, software), 2);
  // Same version, different rule set: this software keeps running its own active version.
  assert.equal(activeRuleVersionAt(withHash("23".repeat(32)), 50, software), 1);
  // A proposal without any hash never matches, even against software that implements nothing.
  assert.equal(activeRuleVersionAt(withHash(undefined), 50, { genesisVersion: 1, maxSupportedVersion: 2 }), 1);
});

test("the rooted upgrade record is the same for old and new software; only the node's own status differs", () => {
  const nodeLedger = makeNodeLedger(10);
  for (let index = 0; index < 9; index += 1) observe(nodeLedger, index, 100, normalSignal(100));
  advanceUpgradeVoting(nodeLedger, 100 + 1_008 - 1);
  // Rooted: the highest locked upgrade above genesis, whatever this software implements.
  assert.deepEqual(nodeLedger.upgradeRequired, { V: 2, H: 2_116 });
  assert.equal(nodeLedger.upgradeStatus, "UPGRADE_REQUIRED");
  const rootAtLock = stateRootFor(nodeLedger).stateRoot;

  const v1Software = { genesisVersion: 1, maxSupportedVersion: 1, ruleHashes: new Map() };
  const v2Software = { genesisVersion: 1, maxSupportedVersion: 2, ruleHashes: new Map([[2, RULE_HASH]]) };
  const otherV2Software = { genesisVersion: 1, maxSupportedVersion: 2, ruleHashes: new Map([[2, "12".repeat(32)]]) };
  assert.equal(getNodeUpgradeStatus(nodeLedger, 2_115, v1Software), "UPGRADE_REQUIRED");
  assert.equal(getNodeUpgradeStatus(nodeLedger, 2_116, v1Software), "OUTDATED");
  assert.equal(getNodeUpgradeStatus(nodeLedger, 2_115, v2Software), "CURRENT");
  assert.equal(getNodeUpgradeStatus(nodeLedger, 2_116, v2Software), "CURRENT");
  // Version 2 with another rule_hash is a different rule set: this v2 software must upgrade too.
  assert.equal(getNodeUpgradeStatus(nodeLedger, 2_115, otherV2Software), "UPGRADE_REQUIRED");
  assert.equal(getNodeUpgradeStatus(nodeLedger, 2_116, otherV2Software), "OUTDATED");
  // The node's own status is not rooted: asking for it never changes the root. (That the rooted record equals the one
  // 4caffddd8 computes is checked against the real 4caffddd8 code in upgrade-root-differential.test.mjs.)
  assert.equal(stateRootFor(nodeLedger).stateRoot, rootAtLock);
});

test("before any locked upgrade reaches H the rooted record keeps the earliest H, as 4caffddd8 does", () => {
  const nodeLedger = makeNodeLedger(10);
  // Ten valid nodes, which the emergency lane requires.
  nodeLedger.digests = [...nodeLedger.stakes.keys()].map((stakeTxid) => ({ stakeTxid, height: 0 }));
  for (let index = 0; index < 9; index += 1) observe(nodeLedger, index, 100, normalSignal(100));
  advanceUpgradeVoting(nodeLedger, 100 + 1_008 - 1);
  // An emergency V3 locks at 2,043 with H 2,188, after the V2 record (H 2,116) but before that H.
  const v3 = { V: 3, H: 1_900 + 288, rule_hash: "33".repeat(32) };
  for (let index = 0; index < 9; index += 1) observe(nodeLedger, index, 1_900, v3);
  advanceUpgradeVoting(nodeLedger, 1_900 + 144 - 1);
  assert.equal(nodeLedger.upgradeVoting.proposals[1].status, "LOCKED_IN");
  assert.deepEqual(nodeLedger.upgradeRequired, { V: 2, H: 2_116 });
  advanceUpgradeVoting(nodeLedger, 2_115);
  assert.deepEqual(nodeLedger.upgradeRequired, { V: 2, H: 2_116 });
  // From the first H on, the highest locked version is recorded.
  advanceUpgradeVoting(nodeLedger, 2_116);
  assert.deepEqual(nodeLedger.upgradeRequired, { V: 3, H: 2_188 });
  assert.equal(nodeLedger.upgradeStatus, "UPGRADE_REQUIRED");
});

test("the rooted upgrade record follows the highest locked version", () => {
  const nodeLedger = makeNodeLedger(10);
  for (let index = 0; index < 9; index += 1) observe(nodeLedger, index, 100, normalSignal(100));
  advanceUpgradeVoting(nodeLedger, 100 + 1_008 - 1);
  assert.deepEqual(nodeLedger.upgradeRequired, { V: 2, H: 2_116 });
  const v3 = { V: 3, H: 3_000 + 2_016, rule_hash: "33".repeat(32) };
  for (let index = 0; index < 9; index += 1) observe(nodeLedger, index, 3_000, v3);
  advanceUpgradeVoting(nodeLedger, 3_000 + 1_008 - 1);
  assert.deepEqual(nodeLedger.upgradeRequired, { V: 3, H: 5_016 });
  assert.equal(nodeLedger.upgradeStatus, "UPGRADE_REQUIRED");
});

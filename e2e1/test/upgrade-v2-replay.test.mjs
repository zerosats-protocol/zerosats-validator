// M9 step 0: replay across the activation height of this release's rule version 2 (docs/rules/zsat-rules-v2.md).
// Payload headers must carry the active version, lots listed before H expire at H and refund their full value, and
// the per-height roots are the same however the blocks are split into replay calls.
import test from "node:test";
import assert from "node:assert/strict";
import { BUY_RHO_DOMAIN } from "../../packages/zsat-core/src/params/consensus.mjs";
import { implementedUpgradeRuleHash } from "../../packages/zsat-core/src/params/upgrade-rule-hashes.mjs";
import { setPayloadRuleVersion } from "../../packages/zsat-core/src/encoding/payload-envelope.mjs";
import { createMarketLedger, registerMarketListing } from "../../packages/zsat-core/src/state/market-ledger.mjs";
import {
  advanceUpgradeVoting,
  createUpgradeVotingState,
  observeUpgradeDigest,
} from "../../packages/zsat-core/src/state/upgrade-voting.mjs";
import { createCancelPayload } from "../src/market-payload.mjs";
import { replayMarketBlocksForTesting } from "./helpers/market-replay-testing.mjs";
import { statusView } from "../node-api/views.mjs";
import { ruleVersionsFor } from "../../packages/zsat-core/src/params/rule-versions.mjs";

const RULE_VERSIONS = ruleVersionsFor("regtest");

const H = 2_116;
const LISTINGS = ["a1", "b2", "c3"].map((byte) => byte.repeat(32));
const OUTPUTS = [{ sats: 1, scriptHex: "51" }];

// Upgrade voting state with this release's v2 locked in for activation at H (9 of 10 stakes signalled at height 100).
function lockedV2Voting() {
  const stakes = new Map();
  const digests = [];
  for (let index = 0; index < 10; index += 1) {
    const stakeTxid = index.toString(16).padStart(64, "0");
    stakes.set(stakeTxid, { stakeTxid, stakedAtHeight: 0, unstakeRequestedHeight: null, unstakeCompleted: false });
    digests.push({ stakeTxid, height: 100 });
  }
  const nodeLedger = {
    ruleVersions: RULE_VERSIONS,
    stakes,
    params: { digestIntervalBlocks: 100_000 },
    digests,
    deviantStakeTxids: [],
    upgradeVoting: createUpgradeVotingState(),
    network: "regtest",
  };
  const signal = { V: 2, H, rule_hash: implementedUpgradeRuleHash(2) };
  for (let index = 0; index < 9; index += 1) {
    observeUpgradeDigest(nodeLedger, { stakeTxid: index.toString(16).padStart(64, "0"), height: 100, signal });
  }
  advanceUpgradeVoting(nodeLedger, 100 + 1_007);
  assert.equal(nodeLedger.upgradeVoting.proposals[0].status, "LOCKED_IN");
  return nodeLedger;
}

function replayOptions() {
  const voting = lockedV2Voting();
  const initialLedger = createMarketLedger();
  initialLedger.mintedAtomic = 3000n;
  initialLedger.circulatingAtomic = 3000n;
  for (const listingTxid of LISTINGS) {
    const { listing } = registerMarketListing(initialLedger, {
      listingTxid,
      lots: [{ valueAtomic: "1000", unitPriceSats: 10, anchorScriptHex: "51" }],
      sellerRefundPk: "3",
      sellerRefundViewPkHex: "04".repeat(32),
      sellerRecognitionCiphertextHex: "00".repeat(176),
    });
    listing.lots[0].confirmedHeight = H - 5;
    initialLedger.rawUtxos.set(`${listingTxid}:0`, { sats: 330n, scriptHex: "51" });
  }
  return {
    config: {
      mint: {},
      market: {
        opening_price_fallback_unit_price: 10,
        refund_rho_domain: "6508617716810206805",
        buy_rho_domain: String(BUY_RHO_DOMAIN),
      },
    },
    initialLedger,
    initialNodeLedger: {
      ruleVersions: RULE_VERSIONS,
      stakes: new Map(),
      params: { digestIntervalBlocks: 100_000 },
      digests: [],
      digestConsensusByHeight: [],
      deviantStakeTxids: [],
      firstDigestDivergence: null,
      marketOpenedAtHeight: null,
      marketCandidateSinceHeight: null,
      upgradeVoting: structuredClone(voting.upgradeVoting),
      upgradeRequired: voting.upgradeRequired,
      upgradeStatus: voting.upgradeStatus,
      network: "regtest",
    },
  };
}

function cancelTx(txidByte, listingTxid, ruleVersion) {
  const previous = setPayloadRuleVersion(ruleVersion);
  try {
    const { payloadHex } = createCancelPayload({ listingTxid, lotIndexes: [0], outputs: OUTPUTS });
    return {
      txid: txidByte.repeat(32),
      inputs: [{ txid: listingTxid, vout: 0 }],
      outputs: OUTPUTS,
      marketPayloadHex: payloadHex,
    };
  } finally {
    setPayloadRuleVersion(previous);
  }
}

const BLOCKS = [
  { height: H - 1, transactions: [cancelTx("41", LISTINGS[0], 2)] },
  { height: H, transactions: [cancelTx("42", LISTINGS[1], 1), cancelTx("43", LISTINGS[2], 2)] },
  { height: H + 1, transactions: [] },
];

test("payloads must carry the version active at their height on both sides of H", async () => {
  const result = await replayMarketBlocksForTesting({ ...replayOptions(), blocks: BLOCKS });
  assert.deepEqual(
    result.events.map(({ txid, height, accepted, reason, outcome }) => ({
      txid: txid.slice(0, 2),
      height,
      accepted,
      reason: reason ?? null,
      outcome,
    })),
    [
      {
        txid: "41",
        height: H - 1,
        accepted: false,
        reason: "CANCEL rule_version 2 is not the active rule version 1",
        outcome: "refunded",
      },
      {
        txid: "42",
        height: H,
        accepted: false,
        reason: "CANCEL rule_version 1 is not the active rule version 2",
        outcome: "refunded",
      },
      { txid: "43", height: H, accepted: true, reason: null, outcome: "refunded" },
    ],
  );
  // The anchor spends still return every lot's full value to the seller; the valid CANCEL is a plain CANCEL refund.
  const lots = LISTINGS.map((listingTxid) => result.ledger.listings.get(listingTxid).lots[0]);
  assert.deepEqual(
    lots.map((lot) => [lot.status, lot.refundCause]),
    [
      ["refunded", "SPEND_WITHOUT_VALID_BUY"],
      ["refunded", "SPEND_WITHOUT_VALID_BUY"],
      ["refunded", "CANCEL"],
    ],
  );
  assert.equal(result.ledger.shieldedPoolAtomic, 3000n);
  assert.equal(result.nodeLedger.upgradeVoting.proposals[0].status, "ACTIVE");
});

test("lots listed before H expire at H and the seller cancels them for the full value", async () => {
  const atH = await replayMarketBlocksForTesting({
    ...replayOptions(),
    blocks: [
      { height: H - 1, transactions: [] },
      { height: H, transactions: [] },
    ],
  });
  assert.deepEqual(
    LISTINGS.map((listingTxid) => atH.ledger.listings.get(listingTxid).lots[0].status),
    ["upgrade_expired", "upgrade_expired", "upgrade_expired"],
  );
  const beforeH = await replayMarketBlocksForTesting({
    ...replayOptions(),
    blocks: [{ height: H - 1, transactions: [] }],
  });
  assert.equal(beforeH.ledger.listings.get(LISTINGS[0]).lots[0].status, "open");

  const cancelled = await replayMarketBlocksForTesting({
    ...replayOptions(),
    blocks: [
      { height: H - 1, transactions: [] },
      { height: H, transactions: [] },
      { height: H + 1, transactions: [cancelTx("44", LISTINGS[0], 2)] },
    ],
  });
  assert.equal(cancelled.events[0].accepted, true);
  assert.equal(cancelled.events[0].outcome, "refunded");
  const lot = cancelled.ledger.listings.get(LISTINGS[0]).lots[0];
  assert.equal(lot.refundCause, "CANCEL");
  assert.equal(cancelled.ledger.shieldedPoolAtomic, 1000n);
  assert.equal(cancelled.ledger.noteCommitments.length, 1);
});

test("the root at every height is the same whether H is replayed in one call or block by block", async () => {
  const whole = await replayMarketBlocksForTesting({ ...replayOptions(), blocks: BLOCKS });
  const rootAt = (result, height) => result.stateRoots.find((row) => row.height === height)?.stateRoot;
  assert.deepEqual(
    whole.stateRoots.map((row) => row.height),
    [H - 1, H, H + 1],
  );
  for (let count = 1; count <= BLOCKS.length; count += 1) {
    const prefix = await replayMarketBlocksForTesting({ ...replayOptions(), blocks: BLOCKS.slice(0, count) });
    const height = BLOCKS[count - 1].height;
    assert.match(rootAt(prefix, height), /^[0-9a-f]{64}$/);
    assert.equal(rootAt(prefix, height), rootAt(whole, height), `root at ${height}`);
  }
  assert.equal(whole.stateRoot, rootAt(whole, H + 1));
  assert.notEqual(rootAt(whole, H - 1), rootAt(whole, H));
});

test("/status reports the rule version of the next block and the upgrade view around H", async () => {
  const result = await replayMarketBlocksForTesting({ ...replayOptions(), blocks: BLOCKS });
  const status = (height) =>
    statusView(
      {
        ledger: result.ledger,
        nodeLedger: result.nodeLedger,
        height,
        stateRoot: result.stateRoot,
        blockRecords: new Map(),
      },
      { network: "regtest", syncStoppedAtHeight: null, proofKeySha256: {}, digest: null },
    );
  assert.equal(status(H - 2).ruleVersion, 1);
  assert.equal(status(H - 1).ruleVersion, 2);
  assert.equal(status(H).ruleVersion, 2);
  const { proposals, ...upgrade } = status(H - 2).upgrade;
  assert.deepEqual(upgrade, {
    runningVersion: 3,
    status: "CURRENT",
    requiredUpgrade: null,
    lockedUpgrade: { V: 2, H },
    quietPeriod: true,
    proposalCount: 1,
  });
  assert.deepEqual(proposals, [
    {
      id: `normal:2:${H}:${implementedUpgradeRuleHash(2)}:100`,
      channel: "normal",
      V: 2,
      H,
      ruleHash: implementedUpgradeRuleHash(2),
      proposerStakeTxid: "0".repeat(64),
      status: "ACTIVE",
      implemented: true,
      firstSignalHeight: 100,
      windowEndHeight: 1_107,
      closedHeight: 1_107,
      signalCount: 0,
      voteCount: 9,
      requiredVotes: 9,
    },
  ]);
  assert.equal(status(H - 1).upgrade.quietPeriod, false);
  assert.equal(status(H - 2).stats.minimumStakeAtomic, "10000000000000");
});

test("a replay resumed from a snapshot taken before H reaches the same roots across H", async () => {
  const whole = await replayMarketBlocksForTesting({ ...replayOptions(), blocks: BLOCKS });
  const rootAt = (result, height) => result.stateRoots.find((row) => row.height === height)?.stateRoot;
  // Replay to H - 1, then resume from a copy of that state, as a node does after restoring a persisted snapshot.
  const prefix = await replayMarketBlocksForTesting({ ...replayOptions(), blocks: BLOCKS.slice(0, 1) });
  assert.equal(prefix.nodeLedger.upgradeVoting.proposals[0].status, "LOCKED_IN");
  const resumed = await replayMarketBlocksForTesting({
    ...replayOptions(),
    initialLedger: structuredClone(prefix.ledger),
    initialNodeLedger: structuredClone(prefix.nodeLedger),
    blocks: BLOCKS.slice(1),
  });
  assert.equal(resumed.nodeLedger.upgradeVoting.proposals[0].status, "ACTIVE");
  for (const height of [H, H + 1]) {
    assert.match(rootAt(resumed, height), /^[0-9a-f]{64}$/);
    assert.equal(rootAt(resumed, height), rootAt(whole, height), `root at ${height}`);
  }
  assert.equal(resumed.stateRoot, whole.stateRoot);
  assert.deepEqual(
    resumed.events.map(({ txid, accepted, reason }) => [txid.slice(0, 2), accepted, reason ?? null]),
    [
      ["42", false, "CANCEL rule_version 1 is not the active rule version 2"],
      ["43", true, null],
    ],
  );
});

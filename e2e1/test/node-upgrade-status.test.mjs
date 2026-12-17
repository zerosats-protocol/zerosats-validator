// spec-upgrade-safety R3/R4: /status reports this node's own upgrade status, and an OUTDATED node refuses new
// trading requests while cancel, retry and read-only views keep working.
import test from "node:test";
import assert from "node:assert/strict";
import { createNodeApiServer } from "../node-api/server.mjs";
import { createMarketLedger } from "../../packages/zsat-core/src/state/market-ledger.mjs";
import {
  advanceUpgradeVoting,
  createUpgradeVotingState,
  observeUpgradeDigest,
} from "../../packages/zsat-core/src/state/upgrade-voting.mjs";
import { replayMarketBlocksForTesting } from "./helpers/market-replay-testing.mjs";
import { MAX_STATUS_UPGRADE_PROPOSALS, nodeUpgradeView } from "../node-api/views.mjs";
import { implementedUpgradeRuleHash } from "../../packages/zsat-core/src/params/upgrade-rule-hashes.mjs";
import { ruleVersionsFor } from "../../packages/zsat-core/src/params/rule-versions.mjs";

const RULE_VERSIONS = ruleVersionsFor("regtest");

const V2_RULE_HASH = implementedUpgradeRuleHash(2);
const H = 1_000;

function ledgerWith(proposal) {
  return {
    ruleVersions: RULE_VERSIONS,
    upgradeVoting: { proposals: [proposal] },
    upgradeRequired: { V: proposal.version, H: proposal.activationHeight },
  };
}

test("the node's upgrade view follows the locked upgrade for the next block", () => {
  assert.deepEqual(nodeUpgradeView({ ruleVersions: RULE_VERSIONS, upgradeVoting: { proposals: [] } }, 500), {
    runningVersion: 3,
    status: "CURRENT",
    requiredUpgrade: null,
    lockedUpgrade: null,
    quietPeriod: false,
    proposalCount: 0,
    proposals: [],
  });
  // This software's version 2: never outdated; the quiet period covers next heights H - 12 .. H - 1.
  const v2 = ledgerWith({ status: "LOCKED_IN", version: 2, activationHeight: H, ruleHash: V2_RULE_HASH });
  const { proposals, ...v2View } = nodeUpgradeView(v2, H - 14);
  assert.deepEqual(v2View, {
    runningVersion: 3,
    status: "CURRENT",
    requiredUpgrade: null,
    lockedUpgrade: { V: 2, H },
    quietPeriod: false,
    proposalCount: 1,
  });
  assert.deepEqual(proposals, [
    {
      id: undefined,
      channel: undefined,
      V: 2,
      H,
      ruleHash: V2_RULE_HASH,
      proposerStakeTxid: null,
      status: "LOCKED_IN",
      implemented: true,
      firstSignalHeight: undefined,
      windowEndHeight: undefined,
      closedHeight: null,
      signalCount: 0,
      voteCount: 0,
      requiredVotes: null,
    },
  ]);
  assert.equal(nodeUpgradeView(v2, H - 13).quietPeriod, true);
  assert.equal(nodeUpgradeView(v2, H - 2).quietPeriod, true);
  assert.equal(nodeUpgradeView(v2, H - 1).quietPeriod, false);
  assert.equal(nodeUpgradeView(v2, H - 1).status, "CURRENT");
  // Version 3 is unknown: UPGRADE_REQUIRED after the lock, OUTDATED once the next block is H.
  const v3 = ledgerWith({ status: "LOCKED_IN", version: 3, activationHeight: H, ruleHash: "33".repeat(32) });
  assert.deepEqual(
    { ...nodeUpgradeView(v3, H - 2), proposals: undefined },
    {
      proposals: undefined,
      runningVersion: 3,
      status: "UPGRADE_REQUIRED",
      requiredUpgrade: { V: 3, H, ruleHash: "33".repeat(32) },
      lockedUpgrade: { V: 3, H },
      quietPeriod: true,
      proposalCount: 1,
    },
  );
  assert.equal(nodeUpgradeView(v3, H - 1).status, "OUTDATED");
  // Version 2 with another rule hash is a different rule set: also outdated.
  const otherV2 = ledgerWith({ status: "ACTIVE", version: 2, activationHeight: H, ruleHash: "ab".repeat(32) });
  assert.equal(nodeUpgradeView(otherV2, H).status, "OUTDATED");
});

test("the status proposal list is capped at 32, live proposals first, then the newest finished ones", () => {
  const proposals = [];
  for (let index = 0; index < 40; index += 1) {
    proposals.push({
      id: `normal:3:${String(index).padStart(2, "0")}`,
      channel: "normal",
      version: 3,
      activationHeight: 10_000 + index,
      ruleHash: "33".repeat(32),
      status: "FAILED",
      firstSignalHeight: index,
      windowEndHeight: index + 1_007,
      latestSignals: [],
      votes: [],
    });
  }
  proposals[2].status = "SIGNALING";
  const view = nodeUpgradeView({ ruleVersions: RULE_VERSIONS, upgradeVoting: { proposals } }, 100);
  assert.equal(MAX_STATUS_UPGRADE_PROPOSALS, 32);
  assert.equal(view.proposalCount, 40);
  assert.equal(view.proposals.length, 32);
  assert.deepEqual(
    view.proposals.slice(0, 3).map((proposal) => [proposal.id, proposal.status]),
    [
      ["normal:3:02", "SIGNALING"],
      ["normal:3:39", "FAILED"],
      ["normal:3:38", "FAILED"],
    ],
  );
  assert.equal(view.proposals.at(-1).id, "normal:3:09");
});

async function withServer(snapshot, run) {
  const server = createNodeApiServer({
    follower: { read: async (reader) => reader(snapshot) },
    network: "regtest",
    relayTransaction: async () => "00".repeat(32),
    proofKeySha256: {},
    relayQuoteService: {
      enabled: true,
      createQuote: async () => ({ quoteId: "quote-1" }),
      cancelQuote: async () => ({ cancelled: true }),
    },
    logInternalError: () => {},
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await run(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function post(url, body) {
  const response = await fetch(url, { method: "POST", body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}

async function get(url) {
  const response = await fetch(url);
  return { status: response.status, body: await response.json() };
}

const REPLAY_H = 5_000;

// A replayed chain at height `height` with an unknown version 3 locked in for activation at REPLAY_H (9 of 10 stakes).
async function replayedSnapshot(height) {
  const votingLedger = {
    ruleVersions: RULE_VERSIONS,
    stakes: new Map(),
    params: { digestIntervalBlocks: 100_000 },
    digests: [],
    deviantStakeTxids: [],
    upgradeVoting: createUpgradeVotingState(),
    network: "regtest",
  };
  for (let index = 0; index < 10; index += 1) {
    const stakeTxid = index.toString(16).padStart(64, "0");
    votingLedger.stakes.set(stakeTxid, {
      stakeTxid,
      stakedAtHeight: 0,
      unstakeRequestedHeight: null,
      unstakeCompleted: false,
    });
    votingLedger.digests.push({ stakeTxid, height: 0 });
  }
  const first = REPLAY_H - 2_016;
  for (let index = 0; index < 9; index += 1) {
    observeUpgradeDigest(votingLedger, {
      stakeTxid: index.toString(16).padStart(64, "0"),
      height: first,
      signal: { V: 3, H: REPLAY_H, rule_hash: "33".repeat(32) },
    });
  }
  advanceUpgradeVoting(votingLedger, first + 1_007);
  const result = await replayMarketBlocksForTesting({
    config: { mint: {}, market: { opening_price_fallback_unit_price: 10 } },
    initialLedger: createMarketLedger(),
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
      upgradeVoting: structuredClone(votingLedger.upgradeVoting),
      upgradeRequired: votingLedger.upgradeRequired,
      upgradeStatus: votingLedger.upgradeStatus,
      network: "regtest",
    },
    blocks: [{ height, transactions: [] }],
  });
  return {
    ledger: result.ledger,
    nodeLedger: result.nodeLedger,
    height,
    stateRoot: result.stateRoot,
    blockRecords: new Map(),
  };
}

const REFUSED_GETS = [
  "/market/lots",
  "/market/price",
  "/status-view",
  "/mint/stage",
  "/state-proof",
  "/notes/scan?from=0&to=1",
  "/notes/scan-commitment/1",
  `/buy-proof/${"aa".repeat(32)}/0`,
  `/listings/${"aa".repeat(32)}/presigs`,
  "/merkle/path/1",
  "/nullifiers/1",
];
const REFUSED_POSTS = ["/relay/tx", "/relay/quote", "/relay/submit", "/relay/retry-reveal", "/listings/presigs"];

test("an OUTDATED node refuses trading and rule-dependent reads but keeps /status and cancel open", async () => {
  const outdated = await replayedSnapshot(REPLAY_H - 1);
  await withServer(outdated, async (base) => {
    for (const path of REFUSED_POSTS) {
      const response = await post(`${base}${path}`, { quoteId: "quote-1" });
      assert.equal(response.status, 503, path);
      assert.equal(response.body.error.code, "NODE_OUTDATED", path);
    }
    for (const path of REFUSED_GETS) {
      const response = await get(`${base}${path}`);
      assert.equal(response.status, 503, path);
      assert.equal(response.body.error.code, "NODE_OUTDATED", path);
    }
    const status = await get(`${base}/status`);
    assert.equal(status.status, 200);
    assert.equal(status.body.upgrade.status, "OUTDATED");
    assert.deepEqual(status.body.upgrade.requiredUpgrade, { V: 3, H: REPLAY_H, ruleHash: "33".repeat(32) });
    assert.equal((await get(`${base}/params`)).status, 200);
    const cancel = await post(`${base}/relay/cancel`, { quoteId: "quote-1" });
    assert.equal(cancel.status, 200);
    assert.deepEqual(cancel.body, { cancelled: true });
  });
});

test("before H the same node is only UPGRADE_REQUIRED and still serves a relay quote", async () => {
  const required = await replayedSnapshot(REPLAY_H - 20);
  await withServer(required, async (base) => {
    const status = await get(`${base}/status`);
    assert.equal(status.body.upgrade.status, "UPGRADE_REQUIRED");
    assert.equal(status.body.upgrade.quietPeriod, false);
    const quote = await post(`${base}/relay/quote`, { operation: "LIST" });
    assert.equal(quote.status, 200);
    assert.deepEqual(quote.body, { quoteId: "quote-1" });
    assert.equal((await get(`${base}/market/lots`)).status, 200);
  });
});

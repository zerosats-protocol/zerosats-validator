// M14: /status-view keeps the newest 144 price records and each stake's newest DIGEST instead of the whole lists,
// which grow with the chain. The wallet reads only the newest two price checkpoints before its LIST height and each
// stake's newest DIGEST, so everything it derives from the trimmed view equals what it derives from the full one.
import test from "node:test";
import assert from "node:assert/strict";
import {
  createStatusViewRaw,
  buildStatusView,
  validNodePayoutScripts,
} from "../../packages/zsat-core/src/status-view-raw.mjs";
import { createMarketLedger } from "../../packages/zsat-core/src/state/market-ledger.mjs";
import { STATUS_VIEW_PRICE_RECORDS, statusViewRawView } from "../node-api/views.mjs";
import config from "../config.json" with { type: "json" };
import { ruleVersionsFor } from "../../packages/zsat-core/src/params/rule-versions.mjs";

const RULE_VERSIONS = ruleVersionsFor("regtest");

const hash = (byteHex) => byteHex.repeat(32);
const OPEN_HEIGHT = 1_000;
const DIGEST_INTERVAL = 144;

function stake(byteHex, overrides = {}) {
  return {
    stakeTxid: hash(byteHex),
    stakeAtomic: "100000000000",
    nodePayoutScriptHex: `5120${byteHex.repeat(32)}`,
    nodeSignPk: hash(byteHex),
    stakedAtHeight: OPEN_HEIGHT,
    unstakeRequestedHeight: null,
    unstakeCompleted: false,
    runningVersion: 3,
    ...overrides,
  };
}

// Three stakes: a1 sends a DIGEST every interval, b2 stopped half way, c3 asked to unstake. Each has many DIGESTs.
function snapshotAt(height) {
  const ledger = createMarketLedger();
  ledger.currentPrice = 15;
  ledger.resetHeight = OPEN_HEIGHT;
  for (let priceHeight = OPEN_HEIGHT; priceHeight <= height; priceHeight += 6) {
    ledger.priceHistory.push({ height: priceHeight, price: priceHeight === OPEN_HEIGHT ? 16 : 15 });
  }
  const stakes = [stake("a1"), stake("b2"), stake("c3", { unstakeRequestedHeight: height - 10 })];
  const digests = [];
  for (let digestHeight = OPEN_HEIGHT + 100; digestHeight <= height; digestHeight += DIGEST_INTERVAL) {
    for (const row of stakes) {
      if (row.stakeTxid === hash("b2") && digestHeight > (OPEN_HEIGHT + height) / 2) continue;
      digests.push({ stakeTxid: row.stakeTxid, height: digestHeight, stateRoot: hash("ee"), runningVersion: 3 });
    }
  }
  const nodeLedger = {
    ruleVersions: RULE_VERSIONS,
    stakes: new Map(stakes.map((row) => [row.stakeTxid, row])),
    digests,
    digestConsensusByHeight: [],
    deviantStakeTxids: [],
    firstDigestDivergence: null,
    upgradeVoting: { proposals: [], latestSignals: [], failureCooldowns: [] },
    upgradeRequired: null,
    upgradeStatus: "CURRENT",
    marketOpenedAtHeight: OPEN_HEIGHT,
    marketCandidateSinceHeight: OPEN_HEIGHT,
    params: { digestIntervalBlocks: DIGEST_INTERVAL, minimumNodes: 1, marketWarmupBlocks: 0 },
  };
  return { ledger, nodeLedger, height, stateRoot: hash("00") };
}

const wire = (value) => JSON.parse(JSON.stringify(value));

for (const height of [OPEN_HEIGHT + 20, OPEN_HEIGHT + 3_000, OPEN_HEIGHT + 20_003]) {
  test(`the trimmed /status-view gives the wallet the same answers as the full one at height ${height}`, () => {
    const snapshot = snapshotAt(height);
    const full = wire(createStatusViewRaw({ ...snapshot, network: "regtest" }));
    const trimmed = wire(statusViewRawView(snapshot, { network: "regtest" }));

    assert.equal(trimmed.market.priceHistoryCount, full.market.priceHistory.length);
    assert.deepEqual(trimmed.market.priceHistory, full.market.priceHistory.slice(-STATUS_VIEW_PRICE_RECORDS));
    assert.equal(trimmed.nodes.digestCount, full.nodes.digests.length);
    assert.ok(trimmed.nodes.digests.length <= trimmed.nodes.stakes.length);

    const fullView = buildStatusView(full, { network: "regtest", config });
    const trimmedView = buildStatusView(trimmed, { network: "regtest", config });
    for (const field of ["predictedListingHeight", "allowedRefHeights", "currentRefHeight", "previousRefHeight"]) {
      assert.deepEqual(trimmedView.market[field], fullView.market[field], field);
    }
    for (const checkHeight of [height - 300, height - 1, height, height + 1, height + 200]) {
      if (checkHeight < 0) continue;
      assert.deepEqual(
        validNodePayoutScripts(trimmedView, checkHeight),
        validNodePayoutScripts(fullView, checkHeight),
        `valid node payout scripts at ${checkHeight}`,
      );
    }
    // The newest DIGEST height of every stake is kept (relay-node-check takes the maximum per stake).
    const newest = (digests) =>
      Object.fromEntries(
        [...new Set(digests.map((row) => row.stakeTxid))].map((stakeTxid) => [
          stakeTxid,
          Math.max(...digests.filter((row) => row.stakeTxid === stakeTxid).map((row) => row.height)),
        ]),
      );
    assert.deepEqual(newest(trimmed.nodes.digests), newest(full.nodes.digests));
  });
}

test("the trimmed lists stay bounded as the chain grows", () => {
  const trimmed = wire(statusViewRawView(snapshotAt(OPEN_HEIGHT + 200_000), { network: "regtest" }));
  assert.equal(trimmed.market.priceHistory.length, STATUS_VIEW_PRICE_RECORDS);
  assert.equal(trimmed.nodes.digests.length, 3);
  assert.ok(trimmed.market.priceHistoryCount > 30_000);
  assert.ok(trimmed.nodes.digestCount > 2_000);
});

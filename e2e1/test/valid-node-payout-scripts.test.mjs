import test from "node:test";
import assert from "node:assert/strict";
import {
  validNodePayoutScripts,
  createStatusViewRaw,
  buildStatusView,
} from "../../packages/zsat-core/src/status-view-raw.mjs";
import { STATUS_DIGEST_INTERVAL_BLOCKS } from "../../packages/zsat-core/src/params/consensus.mjs";
import { accountVoucherCredits } from "../../packages/zsat-core/src/state/market-voucher-accounting.mjs";
import { createMarketLedger } from "../../packages/zsat-core/src/state/market-ledger.mjs";
import { statusView } from "../node-api/views.mjs";
import config from "../config.json" with { type: "json" };
import { ruleVersionsFor } from "../../packages/zsat-core/src/params/rule-versions.mjs";

const RULE_VERSIONS = ruleVersionsFor("regtest");

const height = 100;
const payoutScriptHex = `0014${"aa".repeat(20)}`;
const stakeTxid = "11".repeat(32);

function nodeLedger(changes = {}) {
  const stake = {
    stakeTxid,
    nodePayoutScriptHex: payoutScriptHex,
    stakedAtHeight: 1,
    unstakeCompleted: false,
    unstakeRequestedHeight: null,
    runningVersion: 1,
    ...changes.stake,
  };
  return {
    ruleVersions: RULE_VERSIONS,
    stakes: new Map([[stakeTxid, stake]]),
    digests: [{ stakeTxid, height: changes.digestHeight ?? height }],
    deviantStakeTxids: changes.deviantStakeTxids ?? [],
    upgradeRequired: changes.upgradeRequired ?? null,
    params: { digestIntervalBlocks: STATUS_DIGEST_INTERVAL_BLOCKS },
  };
}

for (const [name, changes, expected] of [
  ["valid", {}, true],
  ["outdated", { upgradeRequired: { V: 2, H: height } }, false],
  ["deviant", { deviantStakeTxids: [stakeTxid] }, false],
  ["unstaking", { stake: { unstakeRequestedHeight: height } }, false],
  ["stale digest", { digestHeight: height - STATUS_DIGEST_INTERVAL_BLOCKS - 1 }, false],
]) {
  test(`${name} payout eligibility matches voucher accounting`, () => {
    const nodes = nodeLedger(changes);
    const statusView = {
      nodes: {
        stakes: [...nodes.stakes.values()],
        digests: nodes.digests,
        deviantStakeTxids: nodes.deviantStakeTxids,
        upgradeRequired: nodes.upgradeRequired,
      },
    };
    assert.deepEqual(validNodePayoutScripts(statusView, height), {
      payoutScripts: expected ? [payoutScriptHex] : [],
      checkedDeviantAndOutdated: true,
    });
    assert.equal(
      accountVoucherCredits({
        ledger: createMarketLedger(),
        nodeLedger: nodes,
        payoutScriptHex,
        height,
        creditsSpent: 1n,
      }),
      expected,
    );
  });
}

test("legacy status view reports unchecked exclusion data", () => {
  const nodes = nodeLedger();
  const statusView = { nodes: { stakes: [...nodes.stakes.values()], digests: nodes.digests } };
  assert.deepEqual(validNodePayoutScripts(statusView, height), {
    payoutScripts: [payoutScriptHex],
    checkedDeviantAndOutdated: false,
  });
  assert.deepEqual(validNodePayoutScripts({ nodes: { ...statusView.nodes, deviantStakeTxids: [] } }, height), {
    payoutScripts: [payoutScriptHex],
    checkedDeviantAndOutdated: false,
  });
  assert.deepEqual(
    validNodePayoutScripts(
      {
        nodes: { ...statusView.nodes, deviantStakeTxids: [], upgradeRequired: null },
      },
      height,
    ),
    { payoutScripts: [payoutScriptHex], checkedDeviantAndOutdated: true },
  );
});

test("digest and upgrade activation boundaries include the passing block", () => {
  const nodes = nodeLedger({ digestHeight: height - STATUS_DIGEST_INTERVAL_BLOCKS });
  const statusView = {
    nodes: {
      stakes: [...nodes.stakes.values()],
      digests: nodes.digests,
      deviantStakeTxids: [],
      upgradeRequired: { V: 2, H: height + 1 },
    },
  };
  assert.deepEqual(validNodePayoutScripts(statusView, height), {
    payoutScripts: [payoutScriptHex],
    checkedDeviantAndOutdated: true,
  });
  assert.equal(
    accountVoucherCredits({
      ledger: createMarketLedger(),
      nodeLedger: { ruleVersions: RULE_VERSIONS, ...nodes, upgradeRequired: statusView.nodes.upgradeRequired },
      payoutScriptHex,
      height,
      creditsSpent: 1n,
    }),
    true,
  );
  assert.deepEqual(validNodePayoutScripts(statusView, height + 1), {
    payoutScripts: [],
    checkedDeviantAndOutdated: true,
  });
});

test("payout scripts are lowercase, unique, and codepoint sorted", () => {
  const nodes = nodeLedger();
  const laterTxid = "22".repeat(32);
  const duplicateTxid = "33".repeat(32);
  const earlierScript = `0014${"09".repeat(20)}`;
  nodes.stakes.set(laterTxid, {
    ...nodes.stakes.get(stakeTxid),
    stakeTxid: laterTxid,
    nodePayoutScriptHex: earlierScript.toUpperCase(),
  });
  nodes.stakes.set(duplicateTxid, {
    ...nodes.stakes.get(stakeTxid),
    stakeTxid: duplicateTxid,
  });
  nodes.digests.push({ stakeTxid: laterTxid, height });
  nodes.digests.push({ stakeTxid: duplicateTxid, height });
  assert.deepEqual(
    validNodePayoutScripts(
      {
        nodes: {
          stakes: [...nodes.stakes.values()],
          digests: nodes.digests,
          deviantStakeTxids: [],
          upgradeRequired: null,
        },
      },
      height,
    ),
    {
      payoutScripts: [earlierScript, payoutScriptHex],
      checkedDeviantAndOutdated: true,
    },
  );
});

test("invalid height and exclusion field types are rejected", () => {
  const nodes = { stakes: [], digests: [], deviantStakeTxids: [], upgradeRequired: null };
  for (const invalidHeight of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => validNodePayoutScripts({ nodes }, invalidHeight), /nonnegative safe integer/);
  }
  assert.deepEqual(validNodePayoutScripts({ nodes }, 0), {
    payoutScripts: [],
    checkedDeviantAndOutdated: true,
  });
  assert.throws(() => validNodePayoutScripts({ nodes: { ...nodes, deviantStakeTxids: null } }, 0), /deviantStakeTxids/);
  assert.throws(() => validNodePayoutScripts({ nodes: { ...nodes, upgradeRequired: [] } }, 0), /upgradeRequired/);
  assert.throws(
    () => validNodePayoutScripts({ nodes: { ...nodes, upgradeRequired: { V: "2", H: 0 } } }, 0),
    /upgradeRequired/,
  );
});

test("raw status view sorts merged deviant IDs and carries upgrade requirement to wallet", () => {
  const nodes = nodeLedger();
  nodes.deviantStakeTxids = ["BB".repeat(32), "AA".repeat(32)];
  nodes.deviantStakeTxidSet = new Set(["aa".repeat(32), "CC".repeat(32)]);
  nodes.upgradeRequired = { V: 2, H: 100 };
  const raw = createStatusViewRaw({
    ledger: createMarketLedger(),
    nodeLedger: nodes,
    height,
    stateRoot: "dd".repeat(32),
    network: "regtest",
  });
  assert.deepEqual(raw.nodes.deviantStakeTxids, ["aa".repeat(32), "bb".repeat(32), "cc".repeat(32)]);
  assert.deepEqual(raw.nodes.upgradeRequired, { V: 2, H: 100 });
  const built = buildStatusView(raw, { network: "regtest", config });
  assert.deepEqual(built.nodes.deviantStakeTxids, raw.nodes.deviantStakeTxids);
  assert.deepEqual(built.nodes.upgradeRequired, { V: 2, H: 100 });
  const nodeStatus = statusView(
    {
      ledger: createMarketLedger(),
      nodeLedger: nodes,
      height,
      stateRoot: "dd".repeat(32),
    },
    { network: "regtest", proofKeySha256: {} },
  );
  assert.deepEqual(nodeStatus.nodes, {
    deviantStakeTxids: ["aa".repeat(32), "bb".repeat(32), "cc".repeat(32)],
    upgradeRequired: { V: 2, H: 100 },
  });
});

test("raw status view lists each open listing with its assigned stake and node payout script", () => {
  const ledger = createMarketLedger();
  const listingRow = (id, assignedStakeTxid, nodePayoutScriptHex) => ({
    id,
    assignedStakeTxid,
    nodePayoutScriptHex,
    sellerRefundPk: "7",
    sellerRefundViewPkHex: "ee".repeat(32),
    rulesVersion: 1,
    lots: [
      {
        lotIndex: 0,
        valueAtomic: 1000n,
        unitPriceSats: 80,
        status: "open",
        anchorOutpoint: `${id}:1`,
        anchorScriptHex: `5120${"cc".repeat(32)}`,
      },
    ],
  });
  const noReferrerScriptHex = `0014${"55".repeat(20)}`;
  ledger.listings.set("a1".repeat(32), listingRow("a1".repeat(32), stakeTxid, payoutScriptHex));
  ledger.listings.set("a2".repeat(32), listingRow("a2".repeat(32), null, noReferrerScriptHex));
  const raw = createStatusViewRaw({
    ledger,
    nodeLedger: nodeLedger(),
    height,
    stateRoot: "dd".repeat(32),
    network: "regtest",
  });
  assert.deepEqual(
    raw.market.listings.map((listing) => [listing.id, listing.assignedStakeTxid, listing.nodePayoutScriptHex]),
    [
      ["a1".repeat(32), stakeTxid, payoutScriptHex],
      ["a2".repeat(32), null, noReferrerScriptHex],
    ],
  );
  const built = buildStatusView(raw, { network: "regtest", config });
  assert.equal(built.market.listings[1].assignedStakeTxid, null);
  assert.equal(built.market.listings[1].nodePayoutScriptHex, noReferrerScriptHex);
});

test("raw status view keeps upgrade_expired lots with their status so sellers can still see and CANCEL them", () => {
  const ledger = createMarketLedger();
  const lot = (id, lotIndex, status) => ({
    lotIndex,
    valueAtomic: 1000n,
    unitPriceSats: 80,
    status,
    anchorOutpoint: { txid: id, vout: lotIndex + 1 },
    anchorScriptHex: `5120${"cc".repeat(32)}`,
  });
  const listingRow = (id, statuses) => ({
    id,
    assignedStakeTxid: stakeTxid,
    nodePayoutScriptHex: payoutScriptHex,
    sellerRefundPk: "7",
    sellerRefundViewPkHex: "ee".repeat(32),
    rulesVersion: 1,
    lots: statuses.map((status, lotIndex) => lot(id, lotIndex, status)),
  });
  ledger.listings.set("b1".repeat(32), listingRow("b1".repeat(32), ["open", "upgrade_expired", "sold", "refunded"]));
  ledger.listings.set("b2".repeat(32), listingRow("b2".repeat(32), ["upgrade_expired"]));
  ledger.listings.set("b3".repeat(32), listingRow("b3".repeat(32), ["sold", "refunded"]));
  const raw = createStatusViewRaw({
    ledger,
    nodeLedger: nodeLedger(),
    height,
    stateRoot: "dd".repeat(32),
    network: "regtest",
  });
  const rows = (view) =>
    view.market.listings.map((listing) => [listing.id, listing.lots.map((row) => [row.lotIndex, row.status])]);
  assert.deepEqual(rows(raw), [
    [
      "b1".repeat(32),
      [
        [0, "open"],
        [1, "upgrade_expired"],
      ],
    ],
    ["b2".repeat(32), [[0, "upgrade_expired"]]],
  ]);
  const built = buildStatusView(raw, { network: "regtest", config });
  assert.deepEqual(rows(built), rows(raw));
});

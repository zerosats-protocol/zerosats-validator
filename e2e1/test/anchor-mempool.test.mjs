import test from "node:test";
import assert from "node:assert/strict";
import {
  ANCHOR_MEMPOOL_BATCH_SIZE,
  ANCHOR_MEMPOOL_FRESHNESS_MILLISECONDS,
  ANCHOR_MEMPOOL_REFRESH_MILLISECONDS,
  createAnchorMempoolTracker,
  openLotAnchors,
} from "../node-api/anchor-mempool.mjs";
import { marketLotsView } from "../node-api/views.mjs";
import { isBuyableLotStatus } from "../../packages/zsat-core/src/state/market-ledger.mjs";

const listingTxid = "aa".repeat(32);
const anchorTxid = "bb".repeat(32);
const spendingTxid = "cc".repeat(32);

function anchors(count) {
  return Array.from({ length: count }, (_, index) => ({ listingTxid, lotIndex: index, txid: anchorTxid, vout: index }));
}

// A fake bitcoind: every outpoint whose vout is in `spentVouts` is spent by spendingTxid.
function fakeRpc({ spentVouts = [], error = null } = {}) {
  const calls = [];
  return {
    calls,
    async call(method, params) {
      calls.push({ method, count: params[0].length });
      if (error) throw error;
      return params[0].map(({ txid, vout }) =>
        spentVouts.includes(vout) ? { txid, vout, spendingtxid: spendingTxid } : { txid, vout },
      );
    },
  };
}

function tracker({ rpc, openAnchors = anchors(2), clock = { now: 1_000_000 }, logs = [] }) {
  return createAnchorMempoolTracker({
    rpc,
    readOpenAnchors: async () => openAnchors,
    now: () => clock.now,
    log: (message) => logs.push(message),
  });
}

test("a fresh cache reports a spent anchor with its spending txid and an unspent anchor as false", async () => {
  const mempool = tracker({ rpc: fakeRpc({ spentVouts: [1] }) });
  await mempool.refreshIfDue({ height: 10 });
  assert.deepEqual(mempool.lotFields(listingTxid, 0), { anchorSpentInMempool: false });
  assert.deepEqual(mempool.lotFields(listingTxid, 1), {
    anchorSpentInMempool: true,
    anchorSpendingTxid: spendingTxid,
  });
  assert.deepEqual(mempool.lotFields(listingTxid, 2), {});
});

test("a cache older than the freshness limit omits the fields instead of reporting false", async () => {
  const clock = { now: 1_000_000 };
  const mempool = tracker({ rpc: fakeRpc(), clock });
  await mempool.refreshIfDue({ height: 10 });
  clock.now += ANCHOR_MEMPOOL_FRESHNESS_MILLISECONDS;
  assert.deepEqual(mempool.lotFields(listingTxid, 0), { anchorSpentInMempool: false });
  clock.now += 1;
  assert.deepEqual(mempool.lotFields(listingTxid, 0), {});
});

test("an RPC failure leaves the fields omitted and is logged once", async () => {
  const logs = [];
  const clock = { now: 1_000_000 };
  const failure = Object.assign(new Error("connect ECONNREFUSED"), { code: "BITCOIND_RPC_TRANSPORT" });
  const mempool = tracker({ rpc: fakeRpc({ error: failure }), clock, logs });
  await mempool.refreshIfDue({ height: 10 });
  await mempool.refreshIfDue({ height: 11 });
  assert.deepEqual(mempool.lotFields(listingTxid, 0), {});
  assert.deepEqual(logs, ["zerosats node: anchor mempool refresh failed: connect ECONNREFUSED"]);
});

test("a bitcoind without gettxspendingprevout omits the fields and logs that once", async () => {
  const logs = [];
  const notFound = Object.assign(new Error("Method not found"), { code: -32601 });
  const mempool = tracker({ rpc: fakeRpc({ error: notFound }), logs });
  await mempool.refreshIfDue({ height: 10 });
  await mempool.refreshIfDue({ height: 11 });
  assert.deepEqual(mempool.lotFields(listingTxid, 0), {});
  assert.deepEqual(logs, ["zerosats node: bitcoind has no gettxspendingprevout; anchor mempool status omitted"]);
});

test("a malformed answer is a failed refresh, not a report", async () => {
  const logs = [];
  const rpc = {
    async call(method, params) {
      return params[0].map(({ txid, vout }) => ({ txid, vout, spendingtxid: "not-a-txid" }));
    },
  };
  const mempool = tracker({ rpc, logs });
  await mempool.refreshIfDue({ height: 10 });
  assert.deepEqual(mempool.lotFields(listingTxid, 0), {});
  assert.deepEqual(logs, [
    "zerosats node: anchor mempool refresh failed: gettxspendingprevout returned a malformed txid",
  ]);
});

test("outpoints are queried in batches", async () => {
  const rpc = fakeRpc();
  const mempool = tracker({ rpc, openAnchors: anchors(ANCHOR_MEMPOOL_BATCH_SIZE + 5) });
  await mempool.refreshIfDue({ height: 10 });
  assert.deepEqual(
    rpc.calls.map(({ count }) => count),
    [ANCHOR_MEMPOOL_BATCH_SIZE, 5],
  );
});

test("a new tip refreshes at once; the same tip waits for the refresh interval", async () => {
  const rpc = fakeRpc();
  const clock = { now: 1_000_000 };
  const mempool = tracker({ rpc, clock });
  await mempool.refreshIfDue({ height: 10 });
  await mempool.refreshIfDue({ height: 10 });
  assert.equal(rpc.calls.length, 1);
  await mempool.refreshIfDue({ height: 11 });
  assert.equal(rpc.calls.length, 2);
  clock.now += ANCHOR_MEMPOOL_REFRESH_MILLISECONDS;
  await mempool.refreshIfDue({ height: 11 });
  assert.equal(rpc.calls.length, 3);
});

test("a refresh already in progress is not started again", async () => {
  let release;
  const rpc = {
    calls: 0,
    async call(method, params) {
      this.calls += 1;
      await new Promise((resolve) => (release = resolve));
      return params[0].map(({ txid, vout }) => ({ txid, vout }));
    },
  };
  const mempool = tracker({ rpc });
  const first = mempool.refreshIfDue({ height: 10 });
  await new Promise((resolve) => setImmediate(resolve));
  await mempool.refreshIfDue({ height: 11 });
  release();
  await first;
  assert.equal(rpc.calls, 1);
});

test("reading the lot view calls no RPC; it only reads the cache", async () => {
  const rpc = fakeRpc({ spentVouts: [0] });
  const mempool = tracker({ rpc, openAnchors: anchors(1) });
  await mempool.refreshIfDue({ height: 10 });
  const callsBefore = rpc.calls.length;
  const snapshot = {
    height: 10,
    ledger: {
      listings: new Map([
        [
          listingTxid,
          {
            id: listingTxid,
            nodePayoutScriptHex: null,
            lots: [
              {
                lotIndex: 0,
                status: "open",
                unitPriceSats: 100,
                priceSats: "1000",
                valueAtomic: "10",
                anchorOutpoint: { txid: anchorTxid, vout: 0 },
              },
            ],
          },
        ],
      ]),
    },
  };
  const view = marketLotsView(snapshot, { limit: 10, anchorMempool: mempool });
  assert.equal(rpc.calls.length, callsBefore);
  assert.equal(view.lots[0].anchorSpentInMempool, true);
  assert.equal(view.lots[0].anchorSpendingTxid, spendingTxid);
  assert.deepEqual(openLotAnchors(snapshot, isBuyableLotStatus), [
    { listingTxid, lotIndex: 0, txid: anchorTxid, vout: 0 },
  ]);
  const withoutTracker = marketLotsView(snapshot, { limit: 10 });
  assert.equal(Object.hasOwn(withoutTracker.lots[0], "anchorSpentInMempool"), false);
});

test("a failed refresh after a success stops reporting at once, and recovery is logged once", async () => {
  const logs = [];
  const clock = { now: 1_000_000 };
  const failure = Object.assign(new Error("connect ECONNREFUSED"), { code: "BITCOIND_RPC_TRANSPORT" });
  let failing = false;
  const rpc = {
    async call(method, params) {
      if (failing) throw failure;
      return params[0].map(({ txid, vout }) => ({ txid, vout }));
    },
  };
  const mempool = tracker({ rpc, clock, logs });
  await mempool.refreshIfDue({ height: 10 });
  assert.deepEqual(mempool.lotFields(listingTxid, 0), { anchorSpentInMempool: false });
  failing = true;
  await mempool.refreshIfDue({ height: 11 });
  assert.deepEqual(mempool.lotFields(listingTxid, 0), {});
  failing = false;
  await mempool.refreshIfDue({ height: 12 });
  assert.deepEqual(mempool.lotFields(listingTxid, 0), { anchorSpentInMempool: false });
  assert.deepEqual(logs, [
    "zerosats node: anchor mempool refresh failed: connect ECONNREFUSED",
    "zerosats node: anchor mempool refresh recovered",
  ]);
  // After recovery the same failure kind is logged again if it returns.
  failing = true;
  await mempool.refreshIfDue({ height: 13 });
  assert.equal(logs.at(-1), "zerosats node: anchor mempool refresh failed: connect ECONNREFUSED");
});

// M14: /market/price sends only the newest price records, so the answer stays bounded as the chain grows. The
// window is a view of the ledger's lists and never changes them.
import test from "node:test";
import assert from "node:assert/strict";
import { createMarketLedger } from "../../packages/zsat-core/src/state/market-ledger.mjs";
import { DEFAULT_PRICE_RECORDS_PER_VIEW, MAX_PRICE_RECORDS_PER_VIEW, marketPriceView } from "../node-api/views.mjs";

const OPEN_HEIGHT = 1_000;

// A ledger whose market opened at OPEN_HEIGHT and evaluated the price every 6 blocks `evaluations` times.
function snapshotWithPriceRecords(evaluations) {
  const ledger = createMarketLedger();
  ledger.currentPrice = 15;
  ledger.resetHeight = OPEN_HEIGHT;
  ledger.priceHistory.push({ height: OPEN_HEIGHT, price: 16 });
  ledger.priceEvents.push({ height: OPEN_HEIGHT, from: null, to: 16, trigger: "market_open_last_mint_stage" });
  for (let index = 1; index <= evaluations; index += 1) {
    const height = OPEN_HEIGHT + 6 * index;
    ledger.priceHistory.push({ height, price: 15 });
    if (index % 10 === 0) ledger.priceEvents.push({ height, from: 16, to: 15, trigger: "36_block_no_buyer_timeout" });
  }
  return { height: OPEN_HEIGHT + 6 * evaluations + 3, ledger };
}

test("the default /market/price answer holds the newest 2016 price records and the full counts", () => {
  const snapshot = snapshotWithPriceRecords(3_000);
  const view = marketPriceView(snapshot);
  assert.equal(DEFAULT_PRICE_RECORDS_PER_VIEW, 2016);
  assert.equal(view.priceHistory.length, 2016);
  assert.deepEqual(view.priceHistory, snapshot.ledger.priceHistory.slice(-2016));
  assert.equal(view.priceHistoryCount, 3_001);
  assert.equal(view.priceHistoryTruncated, true);
  // 301 events: fewer than the window, so all of them are sent.
  assert.equal(view.priceEvents.length, 301);
  assert.equal(view.priceEventsCount, 301);
  assert.equal(view.priceEventsTruncated, false);
  // The window never changes the ledger.
  assert.equal(snapshot.ledger.priceHistory.length, 3_001);
});

test("a short history is sent whole and is not marked truncated", () => {
  const snapshot = snapshotWithPriceRecords(5);
  const view = marketPriceView(snapshot);
  assert.deepEqual(view.priceHistory, snapshot.ledger.priceHistory);
  assert.equal(view.priceHistoryTruncated, false);
  assert.equal(view.priceHistoryCount, 6);
});

test("historyFrom and historyLimit select the newest records at or above a height", () => {
  const snapshot = snapshotWithPriceRecords(100);
  const fromHeight = OPEN_HEIGHT + 6 * 90;
  const view = marketPriceView(snapshot, { historyFrom: fromHeight, historyLimit: MAX_PRICE_RECORDS_PER_VIEW });
  assert.deepEqual(
    view.priceHistory.map((row) => row.height),
    Array.from({ length: 11 }, (_, index) => fromHeight + 6 * index),
  );
  assert.equal(view.priceHistoryTruncated, true);
  assert.deepEqual(
    view.priceEvents.map((row) => row.height),
    [fromHeight, fromHeight + 60],
  );
  const newestThree = marketPriceView(snapshot, { historyLimit: 3 });
  assert.deepEqual(
    newestThree.priceHistory.map((row) => row.height),
    [OPEN_HEIGHT + 6 * 98, OPEN_HEIGHT + 6 * 99, OPEN_HEIGHT + 6 * 100],
  );
  const pastTheEnd = marketPriceView(snapshot, { historyFrom: snapshot.height + 1 });
  assert.deepEqual(pastTheEnd.priceHistory, []);
  assert.deepEqual(pastTheEnd.priceEvents, []);
  assert.equal(pastTheEnd.priceHistoryCount, 101);
});

test("every window keeps what the frontend checks: height order, no record past the answer's height", () => {
  const snapshot = snapshotWithPriceRecords(3_000);
  for (const options of [{}, { historyLimit: 1 }, { historyFrom: OPEN_HEIGHT + 1 }]) {
    const view = marketPriceView(snapshot, options);
    for (const records of [view.priceHistory, view.priceEvents]) {
      for (let index = 1; index < records.length; index += 1) {
        assert.ok(records[index].height >= records[index - 1].height);
      }
      assert.ok(records.every((row) => row.height <= view.height));
    }
  }
});

test("the answer is null before the first block, as before", () => {
  assert.equal(marketPriceView({ height: -1, ledger: createMarketLedger() }), null);
});

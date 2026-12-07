import test from "node:test";
import assert from "node:assert/strict";
import {
  limitPriceDownshift,
  prunePriceDownshifts,
} from "../../packages/zsat-core/src/state/market-price-rate-limit.mjs";
import {
  firstPriceEvaluationAtOrAfter,
  isPriceEvaluationHeight,
  priceDownshiftBudget,
} from "../../packages/zsat-core/src/rules/price-evaluation.mjs";
import { replayMarketBlocksForTesting } from "./helpers/market-replay-testing.mjs";
import { createMarketLedger } from "../../packages/zsat-core/src/state/market-ledger.mjs";

test("price downshift limit allows six ticks and blocks the seventh in the inclusive window", () => {
  let history = [];
  let currentPrice = 120;
  for (let index = 1; index <= 6; index += 1) {
    const nextPrice = [110, 100, 95, 90, 85, 80][index - 1];
    const result = limitPriceDownshift({
      history,
      height: index * 6,
      fromPrice: currentPrice,
      requestedPrice: nextPrice,
    });
    assert.equal(result.toPrice, nextPrice);
    assert.equal(result.rateLimited, false);
    history = result.history;
    currentPrice = nextPrice;
  }
  const seventh = limitPriceDownshift({ history, height: 42, fromPrice: 80, requestedPrice: 75 });
  assert.equal(seventh.toPrice, 80);
  assert.equal(seventh.rateLimited, true);
});

test("price downshift window expires height 1 at height 145 and counts timeout and sale drops together", () => {
  const history = Array.from({ length: 6 }, (_, index) => ({ height: index + 1, ticks: 1 }));
  const at144 = limitPriceDownshift({ history, height: 144, fromPrice: 120, requestedPrice: 110 });
  assert.equal(at144.toPrice, 120);
  const activeAt145 = prunePriceDownshifts(history, 145);
  const at145 = limitPriceDownshift({ history: activeAt145, height: 145, fromPrice: 120, requestedPrice: 110 });
  assert.equal(at145.toPrice, 110);
  assert.deepEqual(at145.history, [
    { height: 2, ticks: 1 },
    { height: 3, ticks: 1 },
    { height: 4, ticks: 1 },
    { height: 5, ticks: 1 },
    { height: 6, ticks: 1 },
    { height: 145, ticks: 1 },
  ]);
});

test("price increases bypass the downshift limiter", () => {
  const history = Array.from({ length: 6 }, (_, index) => ({ height: index + 1, ticks: 1 }));
  const result = limitPriceDownshift({ history, height: 42, fromPrice: 100, requestedPrice: 110 });
  assert.equal(result.toPrice, 110);
  assert.equal(result.rateLimited, false);
  assert.equal(result.history.length, 6);
});

test("pruning preserves the same history array until a record leaves the window", () => {
  const history = [{ height: 2, ticks: 1 }];
  assert.equal(prunePriceDownshifts(history, 145), history);
  const pruned = prunePriceDownshifts(history, 146);
  assert.deepEqual(pruned, []);
  assert.notEqual(pruned, history);
});

test("price downshift budget shares the inclusive window and refuses records above the height", () => {
  const history = [
    { height: 1, ticks: 2 },
    { height: 2, ticks: 2 },
    { height: 10, ticks: 1 },
    { height: 11, ticks: 6 },
  ];
  assert.throws(() => priceDownshiftBudget(history, 10), /price downshift history holds a record above height 10/);
  assert.deepEqual(priceDownshiftBudget(history.slice(0, 3), 10), {
    records: history.slice(0, 3),
    usedTicks: 5,
    remainingTicks: 1,
    nextPriceDownAllowedHeight: 10,
  });
  assert.deepEqual(priceDownshiftBudget([{ height: 1, ticks: 6 }], 144), {
    records: [{ height: 1, ticks: 6 }],
    usedTicks: 6,
    remainingTicks: 0,
    nextPriceDownAllowedHeight: 145,
  });
});

test("checkpoint accepts null downshift history and rejects a record at the first replay height", async () => {
  const load = (priceDownshifts, height) => {
    const initialLedger = createMarketLedger();
    initialLedger.circulatingAtomic = 0n;
    initialLedger.shieldedPoolAtomic = 0n;
    initialLedger.priceDownshifts = priceDownshifts;
    return replayMarketBlocksForTesting({
      blocks: [{ height, transactions: [] }],
      config: { mint: {}, market: { opening_price_fallback_unit_price: 10 } },
      initialLedger,
    });
  };
  await assert.rejects(load([{ height: 10, ticks: 1 }], 10), {
    name: "TypeError",
    message: /priceDownshifts/,
  });
  const loaded = await load(null, 10);
  assert.deepEqual(loaded.ledger.priceDownshifts, []);
  const tipRecord = await load([{ height: 9, ticks: 1 }], 10);
  assert.deepEqual(tipRecord.ledger.priceDownshifts, [{ height: 9, ticks: 1 }]);
});

test("a replay keeps its own copy of the checkpoint downshift history", async () => {
  const initialLedger = createMarketLedger();
  initialLedger.circulatingAtomic = 0n;
  initialLedger.shieldedPoolAtomic = 0n;
  initialLedger.priceDownshifts = [{ height: 9, ticks: 1 }];
  const replay = await replayMarketBlocksForTesting({
    blocks: [{ height: 10, transactions: [] }],
    config: { mint: {}, market: { opening_price_fallback_unit_price: 10 } },
    initialLedger,
  });
  assert.notEqual(replay.ledger.priceDownshifts, initialLedger.priceDownshifts);
  assert.notEqual(replay.ledger.priceDownshifts[0], initialLedger.priceDownshifts[0]);
  assert.deepEqual(replay.ledger.priceDownshifts, [{ height: 9, ticks: 1 }]);
});

test("the price evaluation grid is one definition for consensus and the view", () => {
  assert.deepEqual([0, 5, 6, 7, 12].map(isPriceEvaluationHeight), [true, false, true, false, true]);
  assert.deepEqual([0, 1, 6, 7, 11, 12].map(firstPriceEvaluationAtOrAfter), [0, 6, 6, 12, 12, 12]);
});

test("checkpoint initialization rejects malformed price downshift history", async () => {
  const invalidHistories = [
    [{ height: -1, ticks: 1 }],
    [{ height: Number.MAX_SAFE_INTEGER + 1, ticks: 1 }],
    { height: 1, ticks: 1 },
    [{ height: 1.5, ticks: 1 }],
    [{ height: 1, ticks: 0 }],
    [{ height: 1, ticks: 7 }],
    [
      { height: 2, ticks: 1 },
      { height: 1, ticks: 1 },
    ],
    [
      { height: 1, ticks: 4 },
      { height: 2, ticks: 3 },
    ],
    Array.from({ length: 7 }, (_, index) => ({ height: index + 1, ticks: 1 })),
  ];
  for (const priceDownshifts of invalidHistories) {
    await assert.rejects(
      replayMarketBlocksForTesting({
        blocks: [],
        config: { mint: {}, market: { opening_price_fallback_unit_price: 10 } },
        initialLedger: { circulatingAtomic: 0n, shieldedPoolAtomic: 0n, priceDownshifts },
      }),
      { name: "TypeError", message: /priceDownshifts/ },
    );
  }
  const validLedger = createMarketLedger();
  validLedger.circulatingAtomic = 0n;
  validLedger.shieldedPoolAtomic = 0n;
  validLedger.priceDownshifts = [{ height: 0, ticks: 6 }];
  const validCheckpoint = await replayMarketBlocksForTesting({
    blocks: [],
    config: { mint: {}, market: { opening_price_fallback_unit_price: 10 } },
    initialLedger: validLedger,
  });
  assert.deepEqual(validCheckpoint.ledger.priceDownshifts, [{ height: 0, ticks: 6 }]);
});

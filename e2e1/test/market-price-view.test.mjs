import test from "node:test";
import assert from "node:assert/strict";
import { getMarketPriceView } from "../src/market-price-view.mjs";

test("price view reports evaluation, timeout, open quantities, and validator burn quote", () => {
  const ledger = {
    currentPrice: 120,
    resetHeight: 7,
    priceHistory: [{ height: 1, price: 120 }],
    priceEvents: [],
    listings: new Map([
      [
        "a",
        {
          lots: [
            { status: "open", unitPriceSats: 120, valueAtomic: "100000000000" },
            { status: "sold", unitPriceSats: 120, valueAtomic: "100000000000" },
          ],
        },
      ],
      ["b", { lots: [{ status: "open", unitPriceSats: 110, valueAtomic: "200000000000" }] }],
    ]),
  };
  assert.deepEqual(getMarketPriceView({ ledger, height: 10, prices: [110, 120, 130] }), {
    height: 10,
    currentPrice: 120,
    resetHeight: 7,
    nextEvaluationHeight: 12,
    timeoutPriceDropHeight: 48,
    priceDownTicksRemaining: 6,
    nextPriceDownAllowedHeight: 10,
    openLotAtomicByPrice: { 110: "200000000000", 120: "100000000000" },
    burnBpsAtPrice: { 110: 833, 120: 0, 130: 0 },
    priceHistory: [{ height: 1, price: 120 }],
    priceEvents: [],
  });
});

test("price view delays timeout drop until a downshift slot becomes available", () => {
  const ledger = {
    currentPrice: 120,
    resetHeight: 7,
    priceDownshifts: Array.from({ length: 6 }, (_, index) => ({ height: index + 1, ticks: 1 })),
    listings: new Map([["a", { lots: [{ status: "open", unitPriceSats: 120, valueAtomic: "1" }] }]]),
  };
  const priceView = getMarketPriceView({ ledger, height: 10 });
  assert.equal(priceView.priceDownTicksRemaining, 0);
  assert.equal(priceView.nextPriceDownAllowedHeight, 145);
  assert.equal(priceView.timeoutPriceDropHeight, 150);
});

test("price view reports the next evaluation when the timeout evaluation has passed", () => {
  const ledger = {
    currentPrice: 120,
    resetHeight: 7,
    priceDownshifts: [],
    listings: new Map([["a", { lots: [{ status: "open", unitPriceSats: 120, valueAtomic: "1" }] }]]),
  };
  const priceView = getMarketPriceView({ ledger, height: 50 });
  assert.equal(priceView.timeoutPriceDropHeight, 54);
});

import test from "node:test";
import assert from "node:assert/strict";
import {
  quoteMarketBuy,
  allocateMarketBuyPayouts,
  splitLotGross,
  validateMarketBuy,
  extractBuyerPayerInput,
  validateMarketReferralBinding,
  quoteCurrentPriceListingBurn,
  listingBurnBps,
  validateMinimumBuyTotal,
} from "../src/market-policy.mjs";
import { MarketState, createListing } from "./helpers/market-policy-test-utils.mjs";
import { lotAmountSats } from "../src/price-ticks.mjs";

const baseRules = {
  version: 1,
  sellerFeeBps: 800,
  sellerPayoutBps: 9200,
  referrerFeeBps: 500,
  nodeFeeBps: 300,
  fixedNodeFeeSats: 2500,
  anchorRefundSats: 330,
  dustThresholdSats: 546,
};

test("08f listing burn follows exact discounted-price basis points and floors atomic burn", () => {
  const examples = [
    [40, 38, 500n],
    [40, 30, 2_500n],
    [40, 19, 5_000n],
    [10, 9, 1_000n],
    [5, 4, 2_000n],
    [120, 119, 83n],
    [40, 40, 0n],
    [40, 41, 0n],
  ];
  for (const [currentPrice, unitPrice, expected] of examples) {
    assert.equal(listingBurnBps(unitPrice, currentPrice), expected, `${unitPrice}/${currentPrice}`);
  }
  const quote = quoteCurrentPriceListingBurn({
    currentPrice: 40,
    lots: [{ valueAtomic: "263157894737", unitPriceSats: 38 }],
  });
  assert.equal(quote.burnsAtomic[0], "13157894736");
});

test("consensus BUY total boundary is 12,500 sats", () => {
  assert.throws(() => validateMinimumBuyTotal(12_499), /buy_below_minimum_total/);
  assert.equal(validateMinimumBuyTotal(12_500), true);
  assert.equal(Math.floor((12_500 * 500) / 10_000), 625);
});

test("LIST minimum lot boundary is 100,000 sats", () => {
  const lot = { valueAtomic: "9999900000000", unitPriceSats: 1 };
  assert.throws(
    () =>
      quoteCurrentPriceListingBurn({
        currentPrice: 1,
        lots: [lot],
        minLotPriceSats: 100_000,
      }),
    /below the minimum/,
  );
  lot.valueAtomic = "10000000000000";
  assert.doesNotThrow(() =>
    quoteCurrentPriceListingBurn({
      currentPrice: 1,
      lots: [lot],
      minLotPriceSats: 100_000,
    }),
  );
});

test("buy quote enforces exact k anchor refunds and 92/5/3 percent split plus fixed fee", () => {
  for (const k of [1, 20]) {
    const lotGrossSats = Array(k).fill(125_000);
    const q = quoteMarketBuy({
      grossSats: 125_000 * k,
      k,
      lotGrossSats,
      hasReferrer: true,
      rules: baseRules,
    });
    assert.equal(q.sellerSats, 115_000 * k);
    assert.equal(q.referrerSats, 6_250 * k);
    assert.equal(q.nodeSats, 3_750 * k);
    assert.deepEqual(q.anchorRefunds, Array(k).fill(330));
    assert.equal(q.fixedNodeFeeSats, 2500);
    assert.equal(
      validateMarketBuy(q, q.outputs, {
        grossSats: 125_000 * k,
        k,
        lotGrossSats,
        hasReferrer: true,
        rules: baseRules,
      }).ok,
      true,
    );
  }
  assert.throws(
    () =>
      quoteMarketBuy({
        grossSats: 125_000,
        k: 21,
        hasReferrer: true,
        rules: baseRules,
      }),
    /\[1, 20\]/,
  );
});

test("percentage fee fractions round down and sats remainder goes to the seller", () => {
  const q = quoteMarketBuy({
    grossSats: 11_001,
    k: 1,
    hasReferrer: true,
    rules: baseRules,
  });
  assert.equal(q.referrerSats, 550);
  assert.equal(q.nodeSats, 330);
  assert.equal(q.sellerSats, 10_121);
  assert.equal(q.sellerSats + q.referrerSats + q.nodeSats, 11_001);
  assert.equal(q.fixedNodeFeeSats, 2_500);
  assert.equal(q.sellerSats + q.referrerSats + q.nodeSats + q.fixedNodeFeeSats, 13_501);
});

test("V2: every lot is split on its own and the outputs add up to the gross", () => {
  const single = splitLotGross(12_501, baseRules);
  assert.deepEqual(single, { grossSats: 12_501n, sellerSats: 11_501n, referralShareSats: 625n, nodeShareSats: 375n });
  // 12,519 is where per-lot and whole-BUY rounding differ: 5% is 625.95 and 3% is 375.57 per lot.
  for (const [lotGrossSats, referrerSats, nodeSats] of [
    [[12_501, 12_503], 1_250, 750],
    [[12_519, 12_519], 1_250, 750],
  ]) {
    const grossSats = lotGrossSats.reduce((sum, gross) => sum + gross, 0);
    const quote = quoteMarketBuy({ grossSats, k: 2, lotGrossSats, hasReferrer: true, rules: baseRules });
    assert.equal(quote.referrerSats, referrerSats);
    assert.equal(quote.nodeSats, nodeSats);
    assert.equal(quote.sellerSats + quote.referrerSats + quote.nodeSats, grossSats);
    const noReferrer = quoteMarketBuy({ k: 2, lotGrossSats, hasReferrer: false, rules: baseRules });
    assert.equal(noReferrer.noReferrerSats, referrerSats);
    assert.equal(noReferrer.sellerSats + noReferrer.noReferrerSats + noReferrer.nodeSats, grossSats);
  }
  assert.throws(
    () => quoteMarketBuy({ grossSats: 25_038, k: 2, hasReferrer: true, rules: baseRules }),
    /needs lotGrossSats for a BUY of more than one lot/,
  );
  assert.throws(
    () =>
      quoteMarketBuy({ grossSats: 25_000, k: 2, lotGrossSats: [12_519, 12_519], hasReferrer: true, rules: baseRules }),
    /grossSats must equal the sum of lotGrossSats/,
  );
});

test("V2: per-lot seller payouts and per-node fees come from the same per-lot split", () => {
  const payout = allocateMarketBuyPayouts({
    grossSats: 37_557n,
    sellerGrossSats: [12_519n, 12_519n, 12_519n],
    nodeGroupIndexByLot: [0, 1, 0],
    hasReferrer: true,
    rules: baseRules,
  });
  assert.deepEqual(payout.sellerSatsByLot, [11_519n, 11_519n, 11_519n]);
  assert.deepEqual(payout.nodeSatsByGroup, [750n, 375n]);
  assert.equal(payout.quote.referrerSats, 1_875);
  const paid = payout.sellerSatsByLot.reduce((sum, sats) => sum + sats, 0n) + 750n + 375n + 1_875n;
  assert.equal(paid, 37_557n);
  assert.throws(
    () =>
      allocateMarketBuyPayouts({
        grossSats: 25_038n,
        sellerGrossSats: [12_519n, 12_519n],
        nodeGroupIndexByLot: [1, 0],
        hasReferrer: true,
        rules: baseRules,
      }),
    /numbered by first appearance/,
  );
  // A referral share below dust is paid to lot 0's node instead.
  const dust = allocateMarketBuyPayouts({
    grossSats: 10_000n,
    sellerGrossSats: [10_000n],
    nodeGroupIndexByLot: [0],
    hasReferrer: true,
    rules: baseRules,
  });
  assert.equal(dust.quote.referrerSats, 0);
  assert.deepEqual(dust.nodeSatsByGroup, [800n]);
  assert.deepEqual(dust.sellerSatsByLot, [9_200n]);
});

test("buy validation rejects missing and one-satoshi-short required outputs", () => {
  const context = {
    grossSats: 125_000,
    k: 1,
    hasReferrer: true,
    rules: baseRules,
  };
  const q = quoteMarketBuy(context);
  assert.equal(validateMarketBuy(q, q.outputs.slice(1), context).ok, false);
  const short = q.outputs.map((x) => ({ ...x }));
  short.find((x) => x.role === "node_fee").sats -= 1;
  assert.equal(validateMarketBuy(q, short, context).ok, false);
});

test("dust referral allocation is merged into node output; standalone dust is invalid", () => {
  const context = {
    grossSats: 10_000,
    k: 1,
    hasReferrer: true,
    rules: baseRules,
  };
  const q = quoteMarketBuy(context);
  assert.equal(q.referrerSats, 0);
  assert.equal(q.nodeSats, 800);
  assert.equal(q.mergedReferralDustSats, 500);
  const standalone = [...q.outputs, { role: "referrer", sats: 500 }];
  assert.equal(validateMarketBuy(q, standalone, context).ok, false);
});

test("without referrer, 3 percent goes to node and 5 percent to the designated wallet", () => {
  const q = quoteMarketBuy({
    grossSats: 125_000,
    k: 1,
    hasReferrer: false,
    rules: baseRules,
  });
  assert.equal(q.sellerSats, 115_000);
  assert.equal(q.referrerSats, 0);
  assert.equal(q.nodeSats, 3_750);
  assert.equal(q.noReferrerSats, 6_250);
  assert.equal(q.outputs.find((x) => x.role === "no_referrer").sats, 6_250);
});

test("listing snapshots rule version and its presigned anchor payout terms", () => {
  const listing = createListing({
    id: "listing-1",
    sellerPk: "seller",
    grossSatsPerShare: 125_000,
    parts: 8,
    shareTable: Array(8).fill(125_000),
    rules: baseRules,
  });
  const upgraded = { ...baseRules, version: 2, nodeFeeBps: 250 };
  assert.equal(listing.rules.nodeFeeBps, 300);
  assert.equal(
    quoteMarketBuy({
      grossSats: 125_000,
      k: 1,
      hasReferrer: true,
      rules: listing.rules,
    }).nodeSats,
    3_750,
  );
  assert.equal(
    quoteMarketBuy({
      grossSats: 125_000,
      k: 1,
      hasReferrer: true,
      rules: upgraded,
    }).nodeSats,
    3_125,
  );
  assert.equal(listing.anchors.length, 8);
});

test("listing policy accepts 20 parts and creates an anchor for each lot", () => {
  const listing = createListing({
    id: "listing-20",
    sellerPk: "seller",
    grossSatsPerShare: 125000,
    parts: 20,
    shareTable: Array(20).fill(125000),
    rules: baseRules,
  });
  assert.equal(listing.anchors.length, 20);
  assert.equal(listing.anchors[19].index, 19);
  assert.throws(
    () =>
      createListing({
        id: "listing-21",
        sellerPk: "seller",
        grossSatsPerShare: 125000,
        parts: 21,
        shareTable: Array(21).fill(125000),
        rules: baseRules,
      }),
    /1 to 20/,
  );
});

test("market opens after 20 valid nodes and 144 blocks, then stays open at 19", () => {
  const market = new MarketState({ minValidNodes: 20, warmupBlocks: 144 });
  assert.equal(market.isOpen(100, 19), false);
  assert.equal(market.isOpen(100, 20), false);
  assert.equal(market.isOpen(243, 20), false);
  assert.equal(market.isOpen(244, 20), true);
  assert.equal(market.isOpen(245, 19), true);
});

test("listing creation and buy settlement are gated until market opens", () => {
  const market = new MarketState({ minValidNodes: 20, warmupBlocks: 144 });
  assert.throws(() => market.requireOpen(10, 19), /market closed/);
  assert.equal(market.isOpen(10, 20), false);
  assert.doesNotThrow(() => market.requireOpen(154, 20));
});

test("canonical block ordering settles one buyer or cancellation and rejects the loser", () => {
  const market = new MarketState({ minValidNodes: 20, warmupBlocks: 1 });
  market.isOpen(0, 20);
  market.isOpen(1, 20);
  const listing = createListing({
    id: "race",
    sellerPk: "seller",
    grossSatsPerShare: 125_000,
    parts: 8,
    shareTable: Array(8).fill(125_000),
    rules: baseRules,
  });
  market.addListing(listing, 1, 20);
  assert.deepEqual(market.buy("race", 0, "buyer-a", 2, 20), {
    accepted: true,
    winner: "buyer-a",
  });
  assert.deepEqual(market.buy("race", 0, "buyer-b", 2, 20), {
    accepted: false,
    reason: "anchor already consumed",
  });
  assert.equal(market.cancel("race", 2, 20), true);
  assert.deepEqual(market.buy("race", 1, "buyer-c", 3, 20), {
    accepted: false,
    reason: "listing cancelled",
  });
});

test("buyer payer extraction skips seller-owned listing anchors and takes first buyer input", () => {
  const payer = extractBuyerPayerInput(
    [
      { txid: "anchor-tx", vout: 0, address: "seller" },
      { txid: "anchor-tx", vout: 1, address: "seller" },
      { txid: "buyer-funding", vout: 3, address: "buyer-first" },
      { txid: "buyer-funding-2", vout: 1, address: "buyer-second" },
    ],
    [
      { txid: "anchor-tx", vout: 0 },
      { txid: "anchor-tx", vout: 1 },
    ],
  );
  assert.equal(payer.address, "buyer-first");
});

test("buyer referral binding is lifetime-scoped to the first payer address", () => {
  assert.equal(
    validateMarketReferralBinding({
      payerAddress: "buyer",
      referrerId: "ref-A",
    }).bind,
    true,
  );
  assert.equal(
    validateMarketReferralBinding({
      payerAddress: "buyer",
      referrerId: "ref-B",
      previouslyBoundReferrer: "ref-A",
    }).ok,
    false,
  );
  assert.equal(
    validateMarketReferralBinding({
      payerAddress: "buyer",
      referrerId: null,
      previouslyBoundReferrer: "ref-A",
    }).ok,
    false,
  );
  assert.equal(
    validateMarketReferralBinding({
      payerAddress: "buyer",
      referrerId: "ref-A",
      previouslyBoundReferrer: "ref-A",
    }).ok,
    true,
  );
  assert.equal(
    validateMarketReferralBinding({
      payerAddress: "new-buyer",
      referrerId: "ref-B",
    }).ok,
    true,
  );
});

test("current-price listing burn follows discounted price and leaves the buyer full lot value", () => {
  const valueAtomic = "100000000000000";
  const prices = [200, 190, 180, 170, 160, 150, 225];
  const burns = ["0", "5000000000000", "10000000000000", "15000000000000", "20000000000000", "25000000000000", "0"];
  for (let i = 0; i < prices.length; i++) {
    const result = quoteCurrentPriceListingBurn({
      currentPrice: 200,
      lots: [
        {
          valueAtomic,
          unitPriceSats: prices[i],
          priceSats: Number(lotAmountSats(prices[i], valueAtomic)),
        },
      ],
    });
    assert.deepEqual(result.burnsAtomic, [burns[i]]);
    assert.deepEqual(result.buyerLotValuesAtomic, [valueAtomic]);
  }
});

test("current-price listing rejects off-tick prices and enforces rounded gross minimum", () => {
  assert.throws(
    () =>
      quoteCurrentPriceListingBurn({
        currentPrice: 200,
        lots: [
          {
            valueAtomic: "100000000000000",
            unitPriceSats: 201,
            priceSats: 201_000,
          },
        ],
      }),
    /tick/,
  );
  assert.throws(
    () =>
      quoteCurrentPriceListingBurn({
        currentPrice: 200,
        minLotPriceSats: 100_000,
        lots: [
          {
            valueAtomic: "100000000",
            unitPriceSats: 200,
            priceSats: 200,
          },
        ],
      }),
    /minimum lot price/,
  );
});

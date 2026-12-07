import test from "node:test";
import assert from "node:assert/strict";
import { quoteMintPayment, unitPriceAtShare } from "../src/mint-pricing.mjs";
import {
  NETWORK_MINT_PARAMETERS,
  MINT_STAGE_UNIT_PRICES_SATS_PER_ZSAT,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { lotAmountSats } from "../src/price-ticks.mjs";
import { quoteMarketBuy, quoteCurrentPriceListingBurn } from "../src/market-policy.mjs";

test("price unit hand checks: MINT, LIST, BUY, low-price burn and opening price", () => {
  // MINT: one share is 9,000 ZSAT; 9,000 × 10 sats/ZSAT = 90,000 sats.
  const mintConfig = {
    stage_shares: NETWORK_MINT_PARAMETERS.regtest.stageShares,
    max_shares: NETWORK_MINT_PARAMETERS.regtest.totalShares,
    stage_unit_prices: MINT_STAGE_UNIT_PRICES_SATS_PER_ZSAT,
  };
  assert.equal(quoteMintPayment(1, 0, mintConfig).toString(), "90000");

  // LIST: 100 shares = 900,000 ZSAT; × 24 sats/ZSAT = 21,600,000 sats.
  const lotAtomic = "90000000000000";
  const gross = lotAmountSats(24, lotAtomic);
  assert.equal(gross.toString(), "21600000");

  // BUY: 92% seller, 5% referrer and 3% node from that 21,600,000-sat gross.
  const buy = quoteMarketBuy({
    grossSats: Number(gross),
    k: 1,
    hasReferrer: true,
    rules: {
      sellerPayoutBps: 9200,
      referrerFeeBps: 500,
      nodeFeeBps: 300,
      fixedNodeFeeSats: 2500,
      anchorRefundSats: 330,
      dustThresholdSats: 546,
      version: 1,
    },
  });
  assert.equal(buy.sellerSats, 19872000);
  assert.equal(buy.referrerSats, 1080000);
  assert.equal(buy.nodeSats, 648000);

  // Low-price LIST: a 20/24 price ratio burns floor(4/24 × 10000) = 1666 bps.
  const burn = quoteCurrentPriceListingBurn({
    currentPrice: 24,
    minLotPriceSats: 100_000,
    lots: [{ valueAtomic: lotAtomic, unitPriceSats: 20 }],
  });
  assert.equal(burn.burnsAtomic[0], "14994000000000");

  // Market opening uses the final minted stage's sats/ZSAT price.
  assert.equal(unitPriceAtShare(200, mintConfig), 12);
});

// The M3 step-2c price tests (one tick up, then one tick down with a burn) each list three lots that must reach the
// minimum lot price. Their CLAIM value is reserved before market open from these figures (coordinator 2026-11-01):
// per test, ceil(lots x minimum lot price / price) ZSAT plus 20%, for the down test also divided by the listed share
// of the note (the rest pays the burn). One place computes it for the reservation, the rehearsal and the 2c claims.
import { MAX_LISTING_BURN_BPS } from "../../../packages/zsat-core/src/params/consensus.mjs";
import { listingBurnBps } from "../../../packages/zsat-core/src/rules/market-policy.mjs";
import { ATOMIC_PER_ZSAT, nextTick, prevTick } from "../../../packages/zsat-core/src/rules/price-ticks.mjs";

export const PRICE_TEST_LOT_COUNT = 3;
// The step-2b LISTs funded by pre-open CLAIM notes, in the order prepare_buy and race_setup take the notes: the 20-lot
// LIST (its change funds the 4-lot reserve LIST at 500), three single-lot LISTs and the race LIST. prepare_buy takes
// the first three notes for the single LISTs and the fourth for the 20-lot LIST; race_setup takes the next unspent.
export const STEP_2B_SINGLE_LISTING = Object.freeze({ unitPriceSats: 225, lotCount: 1, lotShareBps: 5_000 });
export const STEP_2B_TWENTY_LOT_LISTING = Object.freeze({ unitPriceSats: 1_100, lotCount: 20, lotShareBps: 5_000 });
export const STEP_2B_LISTINGS = Object.freeze([
  Object.freeze({ label: "single 1", ...STEP_2B_SINGLE_LISTING }),
  Object.freeze({ label: "single 2", ...STEP_2B_SINGLE_LISTING }),
  Object.freeze({ label: "single 3", ...STEP_2B_SINGLE_LISTING }),
  Object.freeze({ label: "20-lot", ...STEP_2B_TWENTY_LOT_LISTING }),
  Object.freeze({ label: "race", ...STEP_2B_SINGLE_LISTING }),
]);
// The test owner whose entitlements are reserved: the no-referrer reward owner (test key 56).
export const PRICE_TEST_OWNER_KEY_ID = 56;
const MARGIN_BPS = 12_000n;
const BPS = 10_000n;
const ceilDiv = (numerator, denominator) => (numerator + denominator - 1n) / denominator;

/**
 * Atomic value a CLAIM note must bring for a LIST of `lotCount` lots at `unitPriceSats`, listing `lotShareBps` of the
 * note, so that each lot reaches the minimum lot price; with the 20% planning margin unless `marginBps` says otherwise
 * (10,000 for the exact requirement).
 */
export function priceTestClaimAtomic({
  unitPriceSats,
  minLotPriceSats,
  lotShareBps,
  lotCount = PRICE_TEST_LOT_COUNT,
  marginBps = MARGIN_BPS,
}) {
  const perLotAtomic = ceilDiv(BigInt(minLotPriceSats) * ATOMIC_PER_ZSAT, BigInt(unitPriceSats));
  const lotsAtomic = BigInt(lotCount) * perLotAtomic;
  return ceilDiv(ceilDiv(lotsAtomic * BPS, BigInt(lotShareBps)) * BigInt(marginBps), BPS);
}

/**
 * The reservation for both tests from the market's opening price. The up test lists at the next tick. The down test
 * lists one tick below the price the up test leaves, sized here one tick lower still, so a price that has moved down
 * by one tick before step 2c is still covered.
 */
export function priceTestReserve({ openingPrice, minLotPriceSats, lowPriceListingShareBps }) {
  const upPrice = nextTick(openingPrice);
  const downPrice = upPrice === null ? null : prevTick(upPrice);
  const sizingDownPrice = prevTick(downPrice);
  if (upPrice === null || downPrice === null || sizingDownPrice === null) {
    throw new RangeError(`opening price ${openingPrice} leaves no tick for the price tests`);
  }
  const upAtomic = priceTestClaimAtomic({ unitPriceSats: upPrice, minLotPriceSats, lotShareBps: 10_000 });
  const downAtomic = priceTestClaimAtomic({
    unitPriceSats: sizingDownPrice,
    minLotPriceSats,
    lotShareBps: lowPriceListingShareBps,
  });
  return { upPrice, downPrice, upAtomic, downAtomic, totalAtomic: upAtomic + downAtomic };
}

/**
 * The down test's listing checks: the burn at one tick below `marketPrice` stays within the 50% cap, and the lots plus
 * the burn fit in the note, so every lot still reaches the minimum after the burn is taken.
 */
export function checkDownTestBurn({ marketPrice, lowPriceListingShareBps }) {
  const downPrice = prevTick(marketPrice);
  // The discount before listingBurnBps clamps it, so a burn above the cap is reported instead of silently capped.
  const discountBps = ((BigInt(marketPrice) - BigInt(downPrice)) * BPS) / BigInt(marketPrice);
  if (discountBps > BigInt(MAX_LISTING_BURN_BPS)) {
    throw new RangeError(`down-test discount ${discountBps} bps exceeds the ${MAX_LISTING_BURN_BPS} bps burn cap`);
  }
  const burnBps = listingBurnBps(downPrice, marketPrice);
  const shareBps = BigInt(lowPriceListingShareBps);
  if (shareBps + ceilDiv(shareBps * burnBps, BPS) > BPS) {
    throw new RangeError(`down-test lots (${shareBps} bps) plus their ${burnBps} bps burn exceed the note`);
  }
  return { downPrice, burnBps };
}

import { isTick } from "./price-ticks.mjs";
import { listingBurnBps } from "./market-policy.mjs";
import { PRICE_NO_BUYER_TIMEOUT_BLOCKS } from "../params/consensus.mjs";
import { firstPriceEvaluationAtOrAfter, priceDownshiftBudget } from "./price-evaluation.mjs";

export function getMarketPriceView({ ledger, height, prices = [] }) {
  if (!ledger || !Number.isSafeInteger(height) || height < 0)
    throw new TypeError("ledger and non-negative height are required");
  const currentPrice = ledger.currentPrice ?? null;
  const lotsByPrice = new Map();
  for (const listing of ledger.listings?.values?.() ?? [])
    for (const lot of listing.lots ?? []) {
      if (lot.status !== "open") continue;
      const price = Number(lot.unitPriceSats);
      lotsByPrice.set(price, (lotsByPrice.get(price) ?? 0n) + BigInt(lot.valueAtomic));
    }
  const openLotAtomicByPrice = Object.fromEntries(
    [...lotsByPrice].sort(([a], [b]) => a - b).map(([price, amount]) => [price, amount.toString()]),
  );
  const burnBpsAtPrice = Object.fromEntries(
    [...new Set(prices)].map((price) => {
      if (!isTick(price)) throw new RangeError(`price ${price} is not a valid tick`);
      return [price, currentPrice === null ? 0 : Number(listingBurnBps(price, currentPrice))];
    }),
  );
  const hasCurrentPriceOrder = currentPrice !== null && lotsByPrice.has(currentPrice);
  const priceDownshiftWindow = priceDownshiftBudget(ledger.priceDownshifts ?? [], height);
  const priceDownTicksRemaining = priceDownshiftWindow.remainingTicks;
  const nextPriceDownAllowedHeight = priceDownshiftWindow.nextPriceDownAllowedHeight;
  const timeoutEvaluationHeight =
    hasCurrentPriceOrder && Number.isSafeInteger(ledger.resetHeight)
      ? firstPriceEvaluationAtOrAfter(BigInt(ledger.resetHeight + PRICE_NO_BUYER_TIMEOUT_BLOCKS))
      : null;
  let timeoutPriceDropHeight = timeoutEvaluationHeight;
  if (timeoutEvaluationHeight !== null) {
    const nextAllowedEvaluationHeight =
      nextPriceDownAllowedHeight <= height
        ? firstPriceEvaluationAtOrAfter(BigInt(height) + 1n)
        : firstPriceEvaluationAtOrAfter(nextPriceDownAllowedHeight);
    timeoutPriceDropHeight =
      BigInt(timeoutEvaluationHeight) >= BigInt(nextAllowedEvaluationHeight)
        ? timeoutEvaluationHeight
        : nextAllowedEvaluationHeight;
  }
  return {
    height,
    currentPrice,
    resetHeight: ledger.resetHeight ?? null,
    nextEvaluationHeight: firstPriceEvaluationAtOrAfter(BigInt(height) + 1n),
    timeoutPriceDropHeight,
    priceDownTicksRemaining,
    nextPriceDownAllowedHeight,
    openLotAtomicByPrice,
    burnBpsAtPrice,
    priceHistory: (ledger.priceHistory ?? []).map((row) => ({ ...row })),
    priceEvents: (ledger.priceEvents ?? []).map((row) => ({ ...row })),
  };
}

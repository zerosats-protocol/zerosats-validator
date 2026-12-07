import { MAX_PRICE_DOWN_TICKS_PER_WINDOW } from "../params/consensus.mjs";
import { firstPriceDownshiftWindowHeight, priceDownshiftBudget } from "../rules/price-evaluation.mjs";
import { prevTick, tickDistance } from "../rules/price-ticks.mjs";

export function prunePriceDownshifts(history, height) {
  const firstWindowHeight = firstPriceDownshiftWindowHeight(height);
  const firstActiveIndex = history.findIndex((record) => record.height >= firstWindowHeight);
  if (firstActiveIndex === 0) return history;
  if (firstActiveIndex < 0) return history.length === 0 ? history : [];
  return history.slice(firstActiveIndex);
}

export function validatePriceDownshifts(history, firstReplayHeight = null) {
  if (!Array.isArray(history) || history.length > MAX_PRICE_DOWN_TICKS_PER_WINDOW) {
    throw new TypeError("priceDownshifts checkpoint history is malformed");
  }
  let previousHeight = -1;
  let totalTicks = 0;
  for (const record of history) {
    if (
      !record ||
      !Number.isSafeInteger(record.height) ||
      record.height < 0 ||
      !Number.isInteger(record.ticks) ||
      record.ticks < 1 ||
      record.ticks > MAX_PRICE_DOWN_TICKS_PER_WINDOW ||
      record.height <= previousHeight ||
      (firstReplayHeight !== null && record.height >= firstReplayHeight)
    ) {
      throw new TypeError("priceDownshifts checkpoint history is malformed");
    }
    previousHeight = record.height;
    totalTicks += record.ticks;
    if (totalTicks > MAX_PRICE_DOWN_TICKS_PER_WINDOW) {
      throw new TypeError("priceDownshifts checkpoint history is malformed");
    }
  }
}

// E1: count actual downward ticks in the inclusive [height - window + 1, height] block window.
// Both timeout and sales-driven reductions pass through this single decision point.
export function limitPriceDownshift({ history, height, fromPrice, requestedPrice }) {
  if (!Number.isSafeInteger(height) || height < 0) throw new RangeError("price evaluation height is invalid");
  const budget = priceDownshiftBudget(history, height);
  if (requestedPrice >= fromPrice) return { toPrice: requestedPrice, rateLimited: false, history: budget.records };
  const requestedTicks = BigInt(tickDistance(requestedPrice, fromPrice));
  const availableTicks = BigInt(budget.remainingTicks);
  const appliedTicks = requestedTicks < availableTicks ? requestedTicks : availableTicks;
  let toPrice = fromPrice;
  for (let tickIndex = 0n; tickIndex < appliedTicks; tickIndex += 1n) {
    toPrice = prevTick(toPrice);
  }
  const nextHistory = [...budget.records];
  const appliedTicksNumber = Number(appliedTicks);
  if (appliedTicksNumber > 0) nextHistory.push({ height, ticks: appliedTicksNumber });
  return { toPrice, rateLimited: appliedTicks < requestedTicks, history: nextHistory };
}

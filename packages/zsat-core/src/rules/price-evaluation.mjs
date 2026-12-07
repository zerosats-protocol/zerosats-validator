import {
  MAX_PRICE_DOWN_TICKS_PER_WINDOW,
  PRICE_DOWN_WINDOW_BLOCKS,
  PRICE_EVAL_INTERVAL_BLOCKS,
} from "../params/consensus.mjs";

// The price is evaluated at every height that is a multiple of PRICE_EVAL_INTERVAL_BLOCKS (A7). Consensus and the
// price view both use these two functions, so the grid is defined once.
export function isPriceEvaluationHeight(height) {
  return height % PRICE_EVAL_INTERVAL_BLOCKS === 0;
}

export function firstPriceEvaluationAtOrAfter(height) {
  const requestedHeight = BigInt(height);
  const interval = BigInt(PRICE_EVAL_INTERVAL_BLOCKS);
  // bigint-division: rounds up to the next multiple of the interval, the first evaluation not before `height`.
  return Number(((requestedHeight + interval - 1n) / interval) * interval);
}

export function firstPriceDownshiftWindowHeight(height) {
  return height - PRICE_DOWN_WINDOW_BLOCKS + 1;
}

// E1: downshift records inside the inclusive [height - 143, height] window, the ticks they used and what is left.
// A record above `height` cannot exist in replayed state, so finding one is an error rather than something to drop.
export function priceDownshiftBudget(history, height) {
  const firstWindowHeight = firstPriceDownshiftWindowHeight(height);
  if (history.some((record) => record.height > height)) {
    throw new RangeError(`price downshift history holds a record above height ${height}`);
  }
  const records = history.filter((record) => record.height >= firstWindowHeight);
  const usedTicksBigInt = records.reduce((sum, record) => sum + BigInt(record.ticks), 0n);
  const maximumTicksBigInt = BigInt(MAX_PRICE_DOWN_TICKS_PER_WINDOW);
  const remainingTicksBigInt = maximumTicksBigInt > usedTicksBigInt ? maximumTicksBigInt - usedTicksBigInt : 0n;
  const remainingTicks = Number(remainingTicksBigInt);
  const nextPriceDownAllowedHeight = remainingTicks > 0 ? height : records[0].height + PRICE_DOWN_WINDOW_BLOCKS;
  return {
    records,
    usedTicks: Number(usedTicksBigInt),
    remainingTicks,
    nextPriceDownAllowedHeight,
  };
}

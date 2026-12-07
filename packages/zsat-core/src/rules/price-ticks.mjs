import {
  ATOMIC_PER_ZSAT,
  ATOMIC_PER_SHARE,
  PRICE_TICK_HIGH_SEGMENT_MULTIPLIER,
  PRICE_TICK_ENTRY_INTERVAL_DIVISOR,
  PRICE_TICK_SCALE_BASE,
  PRICE_TICK_FIXED_INTERVALS,
} from "../params/consensus.mjs";
import { priceFromBigInt, priceToBigInt } from "./price-int.mjs";

export { ATOMIC_PER_ZSAT, ATOMIC_PER_SHARE };

const FIXED_INTERVALS = PRICE_TICK_FIXED_INTERVALS.map((interval) => ({
  start: BigInt(interval.start),
  end: BigInt(interval.end),
  step: BigInt(interval.step),
}));
const SCALE_BASE = BigInt(PRICE_TICK_SCALE_BASE);
const HIGH_SEGMENT_MULTIPLIER = BigInt(PRICE_TICK_HIGH_SEGMENT_MULTIPLIER);
const ENTRY_INTERVAL_DIVISOR = BigInt(PRICE_TICK_ENTRY_INTERVAL_DIVISOR);

function asPositivePrice(value) {
  const price = priceToBigInt(value);
  if (price < 1n) throw new RangeError("price must be positive");
  return price;
}

function decadeScaleBigInt(price) {
  let scale = SCALE_BASE;
  while (scale * 10n <= price) scale *= 10n;
  return scale;
}
export function decadeScale(value) {
  return priceFromBigInt(decadeScaleBigInt(asPositivePrice(value)));
}

function intervalFor(price) {
  if (price < SCALE_BASE) {
    return FIXED_INTERVALS.find((interval) => price >= interval.start && price < interval.end);
  }
  const scale = decadeScaleBigInt(price);
  if (price < scale * 2n) return { start: scale, end: scale * 2n, step: scale / 10n };
  if (price < scale * HIGH_SEGMENT_MULTIPLIER) {
    return {
      start: scale * 2n,
      end: scale * HIGH_SEGMENT_MULTIPLIER,
      step: scale / 4n,
    };
  }
  return {
    start: scale * HIGH_SEGMENT_MULTIPLIER,
    end: scale * 10n,
    step: scale / 2n,
  };
}

export function isTick(value) {
  let price;
  try {
    price = asPositivePrice(value);
  } catch {
    return false;
  }
  const interval = intervalFor(price);
  return Boolean(interval && (price - interval.start) % interval.step === 0n);
}

function nextTickBigInt(price) {
  const interval = intervalFor(price);
  const offset = price - interval.start;
  // BigInt division truncates toward zero; offset is nonnegative, so this is floor division.
  const next = interval.start + (offset / interval.step + 1n) * interval.step;
  return next < interval.end ? next : interval.end;
}

export function nextTick(value) {
  return priceFromBigInt(nextTickBigInt(asPositivePrice(value)));
}

function prevTickBigInt(price) {
  if (!isTick(priceFromBigInt(price))) throw new RangeError("price is not on a tick");
  const interval = intervalFor(price);
  if (price > interval.start) return price - interval.step;
  const fixedIndex = FIXED_INTERVALS.findIndex((item) => item.start === interval.start);
  if (fixedIndex > 0) {
    const previous = FIXED_INTERVALS[fixedIndex - 1];
    return previous.end - previous.step;
  }
  if (price === 1n) return null;
  const scale = decadeScaleBigInt(price);
  if (price === scale) return price - scale / ENTRY_INTERVAL_DIVISOR;
  if (price === scale * 2n) return price - scale / 10n;
  if (price === scale * HIGH_SEGMENT_MULTIPLIER) return price - scale / 4n;
  throw new RangeError("unable to locate previous tick");
}

export function prevTick(value) {
  const previous = prevTickBigInt(asPositivePrice(value));
  return previous === null ? null : priceFromBigInt(previous);
}

function tickOrdinalBigInt(price) {
  let ordinal = 0n;
  for (const interval of FIXED_INTERVALS) {
    if (price < interval.start) break;
    const count = (interval.end - interval.start) / interval.step;
    if (price < interval.end) return ordinal + (price - interval.start) / interval.step;
    ordinal += count;
  }
  const scale = decadeScaleBigInt(price);
  let decade = 0n;
  for (let value = SCALE_BASE; value < scale; value *= 10n) decade += 1n;
  ordinal += decade * 32n;
  if (price < scale * 2n) return ordinal + (price - scale) / (scale / 10n);
  if (price < scale * HIGH_SEGMENT_MULTIPLIER) {
    return ordinal + 10n + (price - scale * 2n) / (scale / 4n);
  }
  return ordinal + 22n + (price - scale * HIGH_SEGMENT_MULTIPLIER) / (scale / 2n);
}

export function tickOrdinal(value) {
  return priceFromBigInt(tickOrdinalBigInt(asPositivePrice(value)));
}

export function tickDistance(firstValue, secondValue) {
  const first = asPositivePrice(firstValue);
  const second = asPositivePrice(secondValue);
  if (!isTick(priceFromBigInt(first)) || !isTick(priceFromBigInt(second))) {
    throw new RangeError("both prices must be on ticks");
  }
  const difference = tickOrdinalBigInt(first) - tickOrdinalBigInt(second);
  return priceFromBigInt(difference < 0n ? -difference : difference);
}

export function lotAmountSats(unitPriceSats, valueAtomic) {
  const unitPrice = asPositivePrice(unitPriceSats);
  let amount;
  try {
    amount = BigInt(valueAtomic);
  } catch {
    throw new TypeError("amount must be an integer zatoshi value");
  }
  if (amount < 0n) throw new RangeError("amount must be non-negative");
  const product = unitPrice * amount;
  return (product + ATOMIC_PER_ZSAT - 1n) / ATOMIC_PER_ZSAT;
}

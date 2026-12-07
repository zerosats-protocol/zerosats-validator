export function priceToBigInt(value) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError("price must be a nonnegative safe integer");
  }
  return BigInt(value);
}

export function priceFromBigInt(value) {
  if (typeof value !== "bigint" || value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError("price exceeds the nonnegative safe integer range");
  }
  return Number(value);
}

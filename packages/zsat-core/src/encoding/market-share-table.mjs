import { Bytes } from "./bytes.mjs";
import { createHash } from "./hash.mjs";

export function computeShareTableHash(values, prices) {
  if (!Array.isArray(values) || !Array.isArray(prices) || values.length !== prices.length)
    throw new TypeError("share table values and prices must have the same length");
  const chunks = [];
  for (let index = 0; index < values.length; index += 1) {
    const value = Bytes.alloc(8);
    value.writeBigUInt64LE(BigInt(values[index]));
    const price = Bytes.alloc(8);
    price.writeBigUInt64LE(BigInt(prices[index]));
    chunks.push(value, price);
  }
  return createHash("sha256").update("ZSAT-LISTING-SHARES-v1\0").update(Bytes.concat(chunks)).digest("hex");
}

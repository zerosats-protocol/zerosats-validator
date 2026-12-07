import { Bytes } from "./bytes.mjs";
import { BN254_SCALAR_MODULUS } from "../params/consensus.mjs";

// 32-byte little-endian encoding of a canonical BN254 field element. Pure, so the browser entry can use it.
export const fieldBytes = (value) => {
  let n = BigInt(value);
  if (n < 0n || n >= BN254_SCALAR_MODULUS) throw new RangeError("value is not a canonical BN254 field element");
  const out = Bytes.alloc(32);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number(n & 255n);
    n >>= 8n;
  }
  return out;
};

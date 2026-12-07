const MASK_64 = (1n << 64n) - 1n;

/** Deterministic SplitMix64 generator for reproducible test cases. */
export function createSplitMix64(seed) {
  let state = BigInt.asUintN(64, BigInt(seed));

  return function nextU64() {
    state = (state + 0x9e3779b97f4a7c15n) & MASK_64;
    let value = state;
    value = ((value ^ (value >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK_64;
    value = ((value ^ (value >> 27n)) * 0x94d049bb133111ebn) & MASK_64;
    return (value ^ (value >> 31n)) & MASK_64;
  };
}

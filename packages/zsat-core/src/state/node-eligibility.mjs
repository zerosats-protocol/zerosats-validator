export function asBigInt(value, label) {
  let parsed;
  try {
    parsed = BigInt(value);
  } catch {
    throw new TypeError(`${label} must be an integer`);
  }
  if (parsed < 0n || parsed > 0xffffffffffffffffn) {
    throw new RangeError(`${label} must fit u64`);
  }
  return parsed;
}

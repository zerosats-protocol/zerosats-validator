function positiveInteger(value, label) {
  if (typeof value === "bigint") {
    if (value <= 0n) throw new RangeError(`${label} must be positive`);
    return value;
  }
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${label} must be a positive safe integer`);
  return BigInt(value);
}

function positiveDecimal(value, label) {
  if (typeof value === "bigint") {
    if (value <= 0n) throw new RangeError(`${label} must be positive`);
    return { numerator: value, denominator: 1n };
  }
  if (typeof value === "number" && (!Number.isFinite(value) || value <= 0))
    throw new RangeError(`${label} must be positive`);
  if (typeof value !== "number" && typeof value !== "string") throw new RangeError(`${label} must be positive`);
  const decimalText = String(value);
  if (decimalText.length > 120) throw new RangeError(`${label} exceeds the exact decimal range`);
  const match = /^(\d+)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(decimalText);
  if (!match) throw new RangeError(`${label} must use a decimal representation`);
  const fraction = match[2] ?? "";
  const decimalExponent = BigInt(match[3] ?? "0");
  if (decimalExponent < -100n || decimalExponent > 100n)
    throw new RangeError(`${label} exceeds the exact decimal range`);
  const exponent = decimalExponent - BigInt(fraction.length);
  const coefficient = BigInt(`${match[1]}${fraction}`);
  if (coefficient <= 0n) throw new RangeError(`${label} must be positive`);
  return exponent < 0n
    ? { numerator: coefficient, denominator: 10n ** -exponent }
    : { numerator: coefficient * 10n ** exponent, denominator: 1n };
}

export function feeSatsForVsize(feeRateSatPerVb, vsize) {
  const rate = positiveDecimal(feeRateSatPerVb, "feeRateSatPerVb");
  const virtualSize = positiveInteger(vsize, "vsize");
  const numerator = rate.numerator * virtualSize;
  // Fees round upward so the transaction covers every fractional satoshi of its requested fee rate.
  return (numerator + rate.denominator - 1n) / rate.denominator;
}

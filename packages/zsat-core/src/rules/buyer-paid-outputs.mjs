export function summarizeBuyerPaidOutputs(indexes, outputs) {
  if (!Array.isArray(indexes)) return { valid: false, amountSats: 0n, reason: "BUY payer output indexes are missing" };
  const seen = new Set();
  let amountSats = 0n;
  let reason = null;
  for (const index of indexes) {
    if (!Number.isSafeInteger(index) || index < 0 || index >= (outputs?.length ?? 0)) {
      reason ??= "BUY payer output index is out of range";
      continue;
    }
    if (seen.has(index)) {
      reason ??= "BUY payer output indexes contain a duplicate";
      continue;
    }
    seen.add(index);
    try {
      amountSats += BigInt(outputs[index].sats);
    } catch {
      reason ??= `BUY payer output ${index} has an invalid satoshi amount`;
    }
  }
  return { valid: reason === null, amountSats, reason };
}

export function safeBuyerPaidSatsNumber(amountSats) {
  const value = BigInt(amountSats);
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new RangeError("BUY payer output total exceeds the safe satoshi range");
  return number;
}

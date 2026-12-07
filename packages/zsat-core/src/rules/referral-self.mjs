export function isSelfReferral({ referrerPk, buyerPk, payerBindingKey, payerScriptHex, referrer }) {
  // A key that is not a field element cannot be compared; refuse it instead of treating the pair as not-SELF.
  const normalizedReferrerPk = keyAsBigInt(referrerPk, "referrerPk");
  const normalizedBuyerPk = buyerPk === undefined || buyerPk === null ? null : keyAsBigInt(buyerPk, "buyerPk");
  if (normalizedReferrerPk === normalizedBuyerPk) return true;
  if (payerBindingKey && referrer?.qualification?.payerBindingKey === payerBindingKey) return true;
  const payerScript = String(payerScriptHex ?? "").toLowerCase();
  const payoutScript = String(referrer?.payoutScriptHex ?? "").toLowerCase();
  return payerScript !== "" && payoutScript !== "" && payerScript === payoutScript;
}

function keyAsBigInt(value, name) {
  try {
    return BigInt(value);
  } catch {
    throw new TypeError(`${name} is not a field element`);
  }
}

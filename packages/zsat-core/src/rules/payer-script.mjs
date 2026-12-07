// W1 / 08c3: carrierInputIndex comes from payloadCarrierStatus; do not rescan witness data here.
export function payerScriptForTransaction(inputs, resolvedPrevouts, carrierInputIndex = null, excludedOutpoints = []) {
  if (!Array.isArray(inputs) || !Array.isArray(resolvedPrevouts)) return null;
  const excluded = new Set(excludedOutpoints);
  const candidates = inputs
    .map((input, index) => ({ input: input ?? {}, prevout: resolvedPrevouts[index], index }))
    .filter(({ input, prevout }) => prevout && !excluded.has(`${String(input.txid).toLowerCase()}:${input.vout}`));
  if (Number.isSafeInteger(carrierInputIndex)) {
    const carrier = candidates.find(({ index }) => index === carrierInputIndex);
    if (carrier) return carrier.prevout.originScriptHex ?? null;
  }
  return candidates[0]?.prevout.scriptHex ?? null;
}

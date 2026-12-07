// Carrier rejections the block extractor writes as payload_rejection (one Python function, shared by the market and
// mint extractors). The strings must equal the extractor's constants; a cross-language parity test checks both sides.
import { isTaprootScriptHex } from "./script-validation.mjs";

export const CLAIM_PAYLOAD_REJECTION_REASONS = Object.freeze([
  "CLAIM payload must be carried in tapscript leaf",
  "CLAIM inline carrier witness must contain exactly three elements",
]);
export const MINT_PAYLOAD_REJECTION_REASONS = Object.freeze(["MINT payload must be carried in tapscript leaf"]);
// Any other payload_rejection value is extractor drift or hand-fed metadata; the transaction stays invalid.
export const PAYLOAD_REJECTION_METADATA_INVALID = "payload rejection metadata is invalid";
export const PAYLOAD_CARRIER_INPUT_REJECTION = "payload carrier input must spend a segwit v1 output";

const MINT_REASONS = new Set(MINT_PAYLOAD_REJECTION_REASONS);
const CLAIM_REASONS = new Set(CLAIM_PAYLOAD_REJECTION_REASONS);

/** The rejected payload a payload_rejection value stands for: { type: "MINT" | "CLAIM", invalidReason }. */
export function rejectedPayloadFor(payloadRejection) {
  if (MINT_REASONS.has(payloadRejection)) return { type: "MINT", invalidReason: payloadRejection };
  if (CLAIM_REASONS.has(payloadRejection)) return { type: "CLAIM", invalidReason: payloadRejection };
  return { type: "CLAIM", invalidReason: `CLAIM ${PAYLOAD_REJECTION_METADATA_INVALID}` };
}

export function payloadCarrierStatus(tx, resolvedInputs) {
  // ENCODING.md's carrier rule rejects absent indexes, out-of-range indexes, and non-v1 prevouts identically.
  const inputs = Array.isArray(resolvedInputs) ? resolvedInputs : [];
  const carrierInputIndex = tx.carrierInputIndex ?? tx.carrier_input_index ?? null;
  const inputExists =
    Number.isSafeInteger(carrierInputIndex) && carrierInputIndex >= 0 && carrierInputIndex < inputs.length;
  const prevoutScriptHex = inputExists ? inputs[carrierInputIndex]?.prevout?.scriptHex : null;
  const valid = inputExists && isTaprootScriptHex(prevoutScriptHex);
  return {
    carrierInputIndex: Number.isSafeInteger(carrierInputIndex) ? carrierInputIndex : null,
    valid,
    invalidReason: valid ? null : PAYLOAD_CARRIER_INPUT_REJECTION,
  };
}

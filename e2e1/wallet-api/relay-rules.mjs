import {
  ANCHOR_REFUND_SATS_PER_SHARE,
  P2A_MARKER_SATS,
  P2A_MARKER_SCRIPT_HEX,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { isAllowedPayoutScriptHex } from "../../packages/zsat-core/src/encoding/script-validation.mjs";
import { estimatePsbtVsize } from "./psbt.mjs";

export const TRANSFER_CARRIER_WITNESS_ESTIMATE_BYTES = 2048;
export const PLACEHOLDER_RELAY_CARRIER_SCRIPT_HEX = `5120${"00".repeat(32)}`;

export function normalizeRelayOutputs(outputs, label = "outputs") {
  if (!Array.isArray(outputs) || outputs.length < 1 || outputs.length > 100) {
    throw relayError("INVALID_QUOTE", `${label} must contain 1 to 100 outputs`);
  }
  return outputs.map((output, index) => {
    const scriptHex = output?.scriptHex;
    const amountSats = output?.amountSats ?? output?.sats;
    if (
      (scriptHex !== P2A_MARKER_SCRIPT_HEX && !isAllowedPayoutScriptHex(scriptHex)) ||
      scriptHex !== scriptHex?.toLowerCase() ||
      (typeof amountSats !== "string" && typeof amountSats !== "bigint" && typeof amountSats !== "number")
    ) {
      throw relayError("INVALID_QUOTE", `${label}[${index}] is not a canonical output`);
    }
    const amountText = String(amountSats);
    if (!/^(0|[1-9][0-9]*)$/.test(amountText)) {
      throw relayError("INVALID_QUOTE", `${label}[${index}].amountSats must be a canonical integer`);
    }
    return { scriptHex, amountSats: amountText };
  });
}

export function validateProtocolRelayOutputs(operation, outputs, lotCount) {
  const normalized = normalizeRelayOutputs(outputs);
  const markers = normalized.filter((output) => output.scriptHex === P2A_MARKER_SCRIPT_HEX);
  const validTransfer =
    operation === "TRANSFER" &&
    normalized.length === 1 &&
    markers.length === 1 &&
    markers[0].amountSats === P2A_MARKER_SATS.toString();
  const validList =
    operation === "LIST" &&
    Number.isSafeInteger(lotCount) &&
    lotCount >= 1 &&
    markers.length === 1 &&
    markers[0].amountSats === P2A_MARKER_SATS.toString() &&
    validateListAnchorOutputs(normalized, lotCount);
  if (!validTransfer && !validList) {
    throw relayError("UNSUPPORTED_RELAY_OUTPUTS", "relay outputs must match protocol marker and LIST anchors");
  }
  return normalized;
}

export function validateListAnchorOutputs(outputs, lotCount, anchorIndexes = undefined) {
  const normalized = normalizeRelayOutputs(outputs);
  if (anchorIndexes === undefined) {
    const anchors = normalized.filter((output) => /^5120[0-9a-f]{64}$/.test(output.scriptHex));
    return (
      normalized.length === lotCount + 1 &&
      anchors.length === lotCount &&
      anchors.every((output) => output.amountSats === ANCHOR_REFUND_SATS_PER_SHARE.toString())
    );
  }
  if (!Array.isArray(anchorIndexes) || anchorIndexes.length !== lotCount || new Set(anchorIndexes).size !== lotCount) {
    return false;
  }
  return anchorIndexes.every((outputIndex) => {
    if (!Number.isSafeInteger(outputIndex) || outputIndex < 0 || outputIndex >= normalized.length - 1) return false;
    const output = normalized[outputIndex];
    return /^5120[0-9a-f]{64}$/.test(output.scriptHex) && output.amountSats === ANCHOR_REFUND_SATS_PER_SHARE.toString();
  });
}

export function relayAdvanceSats(commitFeeSats, revealFeeSats, outputs) {
  // Count every node-funded protocol output, including the P2A marker, as real advance principal.
  return (
    BigInt(commitFeeSats) +
    BigInt(revealFeeSats) +
    normalizeRelayOutputs(outputs).reduce((total, output) => total + BigInt(output.amountSats), 0n)
  );
}

// TRANSFER and LIST both name the relay node in relayNodePayoutScriptHex (ENCODING.md LIST relay field).
export function relayPayoutScriptFor(operation, payload) {
  if (operation === "TRANSFER" || operation === "LIST") return payload?.relayNodePayoutScriptHex;
  throw relayError("INVALID_QUOTE", "operation must be TRANSFER or LIST");
}

export function listCarrierWitnessEstimate(lotCount) {
  if (!Number.isSafeInteger(lotCount) || lotCount < 1 || lotCount > 100) {
    throw new RangeError("lotCount must be an integer from 1 to 100");
  }
  return 2048 + lotCount * 128;
}

export function relayCarrierWitnessEstimate(operation, lotCount) {
  if (operation === "TRANSFER") return TRANSFER_CARRIER_WITNESS_ESTIMATE_BYTES;
  if (operation === "LIST") return listCarrierWitnessEstimate(lotCount);
  throw new TypeError("operation must be TRANSFER or LIST");
}

// The virtual size does not depend on amounts. The estimate's inputs are given placeholder amounts that cover the
// outputs, so a subset of small wallet UTXOs tried during selection never fails here as a negative fee; whether the
// wallet can pay is decided by input selection, which reports INSUFFICIENT_NODE_FUNDS.
export function estimateRelayPhaseVsize({ operation, lotCount, inputs, outputs, includeCarrier, changeScriptHex }) {
  const outputSats = outputs.reduce((sum, output) => sum + BigInt(output.amountSats), 0n);
  const placeholderSats = (outputSats + 1n).toString();
  const phaseInputs = inputs.map((input) => ({
    txid: input.txid,
    index: input.vout,
    witnessUtxo: { scriptHex: input.scriptHex, amountSats: placeholderSats },
  }));
  if (includeCarrier) {
    phaseInputs.push({
      txid: "00".repeat(32),
      index: 0,
      witnessUtxo: { scriptHex: PLACEHOLDER_RELAY_CARRIER_SCRIPT_HEX, amountSats: placeholderSats },
      estimatedWitnessBytes: relayCarrierWitnessEstimate(operation, lotCount),
    });
  }
  return estimatePsbtVsize({
    inputs: phaseInputs,
    outputs: [...outputs, { scriptHex: changeScriptHex, amountSats: "0" }],
  });
}

export function relayError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

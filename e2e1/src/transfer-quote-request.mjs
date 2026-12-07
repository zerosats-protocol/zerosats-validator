import { P2A_MARKER_SATS, P2A_MARKER_SCRIPT_HEX } from "../../packages/zsat-core/src/params/consensus.mjs";
import { transferInputSlots } from "./spend-witness.mjs";
import { transferCarrierOutputs } from "./transfer-statement.mjs";

/** Compute the public relay quote request before fetching a note path or generating a proof. */
export async function prepareTransferQuoteRequest({ inputs, extraOutputs = [] }) {
  const { nullifiers } = await transferInputSlots(inputs);
  return {
    operation: "TRANSFER",
    nullifiers,
    outputs: transferCarrierOutputs(Number(P2A_MARKER_SATS), P2A_MARKER_SCRIPT_HEX, extraOutputs),
  };
}

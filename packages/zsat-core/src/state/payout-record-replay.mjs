import { findPayoutRecordOutput } from "../encoding/payout-record.mjs";
import { reservedPayloadTypeReason } from "../encoding/payload-envelope.mjs";

const PAYOUT_RECORD_RESERVED_REASON = reservedPayloadTypeReason("PAYOUT_RECORD");

// ENCODING.md "PAYOUT_RECORD carrier and format": before payout activation a transaction whose outputs carry a
// PAYOUT_RECORD is only reported as a rejected event; it changes no state and no root. A transaction that already
// has a Taproot carrier payload (valid or not) is processed by that payload alone and its OP_RETURN is ignored.
export function reportReservedPayoutRecord({ tx, payload, block, txIndex, events }) {
  if (payload !== null) return false;
  const found = findPayoutRecordOutput(tx.outputs);
  if (found === null) return false;
  events.push({
    type: "PAYOUT_RECORD",
    txid: tx.txid,
    height: block.height,
    txIndex,
    accepted: false,
    reason: PAYOUT_RECORD_RESERVED_REASON,
    outputIndex: found.outputIndex,
  });
  return true;
}

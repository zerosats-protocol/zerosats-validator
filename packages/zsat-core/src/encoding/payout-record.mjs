import { Bytes } from "./bytes.mjs";
import { encodePayloadHeader, PAYLOAD_HEADER_LENGTH, PAYLOAD_TYPES } from "./payload-envelope.mjs";
import {
  PAYOUT_RECORD_BODY_VERSION,
  PAYOUT_RECORD_PAYLOAD_LENGTH,
  PAYOUT_RECORD_SCRIPT_PREFIX_HEX,
} from "../params/consensus.mjs";

// M5 PAYOUT_RECORD (type 13) codec and OP_RETURN carrier (ENCODING.md "PAYOUT_RECORD carrier and format", frozen).
// Layout: 8-byte common header | bodyVersion u8 | period u32 LE (>= 1) | listHash 32 bytes = 45 bytes.
// Pure functions; the record is recognized in replay but has no effect until payout is activated.
const PAYOUT_RECORD_HEADER = encodePayloadHeader(PAYLOAD_TYPES.PAYOUT_RECORD);
const BODY_VERSION_OFFSET = PAYLOAD_HEADER_LENGTH;
const PERIOD_OFFSET = BODY_VERSION_OFFSET + 1;
const LIST_HASH_OFFSET = PERIOD_OFFSET + 4;
const LIST_HASH_LENGTH = 32;
const MIN_PERIOD = 1;
const MAX_PERIOD = 0xffffffff;
const LIST_HASH_HEX = /^[0-9a-f]{64}$/;
// Exactly OP_RETURN, one direct 45-byte push and the 45 bytes; any other push form, length or trailing byte differs.
const PAYOUT_RECORD_SCRIPT_HEX = new RegExp(
  `^${PAYOUT_RECORD_SCRIPT_PREFIX_HEX}[0-9a-f]{${PAYOUT_RECORD_PAYLOAD_LENGTH * 2}}$`,
);

function assertPeriod(period) {
  if (!Number.isSafeInteger(period) || period < MIN_PERIOD || period > MAX_PERIOD) {
    throw new RangeError("PAYOUT_RECORD period must be an integer in 1..2^32-1");
  }
}

export function encodePayoutRecordPayload({ period, listHashHex }) {
  assertPeriod(period);
  if (typeof listHashHex !== "string" || !LIST_HASH_HEX.test(listHashHex)) {
    throw new TypeError("PAYOUT_RECORD listHash must be 32 bytes of lowercase hex");
  }
  const payload = Bytes.alloc(PAYOUT_RECORD_PAYLOAD_LENGTH);
  PAYOUT_RECORD_HEADER.copy(payload, 0);
  payload.writeUInt8(PAYOUT_RECORD_BODY_VERSION, BODY_VERSION_OFFSET);
  payload.writeUInt32LE(period, PERIOD_OFFSET);
  Bytes.from(listHashHex, "hex").copy(payload, LIST_HASH_OFFSET);
  return payload;
}

// Throws TypeError or RangeError for every malformed record; callers on chain data treat a throw as "not valid".
export function decodePayoutRecordPayload(input) {
  if (!(input instanceof Uint8Array)) throw new TypeError("PAYOUT_RECORD payload must be bytes");
  const payload = Bytes.from(input);
  if (payload.length !== PAYOUT_RECORD_PAYLOAD_LENGTH) {
    throw new RangeError(`PAYOUT_RECORD payload must be exactly ${PAYOUT_RECORD_PAYLOAD_LENGTH} bytes`);
  }
  if (!payload.subarray(0, PAYLOAD_HEADER_LENGTH).equals(PAYOUT_RECORD_HEADER)) {
    throw new TypeError("PAYOUT_RECORD header must be ZSAT, format 1, rule 1, type 13");
  }
  const bodyVersion = payload.readUInt8(BODY_VERSION_OFFSET);
  if (bodyVersion !== PAYOUT_RECORD_BODY_VERSION) throw new TypeError("unsupported PAYOUT_RECORD body version");
  const period = payload.readUInt32LE(PERIOD_OFFSET);
  assertPeriod(period);
  const listHashHex = payload.subarray(LIST_HASH_OFFSET, LIST_HASH_OFFSET + LIST_HASH_LENGTH).toString("hex");
  return { bodyVersion, period, listHashHex };
}

export function encodePayoutRecordScriptHex(record) {
  return `${PAYOUT_RECORD_SCRIPT_PREFIX_HEX}${encodePayoutRecordPayload(record).toString("hex")}`;
}

// The pushed 45 bytes when scriptHex has the exact carrier form and the PAYOUT_RECORD header, otherwise null.
// The body is not checked here: before activation every recognized record is reported the same way.
export function payoutRecordPayloadFromScriptHex(scriptHex) {
  if (typeof scriptHex !== "string") return null;
  const normalizedHex = scriptHex.toLowerCase();
  if (!PAYOUT_RECORD_SCRIPT_HEX.test(normalizedHex)) return null;
  const payload = Bytes.from(normalizedHex.slice(PAYOUT_RECORD_SCRIPT_PREFIX_HEX.length), "hex");
  return payload.subarray(0, PAYLOAD_HEADER_LENGTH).equals(PAYOUT_RECORD_HEADER) ? payload : null;
}

// The first output carrying a PAYOUT_RECORD, as { outputIndex, payload }, or null.
export function findPayoutRecordOutput(outputs) {
  if (!Array.isArray(outputs)) return null;
  for (const [outputIndex, output] of outputs.entries()) {
    const payload = payoutRecordPayloadFromScriptHex(output?.scriptHex);
    if (payload !== null) return { outputIndex, payload };
  }
  return null;
}

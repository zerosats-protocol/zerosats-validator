import { Bytes } from "./bytes.mjs";
import { GENESIS_RULE_VERSION } from "../params/consensus.mjs";
import { HIGHEST_PAYLOAD_RULE_VERSION } from "../params/rule-versions.mjs";
export const PAYLOAD_PROTOCOL_ID = Bytes.from("ZSAT", "ascii");

// True when `bytes` starts with the 4-byte protocol id. Compares bytes, so arbitrary on-chain data (including bytes
// above 0x7f, which an ASCII decode rejects) never throws here.
export function hasPayloadProtocolId(bytes) {
  if (!bytes || typeof bytes.length !== "number" || bytes.length < PAYLOAD_PROTOCOL_ID.length) return false;
  for (let index = 0; index < PAYLOAD_PROTOCOL_ID.length; index += 1) {
    if (bytes[index] !== PAYLOAD_PROTOCOL_ID[index]) return false;
  }
  return true;
}
export const PAYLOAD_FORMAT_VERSION = 1;
// The header rule version a builder writes unless told otherwise. Before any upgrade activates this is the genesis
// version; a wallet or node switches it with setPayloadRuleVersion once a known upgrade is active at the next block.
export const PAYLOAD_RULE_VERSION = GENESIS_RULE_VERSION;
let payloadRuleVersionForNewPayloads = PAYLOAD_RULE_VERSION;

// The header can carry any rule version this software implements on some network (params/rule-versions.mjs).
// Which one a transaction must carry depends on its height: replay accepts only the version active at that height
// (validatePayloadRuleVersion), so supporting a newer version never invalidates older payloads.
export function isSupportedPayloadRuleVersion(ruleVersion) {
  return (
    Number.isInteger(ruleVersion) && ruleVersion >= GENESIS_RULE_VERSION && ruleVersion <= HIGHEST_PAYLOAD_RULE_VERSION
  );
}

// A network whose software stops at a lower version reads a header above it as undecodable, exactly as software without
// the higher version does, so adding a version for one network changes nothing on the others. Other header faults are
// left to decodePayloadHeader.
export function assertPayloadRuleVersionAtMost(input, maxSupportedVersion) {
  const bytes = Bytes.from(input);
  if (bytes.length < PAYLOAD_HEADER_LENGTH || !hasPayloadProtocolId(bytes)) return;
  if (bytes.readUInt8(4) !== PAYLOAD_FORMAT_VERSION) return;
  const ruleVersion = bytes.readUInt16LE(5);
  if (ruleVersion > maxSupportedVersion) throw new TypeError("unsupported payload rule version");
}

// Sets the header rule version for payloads built from now on in this process (wallets and the node's DIGEST
// automation call it with the version active at the next block). Returns the previous value.
export function setPayloadRuleVersion(ruleVersion) {
  if (!isSupportedPayloadRuleVersion(ruleVersion)) throw new RangeError("unsupported payload rule version");
  const previous = payloadRuleVersionForNewPayloads;
  payloadRuleVersionForNewPayloads = ruleVersion;
  return previous;
}

export function currentPayloadRuleVersion() {
  return payloadRuleVersionForNewPayloads;
}
export const PAYLOAD_TYPES = Object.freeze({
  MINT: 1,
  TRANSFER: 2,
  LIST: 3,
  BUY: 4,
  CANCEL: 5,
  CLAIM: 6,
  STAKE: 7,
  PAY: 8,
  DEPLOY: 9,
  DIGEST: 10,
  UNSTAKE: 11,
  REDEEM: 12,
  PAYOUT_RECORD: 13,
  VOUCHER_BUY: 14,
});
export const RESERVED_PAYLOAD_TYPES = Object.freeze([
  PAYLOAD_TYPES.PAY,
  PAYLOAD_TYPES.DEPLOY,
  PAYLOAD_TYPES.REDEEM,
  PAYLOAD_TYPES.PAYOUT_RECORD,
]);
const TYPE_NAMES = new Map(Object.entries(PAYLOAD_TYPES).map(([name, id]) => [id, name]));
export const PAYLOAD_HEADER_LENGTH = 8;
// All protocol integers are fixed-width little-endian to match the original v1 carrier fields.

export function isMintPayload(input) {
  const bytes = Bytes.from(input);
  return (
    bytes.length >= PAYLOAD_HEADER_LENGTH + 1 &&
    bytes.subarray(0, 4).equals(PAYLOAD_PROTOCOL_ID) &&
    bytes.readUInt8(4) === PAYLOAD_FORMAT_VERSION &&
    bytes.readUInt8(7) === PAYLOAD_TYPES.MINT
  );
}

export function encodePayloadHeader(
  type,
  { formatVersion = PAYLOAD_FORMAT_VERSION, ruleVersion = payloadRuleVersionForNewPayloads } = {},
) {
  const typeId = typeof type === "string" ? PAYLOAD_TYPES[type] : type;
  if (!TYPE_NAMES.has(typeId)) throw new TypeError("unknown payload type");
  if (formatVersion !== PAYLOAD_FORMAT_VERSION) throw new RangeError("unsupported payload format version");
  if (!isSupportedPayloadRuleVersion(ruleVersion)) throw new RangeError("unsupported payload rule version");
  const header = Bytes.alloc(PAYLOAD_HEADER_LENGTH);
  PAYLOAD_PROTOCOL_ID.copy(header);
  header.writeUInt8(formatVersion, 4);
  header.writeUInt16LE(ruleVersion, 5);
  header.writeUInt8(typeId, 7);
  return header;
}

// The one rejection text for a reserved type id, shared by the header decoder and the PAYOUT_RECORD replay event.
export function reservedPayloadTypeReason(typeName) {
  return `${typeName}: reserved, not yet active`;
}

export function decodePayloadHeader(input) {
  const bytes = Bytes.from(input);
  if (bytes.length !== PAYLOAD_HEADER_LENGTH) throw new RangeError("payload header must be exactly 8 bytes");
  if (!bytes.subarray(0, 4).equals(PAYLOAD_PROTOCOL_ID)) {
    throw new TypeError("invalid payload protocol identifier");
  }
  const formatVersion = bytes.readUInt8(4);
  const ruleVersion = bytes.readUInt16LE(5);
  const typeId = bytes.readUInt8(7);
  if (formatVersion !== PAYLOAD_FORMAT_VERSION) throw new TypeError("unsupported payload format version");
  if (!isSupportedPayloadRuleVersion(ruleVersion)) throw new TypeError("unsupported payload rule version");
  const type = TYPE_NAMES.get(typeId);
  if (!type) throw new TypeError("unknown payload type");
  if (RESERVED_PAYLOAD_TYPES.includes(typeId)) throw new TypeError(reservedPayloadTypeReason(type));
  return { protocol: "ZSAT", formatVersion, ruleVersion, type, typeId };
}

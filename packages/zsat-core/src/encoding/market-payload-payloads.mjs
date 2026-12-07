import { Bytes } from "./bytes.mjs";
import * as schema from "./market-payload-schema.mjs";
import * as values from "./market-payload-values.mjs";
import { encodePayloadHeader, decodePayloadHeader } from "./payload-envelope.mjs";
import { MARKET_PAYLOAD_MAX_BYTES, validateMarketPayloadShape } from "./market-payload-types.mjs";
const { ID_TO_TYPE, V2_KEY_IDS, V2_ID_KEYS } = schema;
const { encodeBinaryValue, decodeBinaryValue } = values;

function encodeMarketPayloadBody(type, body, encodingVersion) {
  const bytes = Bytes.concat([encodePayloadHeader(type), Bytes.from([encodingVersion]), encodeBinaryValue(body)]);
  if (bytes.length > MARKET_PAYLOAD_MAX_BYTES) throw new RangeError("market payload exceeds 65536 bytes");
  return bytes;
}

function normalizeMarketPayload(type, record) {
  if (!record || record.type !== type || !Number.isInteger(record.version))
    throw new TypeError("binary payload type/version mismatch");
  const compact = { ...record };
  delete compact.type;
  delete compact.encodingVersion;
  if (type === "TRANSFER" && Array.isArray(compact.publicSignals)) {
    compact.nullifiers = compact.publicSignals.slice(0, 2).map(String);
    compact.outputCommitments = compact.publicSignals.slice(2, 4).map(String);
    delete compact.publicSignals;
  }
  if (type === "CLAIM" && Array.isArray(compact.proofs))
    compact.proofs = compact.proofs.map((item) => {
      const proof = item.proof?.proof;
      if (!(proof instanceof Uint8Array)) throw new TypeError("CLAIM formal proof input must be fixed-width binary");
      return { ...item, proof: { proof } };
    });
  if (type === "LIST" && compact.listingProof?.publicSignals) {
    if (!(compact.listingProof.proof instanceof Uint8Array))
      throw new TypeError("LIST formal proof input must be fixed-width binary");
    compact.listingProof = {
      proof: compact.listingProof.proof,
      nullifiers: compact.listingProof.publicSignals.slice(0, 2).map(String),
      outputCommitments: compact.listingProof.publicSignals.slice(2, 4).map(String),
    };
  }
  if (type === "STAKE" && compact.stakeProof?.publicSignals) {
    if (!(compact.stakeProof.proof instanceof Uint8Array))
      throw new TypeError("STAKE formal proof input must be fixed-width binary");
    compact.stakeProof = {
      proof: compact.stakeProof.proof,
      nullifiers: compact.stakeProof.publicSignals.slice(0, 2).map(String),
      outputCommitments: compact.stakeProof.publicSignals.slice(2, 4).map(String),
    };
  }
  validateMarketPayloadShape(type, { ...compact, type });
  return compact;
}

export function encodeMarketPayload(type, record, { compactRecord = false, bodyEncodingVersion = 2 } = {}) {
  const body = normalizeMarketPayload(type, record);
  if (compactRecord) {
    delete body.version;
    delete body.envelopeHex;
  }
  return encodeMarketPayloadBody(type, body, bodyEncodingVersion);
}

export function decodeCanonicalBinaryPayload(payload, expectedType) {
  const bytes = Bytes.from(payload);
  if (bytes.length > MARKET_PAYLOAD_MAX_BYTES) throw new RangeError("market payload exceeds 65536 bytes");
  if (bytes.length < 10) throw new RangeError("binary payload is truncated");
  const header = decodePayloadHeader(bytes.subarray(0, 8));
  if (header.type !== expectedType || bytes[8] !== 2)
    throw new TypeError("binary payload type or body encoding is unsupported");
  const cursor = { i: 9 },
    record = decodeBinaryValue(bytes, cursor);
  if (cursor.i !== bytes.length) throw new TypeError("binary payload has trailing bytes");
  if (!encodeBinaryValue(record).equals(bytes.subarray(9)))
    throw new TypeError("binary payload is not canonically encoded");
  if (!record || !Number.isInteger(record.version)) throw new TypeError("binary payload body is invalid");
  validateMarketPayloadShape(expectedType, { ...record, type: expectedType });
  return { ...record, type: expectedType };
}

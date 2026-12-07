import { Bytes } from "./bytes.mjs";
import { CANONICAL_BUY_ENCODING_VERSION } from "../params/consensus.mjs";
import { ENVELOPE_TYPES, encodeEnvelope, parseEnvelope } from "./envelope.mjs";
import { decodePayloadHeader } from "./payload-envelope.mjs";
import { TYPE_TO_ID, encodeBinaryValue, decodeBinaryValue, encodeMarketPayload } from "./market-payload-codec.mjs";
import { computeMarketPayloadHbody } from "./market-payload-staking.mjs";
import { MARKET_PAYLOAD_MAX_BYTES, validateMarketPayloadShape } from "./market-payload-types.mjs";
import { MAX_BUY_LOTS, MAX_VOUCHERS_PER_BUY, VOUCHER_PRICE_SATS } from "../params/consensus.mjs";
export function createVoucherBuyPayload({
  count,
  paymentSats,
  paymentOutputIndex,
  buyerPk,
  buyerViewPkHex,
  buyerCiphertextHex,
  outputs,
}) {
  if (!Number.isInteger(count) || count < 1 || count > MAX_VOUCHERS_PER_BUY) {
    throw new RangeError(`VOUCHER_BUY count must be between 1 and ${MAX_VOUCHERS_PER_BUY}`);
  }
  const payment = BigInt(paymentSats);
  if (payment < BigInt(count) * VOUCHER_PRICE_SATS || payment > 0xffffffffffffffffn) {
    throw new RangeError("VOUCHER_BUY paymentSats is below the required amount or exceeds u64");
  }
  const fields = {
    count,
    paymentSats: payment.toString(),
    paymentOutputIndex,
    buyerPk: String(buyerPk),
    buyerViewPkHex: String(buyerViewPkHex).toLowerCase(),
    buyerCiphertextHex: String(buyerCiphertextHex).toLowerCase(),
  };
  const envelope = Bytes.from(encodeEnvelope({ type: ENVELOPE_TYPES.VOUCHER_BUY, version: 1, assetId: 0 }));
  const hbody = computeMarketPayloadHbody({ type: "VOUCHER_BUY", fields, outputs, envelope });
  const record = { type: "VOUCHER_BUY", version: 1, ...fields, envelopeHex: envelope.toString("hex"), hbody };
  const payload = encodeMarketPayload("VOUCHER_BUY", record, { compactRecord: true, bodyEncodingVersion: 2 });
  return { ...record, payload, payloadHex: payload.toString("hex") };
}
export function createCancelPayload({ listingTxid, lotIndexes, outputs }) {
  if (!/^[0-9a-f]{64}$/i.test(listingTxid)) throw new TypeError("CANCEL listingTxid must be 32-byte hex");
  if (
    !Array.isArray(lotIndexes) ||
    lotIndexes.length < 1 ||
    lotIndexes.length > MAX_BUY_LOTS ||
    lotIndexes.some((x) => !Number.isInteger(x) || x < 0 || x >= MAX_BUY_LOTS) ||
    new Set(lotIndexes).size !== lotIndexes.length
  )
    throw new RangeError(`CANCEL lotIndexes must contain 1 to ${MAX_BUY_LOTS} unique indexes`);
  const envelope = Bytes.from(encodeEnvelope({ type: ENVELOPE_TYPES.CANCEL, version: 1, assetId: 0 }));
  const fields = { listingTxid: listingTxid.toLowerCase(), lotIndexes };
  const hbody = computeMarketPayloadHbody({
    type: "CANCEL",
    fields,
    outputs,
    envelope,
  });
  const record = {
    type: "CANCEL",
    version: 1,
    ...fields,
    envelopeHex: envelope.toString("hex"),
    hbody,
  };
  return {
    ...record,
    payload: encodeMarketPayload("CANCEL", record, { compactRecord: true }),
    payloadHex: encodeMarketPayload("CANCEL", record, {
      compactRecord: true,
    }).toString("hex"),
  };
}

export function decodeMarketPayload(payload) {
  const bytes = Bytes.from(payload);
  if (bytes.length > MARKET_PAYLOAD_MAX_BYTES) throw new RangeError("market payload exceeds 65536 bytes");
  if (bytes.length < 9) throw new TypeError("market payload has invalid length");
  const { type } = decodePayloadHeader(bytes.subarray(0, 8));
  const canonicalEncoding =
    type === "BUY"
      ? CANONICAL_BUY_ENCODING_VERSION
      : type === "LIST" || ["CANCEL", "STAKE", "DIGEST", "UNSTAKE", "VOUCHER_BUY"].includes(type)
        ? 2
        : 1;
  if (!TYPE_TO_ID[type] || bytes[8] !== canonicalEncoding)
    throw new TypeError("unsupported market payload type or body encoding");
  const bodyEncoding = bytes[8];
  let record;
  if (bodyEncoding === 2 || bodyEncoding === CANONICAL_BUY_ENCODING_VERSION) {
    const cursor = { i: 9 };
    record = decodeBinaryValue(bytes, cursor);
    if (record === null || typeof record !== "object" || Array.isArray(record))
      throw new TypeError("market payload body must be an object");
    if (Object.hasOwn(record, "type") || Object.hasOwn(record, "version") || Object.hasOwn(record, "envelopeHex"))
      throw new TypeError("market payload body must not contain type, version, or envelopeHex");
    if (cursor.i !== bytes.length) throw new TypeError("binary market payload has trailing bytes");
    if (!encodeBinaryValue(record).equals(bytes.subarray(9)))
      throw new TypeError("binary market payload is not canonically encoded");
    record.type = type;
    record.version = 1;
    record.encodingVersion = bodyEncoding;
    record.envelopeHex = Bytes.from(
      encodeEnvelope({
        type: TYPE_TO_ID[type],
        version: 1,
        assetId: 0,
        ...(type === "LIST" ? { memoHash: Bytes.from(record.shareTableHash, "hex") } : {}),
      }),
    ).toString("hex");
  } else throw new TypeError("unsupported market payload body encoding");
  if (record.type !== type || record.version !== 1) throw new TypeError("market payload header/body mismatch");
  const envelope = Bytes.from(record.envelopeHex ?? "", "hex");
  const parsed = parseEnvelope(envelope);
  if (parsed.kind !== "active" || parsed.type !== TYPE_TO_ID[type] || parsed.assetId !== 0) {
    const details = JSON.stringify({
      parsed,
      type,
      expected: TYPE_TO_ID[type],
      envelopeHex: record.envelopeHex,
    });
    throw new TypeError(`market payload envelope is invalid: ${details}`);
  }
  const shape = { ...record };
  delete shape.envelope;
  delete shape.encodingVersion;
  validateMarketPayloadShape(type, shape);
  return { ...record, envelope };
}

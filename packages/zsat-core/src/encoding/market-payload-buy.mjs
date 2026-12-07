import { Bytes } from "./bytes.mjs";
import { createHash } from "./hash.mjs";
import {
  BN254_SCALAR_MODULUS,
  ATOMIC_PER_ZSAT,
  CANONICAL_BUY_ENCODING_VERSION,
  MAX_BUY_LOTS,
  MAX_BUYER_KEY_INDEX,
} from "../params/consensus.mjs";
import { ENVELOPE_TYPES, encodeEnvelope, parseEnvelope } from "./envelope.mjs";
import { computeHbody } from "./hbody.mjs";
import { decodeGroth16Proof } from "./proof-binary.mjs";
import { quoteCurrentPriceListingBurn } from "../rules/market-policy.mjs";
import { decodePayloadHeader, encodePayloadHeader, PAYLOAD_PROTOCOL_ID } from "./payload-envelope.mjs";
import { isAllowedPayoutScriptHex } from "./script-validation.mjs";
import {
  TYPE_TO_ID,
  ID_TO_TYPE,
  encodeBinaryValue,
  decodeBinaryValue,
  encodeMarketPayload,
  u16,
} from "./market-payload-codec.mjs";
import * as helpers from "./market-payload-helpers.mjs";
import { computeMarketPayloadHbody } from "./market-payload-staking.mjs";
const { fieldBytes, fixed, u32le, i32le, encodeRecord, noteCiphertextFor } = helpers;
export function createBuyPayload(payload) {
  return createMultiListingBuyPayload(payload);
}

export function createMultiListingBuyPayload({
  anchors,
  outputs,
  buyerPk,
  buyerKeyIndex,
  referrerPk = "0",
  referrerScriptHex = null,
  rulesVersion = 1,
  buyerPaidOutputIndexes = [],
  referrerOutputIndex = null,
  noReferrerOutputIndex = null,
  nodeFeeOutputIndexes = [],
  fixedNodeFeeOutputIndex,
}) {
  if (!Array.isArray(anchors) || anchors.length < 1 || anchors.length > MAX_BUY_LOTS)
    throw new RangeError(`BUY requires 1 to ${MAX_BUY_LOTS} anchors`);
  const seen = new Set();
  anchors.forEach((anchor, i) => {
    if (
      !/^[0-9a-f]{64}$/i.test(anchor.listingTxid) ||
      !Number.isInteger(anchor.lotIndex) ||
      anchor.lotIndex < 0 ||
      anchor.lotIndex >= MAX_BUY_LOTS
    )
      throw new TypeError(`multi-listing BUY anchor ${i} is invalid`);
    if (anchor.sellerOutputIndex !== i)
      throw new RangeError("multi-listing BUY seller output indexes must match input order");
    for (const field of ["sellerOutputIndex", "nodeFeeOutputIndex", "anchorRefundOutputIndex"])
      if (!Number.isInteger(anchor[field]) || anchor[field] < 0 || anchor[field] > 0xffffffff)
        throw new RangeError(`multi-listing BUY anchor ${i} ${field} must be a u32`);
    const key = `${anchor.listingTxid.toLowerCase()}:${anchor.lotIndex}`;
    if (seen.has(key)) throw new RangeError("multi-listing BUY contains duplicate anchors");
    seen.add(key);
  });
  if (
    !Array.isArray(buyerPaidOutputIndexes) ||
    buyerPaidOutputIndexes.some((x) => !Number.isInteger(x) || x < 0 || x > 0xffffffff)
  )
    throw new RangeError("buyerPaidOutputIndexes must be u32 indexes");
  if (
    !Array.isArray(nodeFeeOutputIndexes) ||
    nodeFeeOutputIndexes.length < 1 ||
    nodeFeeOutputIndexes.some((x) => !Number.isInteger(x) || x < 0 || x > 0xffffffff)
  )
    throw new RangeError("nodeFeeOutputIndexes must contain u32 indexes");
  if (new Set(nodeFeeOutputIndexes).size !== nodeFeeOutputIndexes.length)
    throw new RangeError("nodeFeeOutputIndexes must be unique");
  if (BigInt(referrerPk) !== 0n && !isAllowedPayoutScriptHex(String(referrerScriptHex ?? "")))
    throw new TypeError("multi-listing BUY with a referrer needs a standard referrer script");
  if (!Number.isInteger(fixedNodeFeeOutputIndex) || fixedNodeFeeOutputIndex < 0 || fixedNodeFeeOutputIndex > 0xffffffff)
    throw new RangeError("fixedNodeFeeOutputIndex must be a u32");
  if (
    referrerOutputIndex !== null &&
    referrerOutputIndex !== undefined &&
    (!Number.isInteger(referrerOutputIndex) || referrerOutputIndex < 0 || referrerOutputIndex > 0xffffffff)
  )
    throw new RangeError("referrerOutputIndex must be null or a u32");
  if (!Number.isInteger(rulesVersion) || rulesVersion < 1 || rulesVersion > 0xffffffff)
    throw new RangeError("rulesVersion must fit a positive u32");
  let buyerKeyIndexValue;
  try {
    buyerKeyIndexValue = BigInt(buyerKeyIndex);
  } catch {
    throw new RangeError("BUY buyerKeyIndex must fit u64");
  }
  if (buyerKeyIndexValue < 0n || buyerKeyIndexValue > MAX_BUYER_KEY_INDEX)
    throw new RangeError("BUY buyerKeyIndex must fit u64");
  if (!/^[0-9a-f]{64}$/i.test(anchors[0].listingTxid)) throw new TypeError("BUY listingTxid must be 32-byte hex");
  if (BigInt(referrerPk) !== 0n && !isAllowedPayoutScriptHex(String(referrerScriptHex ?? "")))
    throw new TypeError("BUY with a referrer needs a standard registered payout script");
  const fields = {
    anchors: anchors.map((anchor) => ({
      ...anchor,
      listingTxid: anchor.listingTxid.toLowerCase(),
    })),
    buyerPk: String(buyerPk),
    buyerKeyIndex: buyerKeyIndexValue.toString(),
    referrerPk: String(referrerPk),
    rulesVersion,
    buyerPaidOutputIndexes,
    referrerOutputIndex,
    ...(Number.isInteger(noReferrerOutputIndex) ? { noReferrerOutputIndex } : {}),
    nodeFeeOutputIndexes,
    fixedNodeFeeOutputIndex,
    ...(referrerScriptHex ? { referrerScriptHex: String(referrerScriptHex).toLowerCase() } : {}),
  };
  const envelope = Bytes.from(encodeEnvelope({ type: ENVELOPE_TYPES.BUY, version: 1, assetId: 0 }));
  const hbody = computeMarketPayloadHbody({
    type: "BUY",
    fields,
    outputs,
    envelope,
  });
  const record = {
    type: "BUY",
    version: 1,
    ...fields,
    envelopeHex: envelope.toString("hex"),
    hbody,
  };
  const encodingOptions = {
    compactRecord: true,
    bodyEncodingVersion: CANONICAL_BUY_ENCODING_VERSION,
  };
  return {
    ...record,
    encodingVersion: CANONICAL_BUY_ENCODING_VERSION,
    payload: encodeMarketPayload("BUY", record, encodingOptions),
    payloadHex: encodeMarketPayload("BUY", record, encodingOptions).toString("hex"),
  };
}

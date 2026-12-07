import { Bytes } from "./bytes.mjs";
import { computeShareTableHash } from "./market-share-table.mjs";
import { BN254_SCALAR_MODULUS, CANONICAL_BUY_ENCODING_VERSION } from "../params/consensus.mjs";
import { ENVELOPE_TYPES, encodeEnvelope, parseEnvelope } from "./envelope.mjs";
import { computeHbody } from "./hbody.mjs";
import { decodeGroth16Proof } from "./proof-binary.mjs";
import { quoteCurrentPriceListingBurn } from "../rules/market-policy.mjs";
import { lotAmountSats } from "../rules/price-ticks.mjs";
import { decodePayloadHeader, encodePayloadHeader, PAYLOAD_PROTOCOL_ID } from "./payload-envelope.mjs";
import { ID_TO_TYPE, encodeBinaryValue, decodeBinaryValue, encodeMarketPayload, u16 } from "./market-payload-codec.mjs";
import * as helpers from "./market-payload-helpers.mjs";
import { computeMarketPayloadHbody } from "./market-payload-staking.mjs";
import { MAX_LIST_LOTS } from "../params/consensus.mjs";
const { fieldBytes, fixed, u32le, i32le, noteCiphertextFor } = helpers;
export function createListingPayload({
  shareTableAtomic,
  sharePricesSats,
  anchorOutputIndexes = Array.from({ length: shareTableAtomic?.length ?? 8 }, (_, i) => i),
  outputs,
  sellerRefundPk,
  sellerRefundViewPkHex,
  sellerRecognitionCiphertextHex,
  relayNodePayoutScriptHex,
  rulesVersion = 1,
  refHeight = 0,
  currentPrice,
  noteRoot,
  changeCiphertextHex,
  listingProof,
  creditsSpent,
}) {
  if (sharePricesSats === undefined) throw new TypeError("sharePricesSats is required");
  if (currentPrice === undefined) throw new TypeError("currentPrice is required");
  if (!Array.isArray(shareTableAtomic) || shareTableAtomic.length < 1 || shareTableAtomic.length > MAX_LIST_LOTS)
    throw new RangeError(`LIST must contain 1 to ${MAX_LIST_LOTS} lot values`);
  for (const value of shareTableAtomic)
    if (BigInt(value) < 0n || BigInt(value) > 0xffffffffffffffffn) throw new RangeError("lot value must fit u64");
  if (!Array.isArray(sharePricesSats) || sharePricesSats.length !== shareTableAtomic.length)
    throw new RangeError("LIST must commit one BTC unit price per lot");
  if (!Number.isSafeInteger(refHeight) || refHeight < 0 || !Number.isSafeInteger(currentPrice))
    throw new RangeError("refHeight/currentPrice is invalid");
  if (
    !Array.isArray(anchorOutputIndexes) ||
    anchorOutputIndexes.length !== shareTableAtomic.length ||
    anchorOutputIndexes.some((x) => !Number.isInteger(x) || x < 0 || x > 255) ||
    new Set(anchorOutputIndexes).size !== shareTableAtomic.length
  )
    throw new RangeError("LIST must map each lot to a unique anchor output index");
  if (!Number.isInteger(rulesVersion) || rulesVersion < 1 || rulesVersion > 0xffffffff)
    throw new RangeError("rulesVersion must fit a positive u32");
  const lots = shareTableAtomic.map((valueAtomic, i) => {
    const value = BigInt(valueAtomic);
    const unitPriceSats = Number(sharePricesSats[i]);
    if (!Number.isSafeInteger(unitPriceSats) || unitPriceSats < 1)
      throw new RangeError(`lot ${i} unit price must be a positive integer`);
    const priceSats = Number(lotAmountSats(unitPriceSats, value));
    return { valueAtomic, unitPriceSats, priceSats };
  });
  const burnQuote = quoteCurrentPriceListingBurn({
    currentPrice,
    lots,
  });
  const lotGrossPricesSats = lots.map((lot) => lot.priceSats);
  const unitPriceSats = lots.map((lot) => lot.unitPriceSats);
  const shareTableHash = computeShareTableHash(shareTableAtomic, sharePricesSats);
  const envelope = Bytes.from(
    encodeEnvelope({
      type: ENVELOPE_TYPES.LIST,
      version: 1,
      assetId: 0,
      memoHash: Bytes.from(shareTableHash, "hex"),
    }),
  );
  const fields = {
    shareTableAtomic: shareTableAtomic.map(String),
    sharePricesSats: sharePricesSats.map(Number),
    unitPriceSats,
    lotGrossPricesSats,
    refHeight,
    burnsAtomic: burnQuote.burnsAtomic,
    sellerBurnAtomic: burnQuote.sellerBurnAtomic,
    vPubOutAtomic: burnQuote.vPubOutAtomic,
    buyerLotValuesAtomic: burnQuote.buyerLotValuesAtomic,
    ...(noteRoot === undefined ? {} : { noteRoot: String(noteRoot) }),
    ...(changeCiphertextHex === undefined ? {} : { changeCiphertextHex }),
    ...(listingProof === undefined ? {} : { listingProof }),
    ...(creditsSpent === undefined ? {} : { creditsSpent: Number(creditsSpent) }),
    shareTableHash,
    anchorOutputIndexes,
    sellerRefundPk: String(sellerRefundPk),
    sellerRefundViewPkHex,
    sellerRecognitionCiphertextHex,
    rulesVersion,
    // The hbody serializer enforces the TRANSFER relay script rule (allowed type, canonical lowercase hex).
    ...(relayNodePayoutScriptHex === undefined ? {} : { relayNodePayoutScriptHex }),
  };
  const hbody = computeMarketPayloadHbody({
    type: "LIST",
    fields,
    outputs,
    envelope,
  });
  const record = {
    type: "LIST",
    version: 1,
    ...fields,
    envelopeHex: envelope.toString("hex"),
    hbody,
  };
  return {
    ...record,
    payload: encodeMarketPayload("LIST", record, { compactRecord: true }),
    payloadHex: encodeMarketPayload("LIST", record, {
      compactRecord: true,
    }).toString("hex"),
  };
}

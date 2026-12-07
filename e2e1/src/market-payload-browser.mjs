import {
  createCancelPayload,
  createDigestPayload,
  createListingPayload,
  createMultiListingBuyPayload,
  createStakePayload,
  createUnstakePayload,
  createVoucherBuyPayload,
  decodeMarketPayload,
  encodeMarketPayload,
  decodeCanonicalBinaryPayload,
  encodePayloadHeader,
  decodePayloadHeader,
  decodeZsatPayload,
} from "../../packages/zsat-core/src/index.mjs";

export const hexBytes = (hex, label = "hex") => {
  if (typeof hex !== "string" || hex.length % 2 !== 0 || !/^(?:[0-9a-f]{2})*$/i.test(hex)) {
    throw new TypeError(`${label} must be even-length hexadecimal`);
  }
  return Uint8Array.from(hex.match(/.{2}/g)?.map((byte) => Number.parseInt(byte, 16)) ?? []);
};

export const bytesHex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

const asBytes = (input) => (typeof input === "string" ? hexBytes(input) : input);

const decodeMarketPayloadBrowser = (input, options) => decodeMarketPayload(asBytes(input), options);
const decodeCanonicalBinaryPayloadBrowser = (input, options) => decodeCanonicalBinaryPayload(asBytes(input), options);
const decodePayloadHeaderBrowser = (input, options) => decodePayloadHeader(asBytes(input), options);
const decodeZsatPayloadBrowser = (input) => decodeZsatPayload(asBytes(input));

export {
  encodeMarketPayload as encodeCanonicalBinaryPayloadBrowser,
  decodeCanonicalBinaryPayloadBrowser,
  encodePayloadHeader as encodePayloadHeaderBrowser,
  decodePayloadHeaderBrowser,
  decodeZsatPayloadBrowser,
  createMultiListingBuyPayload as createMultiListingBuyPayloadBrowser,
  createListingPayload as createListingPayloadBrowser,
  createCancelPayload as createCancelPayloadBrowser,
  createStakePayload as createStakePayloadBrowser,
  createDigestPayload as createDigestPayloadBrowser,
  createUnstakePayload as createUnstakePayloadBrowser,
  createVoucherBuyPayload as createVoucherBuyPayloadBrowser,
  decodeMarketPayloadBrowser,
};

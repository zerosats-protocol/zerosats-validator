import {
  computeClaimPayloadHash,
  encodeClaimPayload,
  decodeClaimPayload,
} from "../../packages/zsat-core/src/encoding/claim-payload.mjs";
import { bytesHex, hexBytes } from "./market-payload-browser.mjs";

export const computeClaimPayloadHashBrowser = computeClaimPayloadHash;
export const encodeClaimPayloadBrowser = encodeClaimPayload;
export const claimBytesHex = bytesHex;
export function decodeClaimPayloadBrowser(input, options) {
  const bytes = typeof input === "string" ? hexBytes(input, "CLAIM payload") : input;
  return decodeClaimPayload(bytes, options);
}

import {
  decodePayloadHeader,
  encodePayloadHeader,
  PAYLOAD_TYPES,
} from "../../../packages/zsat-core/src/encoding/payload-envelope.mjs";

export const PAYLOAD_TYPES_BROWSER = PAYLOAD_TYPES;
export const encodePayloadHeaderBrowser = encodePayloadHeader;
export const decodePayloadHeaderBrowser = decodePayloadHeader;

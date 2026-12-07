import { Bytes } from "./bytes.mjs";
import { decodeClaimPayload } from "./claim-payload.mjs";
import { decodeCanonicalBinaryPayload } from "./market-payload-codec.mjs";
import { decodeMarketPayload } from "./market-payload-other.mjs";
import { decodeMintPayloadV4 } from "./mint-payload-v3.mjs";
import { decodePayloadHeader } from "./payload-envelope.mjs";

/** Decode one active ZSAT payload through the consensus-selected format decoder. */
export function decodeZsatPayload(input) {
  const payload = Bytes.from(input);
  if (payload.length < 8) throw new RangeError("ZSAT payload is shorter than its header");
  const header = decodePayloadHeader(payload.subarray(0, 8));

  if (header.type === "MINT") {
    return { ...decodeMintPayloadV4(payload), type: "MINT" };
  }
  if (header.type === "TRANSFER") {
    return decodeCanonicalBinaryPayload(payload, "TRANSFER");
  }
  if (header.type === "CLAIM") {
    return decodeClaimPayload(payload);
  }
  return decodeMarketPayload(payload);
}

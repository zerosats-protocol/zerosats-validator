import { Bytes } from "../encoding/bytes.mjs";
import { computeMarketPayloadHbody } from "../encoding/market-payload.mjs";
import { computeHbody } from "../encoding/hbody.mjs";
export function payloadHbodyMatches(payload, outputs) {
  try {
    if (payload.type === "TRANSFER") {
      const envelope = Bytes.from(payload.envelopeHex ?? "", "hex");
      const noteCiphertext = Bytes.concat((payload.ciphertextsHex ?? []).map((hex) => Bytes.from(hex, "hex")));
      return (
        computeHbody({
          outputs: outputs.map((x) => ({
            valueSats: x.sats,
            script: Bytes.from(x.scriptHex, "hex"),
          })),
          envelope,
          noteCiphertext,
          ...(payload.relayNodePayoutScriptHex === undefined
            ? {}
            : { relayNodePayoutScriptHex: payload.relayNodePayoutScriptHex }),
        }).toString() === String(payload.hbody)
      );
    }
    const fields = { ...payload };
    for (const key of ["type", "version", "envelopeHex", "envelope", "hbody", "payloadHex", "payload"])
      delete fields[key];
    const actual = computeMarketPayloadHbody({
      type: payload.type,
      fields,
      outputs,
      envelope: payload.envelope,
    });
    return BigInt(actual) === BigInt(payload.hbody);
  } catch {
    return false;
  }
}

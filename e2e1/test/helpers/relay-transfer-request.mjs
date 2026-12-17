// A TRANSFER draft and its quote that pass every relay check up to the proof, whose bytes are made up.
import { readFile } from "node:fs/promises";
import { computeHbody } from "../../../packages/zsat-core/src/encoding/hbody.mjs";
import { encodeMarketPayload } from "../../src/market-payload.mjs";

export async function transferRelayRequest() {
  const payoutScriptHex = `0014${"66".repeat(20)}`;
  const outputs = [{ sats: 240n, scriptHex: "51024e73" }];
  const vectors = JSON.parse(
    await readFile(new URL("../../fixtures/encoding-v1/golden-vectors.json", import.meta.url), "utf8"),
  );
  const { input } = vectors.find(({ type }) => type === "TRANSFER");
  const record = {
    ...input,
    creditsSpent: 1,
    relayNodePayoutScriptHex: payoutScriptHex,
  };
  record.proof = Buffer.from(input.proof, "hex");
  record.hbody = computeHbody({
    outputs: outputs.map(({ sats, scriptHex }) => ({
      valueSats: sats,
      script: Buffer.from(scriptHex, "hex"),
    })),
    envelope: Buffer.from(record.envelopeHex, "hex"),
    noteCiphertext: Buffer.from(record.ciphertextsHex.join(""), "hex"),
    relayNodePayoutScriptHex: payoutScriptHex,
  }).toString();
  const payloadHex = Buffer.from(encodeMarketPayload("TRANSFER", record, { bodyEncodingVersion: 2 })).toString("hex");
  return {
    draft: {
      payloadHex,
      outputs: outputs.map(({ sats, scriptHex }) => ({
        scriptHex,
        amountSats: String(sats),
      })),
    },
    quote: {
      operation: "TRANSFER",
      requiredVouchers: "1",
      nodePayoutScriptHex: payoutScriptHex,
    },
  };
}

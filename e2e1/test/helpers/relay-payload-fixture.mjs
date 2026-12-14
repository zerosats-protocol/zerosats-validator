// Golden-vector payloads of the types that spend notes, with a chosen nullifier, and transactions that carry them.
import { readFileSync } from "node:fs";
import { Transaction } from "@scure/btc-signer";
import { encodeMarketPayload } from "../../src/market-payload.mjs";
import { computeHbody } from "../../../packages/zsat-core/src/encoding/hbody.mjs";
import { payloadCarrier } from "../../wallet-api/shared.mjs";

const vectors = JSON.parse(
  readFileSync(new URL("../../fixtures/encoding-v1/golden-vectors.json", import.meta.url), "utf8"),
);
const bytes = (hex) => Uint8Array.from(Buffer.from(hex, "hex"));
const carrierKeyHex = "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";

export const relayPayoutScriptHex = `0014${"66".repeat(20)}`;
export const relayOutputs = [{ sats: 240n, scriptHex: "51024e73" }];

export function transferPayloadHex({
  nullifiers,
  creditsSpent = 1,
  payoutScriptHex = relayPayoutScriptHex,
  outputs = relayOutputs,
}) {
  const { input } = vectors.find(({ type }) => type === "TRANSFER");
  const record = {
    ...input,
    nullifiers,
    creditsSpent,
    relayNodePayoutScriptHex: payoutScriptHex,
    proof: bytes(input.proof),
  };
  record.hbody = computeHbody({
    outputs: outputs.map(({ sats, scriptHex }) => ({ valueSats: sats, script: bytes(scriptHex) })),
    envelope: bytes(record.envelopeHex),
    noteCiphertext: bytes(record.ciphertextsHex.join("")),
    relayNodePayoutScriptHex: payoutScriptHex,
  }).toString();
  return Buffer.from(encodeMarketPayload("TRANSFER", record, { bodyEncodingVersion: 2 })).toString("hex");
}

/** A LIST or STAKE payload whose proof names `nullifiers`; its hbody is the vector's, so it binds no transaction. */
export function marketProofPayloadHex(type, nullifiers) {
  const { input } = vectors.find((vector) => vector.type === type);
  const field = type === "LIST" ? "listingProof" : "stakeProof";
  // The vectors carry no proof of these types; the TRANSFER vector's bytes are a well-formed one.
  const proof = bytes(vectors.find((vector) => vector.type === "TRANSFER").input.proof);
  const record = { ...input, [field]: { proof, publicSignals: [...nullifiers, "3", "4"] } };
  return Buffer.from(encodeMarketPayload(type, record, { compactRecord: true, bodyEncodingVersion: 2 })).toString(
    "hex",
  );
}

/** { txid, hex } of a transaction whose only input carries the payload in an inline carrier leaf. */
export function carrierTransaction(payloadHex, outputs = relayOutputs, parentByte = "ab") {
  const carrier = payloadCarrier(payloadHex, carrierKeyHex);
  const [[controlBlock, leafScript]] = carrier.tapLeafScript;
  const { version, internalKey, merklePath } = controlBlock;
  const control = Buffer.concat([Buffer.from([version]), internalKey, ...merklePath]);
  const transaction = new Transaction({ allowUnknownOutputs: true, disableScriptCheck: true });
  for (const { sats, scriptHex } of outputs) transaction.addOutput({ amount: sats, script: bytes(scriptHex) });
  transaction.addInput({
    txid: parentByte.repeat(32),
    index: 0,
    // The stored leaf script ends with its leaf version byte, which the witness does not carry.
    finalScriptWitness: [new Uint8Array(64).fill(1), leafScript.slice(0, -1), Uint8Array.from(control)],
  });
  return { txid: transaction.id, hex: Buffer.from(transaction.toBytes(true, true)).toString("hex") };
}

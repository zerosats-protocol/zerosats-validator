import { createHash } from "node:crypto";
import { isZsatCarrierInput } from "../../../packages/zsat-core/src/encoding/script-validation.mjs";

const P2TR_SCRIPT_HEX = `5120${"11".repeat(32)}`;

function payloadCarrierWitness(payloadHex) {
  const chunks = [];
  for (let offset = 0; offset < payloadHex.length; offset += 1_040) {
    const chunk = payloadHex.slice(offset, offset + 1_040);
    const byteLength = chunk.length / 2;
    if (byteLength <= 75) chunks.push(byteLength.toString(16).padStart(2, "0"));
    else if (byteLength <= 255) chunks.push(`4c${byteLength.toString(16).padStart(2, "0")}`);
    else chunks.push(`4d${byteLength.toString(16).padStart(4, "0").match(/../g).reverse().join("")}`);
    chunks.push(chunk);
  }
  const leafScriptHex = `20${"22".repeat(32)}ac0063${chunks.join("")}68`;
  const controlBlockHex = `c0${"33".repeat(32)}`;
  return [`${"01".repeat(64)}`, leafScriptHex, controlBlockHex];
}

// LIST node assignment hashes the confirming block's header hash, so synthetic blocks without one get a fixed hash
// derived from their height. Blocks that name a hash keep it.
export function syntheticBlockHash(height) {
  return createHash("sha256").update(`ZSAT-TEST-BLOCK-${height}`, "utf8").digest("hex");
}

export function withSyntheticPayloadCarriers(blocks) {
  let fixtureInputIndex = 0;
  return blocks.map((block) => ({
    ...block,
    ...(block.blockHash === undefined && block.block_hash === undefined
      ? { blockHash: syntheticBlockHash(block.height) }
      : {}),
    transactions: (block.transactions ?? []).map((transaction) => {
      const hasPayload =
        typeof transaction.marketPayloadHex === "string" || typeof transaction.zsat_payload_hex === "string";
      const hasCarrierIndex =
        Object.hasOwn(transaction, "carrierInputIndex") || Object.hasOwn(transaction, "carrier_input_index");
      if (!hasPayload || hasCarrierIndex) return transaction;
      const inputs = [...(transaction.inputs ?? [])];
      const existingCarrierInputIndex = inputs.findIndex((input) => isZsatCarrierInput(input, input.prevout));
      if (existingCarrierInputIndex >= 0) {
        return { ...transaction, carrierInputIndex: existingCarrierInputIndex };
      }
      const carrierInputIndex = inputs.length;
      const outputSats = (transaction.outputs ?? []).reduce((total, output) => total + BigInt(output.sats), 0n);
      const sats = inputs.length === 0 ? outputSats : 0n;
      const txid = BigInt(fixtureInputIndex++).toString(16).padStart(64, "0");
      const carrierPayloadHex = transaction.marketPayloadHex ?? transaction.zsat_payload_hex;
      // The carrier records the last funded input as its origin: a BUY lists its anchor inputs first, so this is the
      // buyer's funding input, the one the payer rule uses when no carrier is present.
      const payerPrevout = [...inputs].reverse().find((input) => input.prevout)?.prevout;
      inputs.push({
        txid,
        vout: 0,
        witness: payloadCarrierWitness(carrierPayloadHex),
        prevout: {
          sats: sats.toString(),
          scriptHex: P2TR_SCRIPT_HEX,
          originScriptHex: payerPrevout?.scriptHex ?? payerPrevout?.originScriptHex ?? null,
        },
      });
      return { ...transaction, inputs, carrierInputIndex };
    }),
  }));
}

import { Bytes } from "./bytes.mjs";
import { createHash } from "./hash.mjs";
import { BN254_SCALAR_MODULUS } from "../params/consensus.mjs";
import { isAllowedPayoutScriptHex } from "./script-validation.mjs";
const FIELD = BN254_SCALAR_MODULUS;

export { BN254_SCALAR_MODULUS };

const u32le = (n) => {
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) throw new RangeError("u32 out of range");
  const b = Bytes.alloc(4);
  b.writeUInt32LE(n);
  return b;
};
const u64le = (n) => {
  const x = BigInt(n);
  if (x < 0n || x > 0xffffffffffffffffn) throw new RangeError("u64 out of range");
  const b = Bytes.alloc(8);
  b.writeBigUInt64LE(x);
  return b;
};
const bytes = (x) => Bytes.from(x);

// Canonical ZSAT-HBODY-v1 serialization: domain tag, counted BTC outputs
// (value + varbytes script), then length-prefixed envelope and note ciphertext.
export function serializeHbodyPreimage({ outputs, envelope, noteCiphertext, relayNodePayoutScriptHex }) {
  if (!Array.isArray(outputs)) throw new TypeError("outputs must be an array");
  const chunks = [Bytes.from("ZSAT-HBODY-v1\0", "ascii"), u32le(outputs.length)];
  for (const output of outputs) {
    const script = bytes(output.script);
    chunks.push(u64le(output.valueSats), u32le(script.length), script);
  }
  for (const item of [bytes(envelope), bytes(noteCiphertext)]) {
    chunks.push(u32le(item.length), item);
  }
  if (relayNodePayoutScriptHex !== undefined) {
    // Lowercase only, so one statement has one encoding (the payout type check accepts either case).
    if (
      !isAllowedPayoutScriptHex(relayNodePayoutScriptHex) ||
      relayNodePayoutScriptHex !== relayNodePayoutScriptHex.toLowerCase()
    )
      throw new TypeError("relay node payout script must be a standard script in canonical lowercase hex");
    const payoutScript = Bytes.from(relayNodePayoutScriptHex, "hex");
    chunks.push(Bytes.from("ZSAT-TRANSFER-RELAY-v1\0", "ascii"), u32le(payoutScript.length), payoutScript);
  }
  return Bytes.concat(chunks);
}

export function computeHbody(input) {
  const digest = createHash("sha256").update(serializeHbodyPreimage(input)).digest();
  return BigInt(`0x${Bytes.from(digest).reverse().toString("hex")}`) % BN254_SCALAR_MODULUS;
}

export function hbodyMatchesTransaction(input, publishedHbody) {
  try {
    return computeHbody(input) === BigInt(publishedHbody);
  } catch {
    return false;
  }
}

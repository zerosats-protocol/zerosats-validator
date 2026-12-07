import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { PAYLOAD_TYPES } from "../src/exp2/payload-envelope.mjs";
import { decodeGroth16Proof } from "../src/groth16-proof-binary.mjs";
import { compressGroth16Proof } from "../src/proof-point-compression.mjs";
import { decodeClaimPayload } from "../src/claim-payload.mjs";
import { decodeCanonicalBinaryPayload, decodeMarketPayload } from "../src/market-payload.mjs";
import { decodeMintPayloadV4 } from "../src/mint-payload-v3.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const marketSource = readFileSync(resolve(here, "../src/market-payload.mjs"), "utf8");
const keyMatch = marketSource.match(/const V2_KEYS\s*=\s*\[(.*?)\];/s);
if (!keyMatch) throw new Error("cannot load canonical binary field table");
const binaryKeys = [...keyMatch[1].matchAll(/'([^']+)'/g)].map((match) => match[1]);

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object" && !Buffer.isBuffer(value) && !(value instanceof Uint8Array)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export function normalizeLegacyValue(value, key = "") {
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    const bytes = Buffer.from(value);
    return key === "proof" && bytes.length === 256 ? decodeGroth16Proof(bytes) : bytes.toString("hex");
  }
  if (Array.isArray(value)) return value.map((item) => normalizeLegacyValue(item, key));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([childKey, child]) => [childKey, normalizeLegacyValue(child, childKey)]),
    );
  }
  return value;
}

export function decodeSample(type, bytes) {
  if (type === "MINT") return decodeMintPayloadV4(bytes);
  if (type === "CLAIM") return decodeClaimPayload(bytes);
  if (type === "TRANSFER") return decodeCanonicalBinaryPayload(bytes, "TRANSFER");
  return decodeMarketPayload(bytes);
}

function mintJsonRecord(decoded) {
  const record = {
    type: "MINT",
    version: 1,
    assetId: decoded.assetId,
    requestedShares: decoded.requestedShares,
    paymentSats: String(decoded.paymentSats),
    voucherSats: String(decoded.voucherSats),
    buyerPk: String(decoded.buyerPk),
    buyerViewPkHex: Buffer.from(decoded.buyerViewPk).toString("hex"),
    buyerCiphertextHex: Buffer.from(decoded.buyerCiphertext).toString("hex"),
  };
  if (decoded.referral && BigInt(decoded.referral.referrerPk ?? 0) !== 0n) {
    const referral = decoded.referral;
    record.referrerPk = String(referral.referrerPk);
    record.referrerViewPkHex = Buffer.from(referral.referrerViewPk).toString("hex");
    record.referrerCiphertextHex = Buffer.from(referral.referrerCiphertext).toString("hex");
  }
  record.hbody = String(decoded.hbody);
  record.envelopeHex = Buffer.from(decoded.envelope).toString("hex");
  return record;
}

function transferJsonRecord(decoded) {
  const record = normalizeLegacyValue(decoded);
  const proof =
    Buffer.isBuffer(decoded.proof) || decoded.proof instanceof Uint8Array
      ? decodeGroth16Proof(decoded.proof)
      : decoded.proof;
  return {
    type: "TRANSFER",
    version: 1,
    root: record.root,
    creditsSpent: record.creditsSpent,
    hbody: record.hbody,
    envelopeHex: record.envelopeHex,
    ciphertextsHex: record.ciphertextsHex,
    publicSignals: [...(record.nullifiers ?? []), ...(record.outputCommitments ?? [])],
    proof,
  };
}

function claimJsonBytes(decoded) {
  const record = normalizeLegacyValue(decoded);
  const compact = {
    ...record,
    proofs: record.proofs.map((item) => {
      const proofValue = item.proof?.proof;
      if (!proofValue || !Array.isArray(proofValue.pi_a)) return item;
      return { ...item, proof: { ...item.proof, proof: compressGroth16Proof(proofValue) } };
    }),
  };
  const json = Buffer.from(canonicalJson(compact), "utf8");
  const length = Buffer.alloc(4);
  length.writeUInt32LE(json.length);
  return Buffer.concat([Buffer.from("ZSAT\x01\x06\x02", "binary"), length, json]);
}

export function legacyJsonBytes(type, decoded) {
  if (type === "CLAIM") return claimJsonBytes(decoded);
  let record =
    type === "MINT"
      ? mintJsonRecord(decoded)
      : type === "TRANSFER"
        ? transferJsonRecord(decoded)
        : normalizeLegacyValue(decoded);
  if (type === "TRANSFER") return Buffer.from(JSON.stringify(record), "utf8");
  delete record.encodingVersion;
  delete record.envelope;
  record = { ...record, type, version: 1 };
  const body = Buffer.from(JSON.stringify(record), "utf8");
  return Buffer.concat([Buffer.from("ZSAT", "ascii"), Buffer.from([PAYLOAD_TYPES[type], 1]), body]);
}

export function legacyJsonFieldBytes(bytes, type) {
  let body = bytes;
  if (type === "TRANSFER") body = bytes;
  else if (type === "CLAIM") body = bytes.subarray(11);
  else body = bytes.subarray(6);
  const record = JSON.parse(body.toString("utf8"));
  const fieldBytes = Object.fromEntries(
    Object.entries(record).map(([key, value]) => [
      key,
      Buffer.byteLength(JSON.stringify(key)) + 1 + Buffer.byteLength(JSON.stringify(value)),
    ]),
  );
  const allocated = Object.values(fieldBytes).reduce((sum, length) => sum + length, 0);
  fieldBytes._bracesAndCommas = body.length - allocated;
  return fieldBytes;
}

function readBinaryValue(bytes, offset) {
  const tag = bytes[offset++];
  if (tag === 0) return offset;
  if (tag === 1) return offset + 1;
  if (tag === 2) return offset + 32;
  if (tag === 10) return offset + 256;
  if (tag === 6 || tag === 7) {
    const width = bytes[offset++];
    return offset + width;
  }
  if (tag === 3 || tag === 9) {
    const length = bytes.readUInt16LE(offset);
    return offset + 2 + length;
  }
  if (tag === 4) {
    const count = bytes.readUInt16LE(offset);
    offset += 2;
    for (let index = 0; index < count; index += 1) offset = readBinaryValue(bytes, offset);
    return offset;
  }
  if (tag === 5) {
    const count = bytes.readUInt16LE(offset);
    offset += 2;
    for (let index = 0; index < count; index += 1) {
      const id = bytes.readUInt16LE(offset);
      offset += 2;
      if (id === 0xffff) {
        const length = bytes.readUInt16LE(offset);
        offset += 2 + length;
      }
      offset = readBinaryValue(bytes, offset);
    }
    return offset;
  }
  throw new Error(`unknown binary value tag ${tag}`);
}

export function binaryFieldBytes(bytes) {
  if (bytes[8] === 4 && bytes[7] === PAYLOAD_TYPES.MINT) {
    return {
      assetId: 4,
      requestedShares: 4,
      paymentSats: 8,
      voucherSats: 8,
      buyerPk: 32,
      buyerViewPk: 32,
      buyerCiphertext: 176,
      referralFlagAndOptionalReferral: 1,
      hbody: 32,
      envelope: 38,
      _headerAndBodyVersion: 9,
    };
  }
  const body = bytes.subarray(9);
  if (body[0] !== 5) return { _bodyBytes: bytes.length - 9, _headerAndBodyVersion: 9 };
  let offset = 3;
  const count = body.readUInt16LE(1);
  const fields = {};
  for (let index = 0; index < count; index += 1) {
    const start = offset;
    const id = body.readUInt16LE(offset);
    offset += 2;
    let key = binaryKeys[id];
    if (id === 0xffff) {
      const length = body.readUInt16LE(offset);
      offset += 2;
      key = body.subarray(offset, offset + length).toString("utf8");
      offset += length;
    }
    offset = readBinaryValue(body, offset);
    fields[key ?? `field_${id}`] = offset - start;
  }
  fields._headerAndBodyMapBytes = 9 + 3;
  return fields;
}

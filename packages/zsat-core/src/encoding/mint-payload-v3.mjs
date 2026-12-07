import { Bytes } from "./bytes.mjs";
import { BN254_SCALAR_MODULUS } from "../params/consensus.mjs";
import { NOTE_CIPHERTEXT_BYTES } from "./note-ciphertext.mjs";
const FIELD = BN254_SCALAR_MODULUS;
// Compatibility filename: this module encodes and decodes only the current formal MINT body v4.
import { ENVELOPE_TYPES, parseEnvelope } from "./envelope.mjs";
import { computeHbody } from "./hbody.mjs";
import { decodePayloadHeader, encodePayloadHeader } from "./payload-envelope.mjs";

export const ZSAT_MINT_MAGIC = Bytes.from("ZSAT", "ascii");

const CIPHER = NOTE_CIPHERTEXT_BYTES;

function intBytes(value, size) {
  let remaining = BigInt(value);
  if (remaining < 0n || remaining >= 1n << BigInt(size * 8)) {
    throw new RangeError("integer out of range");
  }
  const bytes = Bytes.alloc(size);
  for (let index = 0; index < size; index += 1) {
    bytes[index] = Number(remaining & 255n);
    remaining >>= 8n;
  }
  return bytes;
}

function readInt(bytes) {
  let value = 0n;
  for (let index = bytes.length - 1; index >= 0; index -= 1) {
    value = (value << 8n) | BigInt(bytes[index]);
  }
  return value;
}

function fieldBytes(value, label) {
  const scalar = BigInt(value);
  if (scalar < 0n || scalar >= FIELD) throw new RangeError(`${label} is not a canonical field`);
  return intBytes(scalar, 32);
}

function readField(bytes, label) {
  const scalar = readInt(bytes);
  if (scalar >= FIELD) throw new RangeError(`${label} is not a canonical field`);
  return scalar.toString();
}

function fixedBytes(value, size, label) {
  const bytes = Bytes.from(value);
  if (bytes.length !== size) throw new RangeError(`${label} must be ${size} bytes`);
  return bytes;
}

function hasReferral(referral) {
  return BigInt(referral?.referrerPk ?? 0) !== 0n;
}

export function mintV4HbodyCiphertext(record) {
  const ciphertext = [
    fieldBytes(record.buyerPk, "buyerPk"),
    fixedBytes(record.buyerViewPk, 32, "buyerViewPk"),
    fixedBytes(record.buyerCiphertext, CIPHER, "buyerCiphertext"),
  ];
  const referral = record.referral;

  if (hasReferral(referral)) {
    ciphertext.push(
      Bytes.from([1]),
      fieldBytes(referral.referrerPk, "referrerPk"),
      fixedBytes(referral.referrerViewPk, 32, "referrerViewPk"),
      fixedBytes(referral.referrerCiphertext, CIPHER, "referrerCiphertext"),
    );
  } else {
    ciphertext.push(Bytes.from([0]));
  }
  return Bytes.concat(ciphertext);
}

export function encodeMintPayloadV4(record) {
  const envelope = fixedBytes(record.envelope, 38, "envelope");
  const parsed = parseEnvelope(envelope);
  if (parsed.kind !== "active" || parsed.type !== ENVELOPE_TYPES.MINT) {
    throw new TypeError("MINT v4 envelope has wrong type or version");
  }

  const referral = record.referral;
  const referred = hasReferral(referral);
  const fields = [
    encodePayloadHeader("MINT"),
    Bytes.from([4]),
    intBytes(record.assetId ?? 0, 4),
    intBytes(record.requestedShares, 4),
    intBytes(record.paymentSats, 8),
    intBytes(record.voucherSats, 8),
    fieldBytes(record.buyerPk, "buyerPk"),
    fixedBytes(record.buyerViewPk, 32, "buyerViewPk"),
    fixedBytes(record.buyerCiphertext, CIPHER, "buyerCiphertext"),
    Bytes.from([referred ? 1 : 0]),
  ];
  if (referred) {
    fields.push(
      fieldBytes(referral.referrerPk, "referrerPk"),
      fixedBytes(referral.referrerViewPk, 32, "referrerViewPk"),
      fixedBytes(referral.referrerCiphertext, CIPHER, "referrerCiphertext"),
    );
  }
  fields.push(fieldBytes(record.hbody, "hbody"), envelope);
  return Bytes.concat(fields);
}

export function decodeMintPayloadV4(payload) {
  const bytes = Bytes.from(payload);
  if (bytes.length < 9) throw new RangeError("MINT payload is truncated");

  const header = decodePayloadHeader(bytes.subarray(0, 8));
  if (header.type !== "MINT") throw new TypeError("wrong MINT header type");
  const bodyVersion = bytes[8];
  if (bodyVersion === 3) {
    throw new TypeError("MINT body v3 is not accepted by the formal decoder");
  }
  if (bodyVersion !== 4) throw new TypeError("unsupported MINT body encoding");

  const expectedNoReferralLength = 9 + 4 + 4 + 8 + 8 + 32 + 32 + CIPHER + 1 + 32 + 38;
  const expectedReferralLength = expectedNoReferralLength + 32 + 32 + CIPHER;
  if (bytes.length !== expectedNoReferralLength && bytes.length !== expectedReferralLength) {
    throw new RangeError("MINT payload has invalid length or trailing bytes");
  }

  let offset = 9;
  const take = (size) => {
    const value = bytes.subarray(offset, offset + size);
    offset += size;
    return value;
  };
  const assetId = Number(readInt(take(4)));
  const requestedShares = Number(readInt(take(4)));
  const paymentSats = readInt(take(8)).toString();
  const voucherSats = readInt(take(8)).toString();
  const buyerPk = readField(take(32), "buyerPk");
  const buyerViewPk = take(32);
  let buyerCiphertext;
  let referral;

  buyerCiphertext = take(CIPHER);
  const present = take(1)[0];
  if (present > 1) throw new TypeError("MINT referral presence flag must be 0 or 1");
  if (present === 1) {
    const referrerPk = readField(take(32), "referrerPk");
    if (BigInt(referrerPk) === 0n) throw new TypeError("MINT referral flag requires nonzero referrerPk");
    referral = {
      referrerPk,
      referrerViewPk: take(32),
      referrerCiphertext: take(CIPHER),
    };
  } else {
    referral = { referrerPk: "0" };
  }
  const invalidNoReferralLength = present === 0 && bytes.length !== expectedNoReferralLength;
  const invalidReferralLength = present === 1 && bytes.length !== expectedReferralLength;
  if (invalidNoReferralLength || invalidReferralLength) {
    throw new RangeError("MINT referral presence flag does not match payload length");
  }

  const hbody = readField(take(32), "hbody");
  const envelope = take(38);
  const parsed = parseEnvelope(envelope);
  if (parsed.kind !== "active" || parsed.type !== ENVELOPE_TYPES.MINT || parsed.assetId !== assetId) {
    throw new TypeError("MINT envelope has wrong kind, version, or asset id");
  }
  return {
    kind: 1,
    // Semantic MINT record version retained for compatibility; encodingVersion is the wire body version.
    version: 3,
    encodingVersion: bodyVersion,
    assetId,
    requestedShares,
    paymentSats,
    voucherSats,
    buyerPk,
    buyerViewPk,
    buyerCiphertext,
    referral,
    hbody,
    envelope,
  };
}

export function computeMintV4Hbody({ record, outputs }) {
  return computeHbody({
    outputs: outputs.map((output) => ({
      valueSats: output.sats,
      script: Bytes.from(output.scriptHex, "hex"),
    })),
    envelope: record.envelope,
    noteCiphertext: mintV4HbodyCiphertext(record),
  });
}

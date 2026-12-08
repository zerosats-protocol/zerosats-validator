import { Bytes } from "./bytes.mjs";
import { BN254_SCALAR_MODULUS, MINT_REFERRAL_MODES } from "../params/consensus.mjs";
import { NOTE_CIPHERTEXT_BYTES } from "./note-ciphertext.mjs";
const FIELD = BN254_SCALAR_MODULUS;
// Compatibility filename: this module encodes and decodes the formal MINT bodies v4 and v5. v5 (mint referral mode
// "btc-10pct", DESIGN-MINT-REFERRAL-BTC-20261207.md) carries only referrerPk in its referral section: the referrer is
// paid in BTC by an output, so there is no referrer note to encrypt. Which body a network accepts is a consensus rule
// (mint-verifier-implementation.mjs), not a decoder choice.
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

export const MINT_BODY_VERSIONS = Object.freeze({
  NOTE_REFERRAL: 4,
  BTC_REFERRAL: 5,
});

// The one MINT body a referral mode accepts: v4 (referrer note) under the original rule, v5 (referrerPk only) under
// "btc-10pct". The verifier judges the other body an invalid MINT; nodes treat it as an undecodable payload.
export function mintBodyVersionForReferralMode(mode) {
  if (mode === MINT_REFERRAL_MODES.BTC_10PCT) return MINT_BODY_VERSIONS.BTC_REFERRAL;
  if (mode === MINT_REFERRAL_MODES.ZSAT_NOTE_V1) return MINT_BODY_VERSIONS.NOTE_REFERRAL;
  throw new RangeError(`${String(mode)} is not a MINT referral mode`);
}

function bodyVersionOf(record) {
  const version = record.encodingVersion ?? MINT_BODY_VERSIONS.NOTE_REFERRAL;
  if (version !== MINT_BODY_VERSIONS.NOTE_REFERRAL && version !== MINT_BODY_VERSIONS.BTC_REFERRAL) {
    throw new TypeError("unsupported MINT body encoding");
  }
  return version;
}

// The referral section: v4 carries the referrer note's view key and ciphertext, v5 only the referrer's key.
function referralFields(record) {
  const referral = record.referral;
  if (!hasReferral(referral)) return [Bytes.from([0])];
  const fields = [Bytes.from([1]), fieldBytes(referral.referrerPk, "referrerPk")];
  if (bodyVersionOf(record) === MINT_BODY_VERSIONS.NOTE_REFERRAL) {
    fields.push(
      fixedBytes(referral.referrerViewPk, 32, "referrerViewPk"),
      fixedBytes(referral.referrerCiphertext, CIPHER, "referrerCiphertext"),
    );
  }
  return fields;
}

export function mintV4HbodyCiphertext(record) {
  return Bytes.concat([
    fieldBytes(record.buyerPk, "buyerPk"),
    fixedBytes(record.buyerViewPk, 32, "buyerViewPk"),
    fixedBytes(record.buyerCiphertext, CIPHER, "buyerCiphertext"),
    ...referralFields(record),
  ]);
}

function encodeMintPayload(record, version) {
  const envelope = fixedBytes(record.envelope, 38, "envelope");
  const parsed = parseEnvelope(envelope);
  if (parsed.kind !== "active" || parsed.type !== ENVELOPE_TYPES.MINT) {
    throw new TypeError(`MINT v${version} envelope has wrong type or version`);
  }
  // hbody is computed from the same record, so it must already name this body version (or none, for v4).
  if ((record.encodingVersion ?? MINT_BODY_VERSIONS.NOTE_REFERRAL) !== version) {
    throw new TypeError(`MINT record names body v${record.encodingVersion ?? 4}, not v${version}`);
  }
  const versioned = { ...record, encodingVersion: version };
  return Bytes.concat([
    encodePayloadHeader("MINT"),
    Bytes.from([version]),
    intBytes(record.assetId ?? 0, 4),
    intBytes(record.requestedShares, 4),
    intBytes(record.paymentSats, 8),
    intBytes(record.voucherSats, 8),
    fieldBytes(record.buyerPk, "buyerPk"),
    fixedBytes(record.buyerViewPk, 32, "buyerViewPk"),
    fixedBytes(record.buyerCiphertext, CIPHER, "buyerCiphertext"),
    ...referralFields(versioned),
    fieldBytes(record.hbody, "hbody"),
    envelope,
  ]);
}

export function encodeMintPayloadV4(record) {
  return encodeMintPayload(record, MINT_BODY_VERSIONS.NOTE_REFERRAL);
}

export function encodeMintPayloadV5(record) {
  return encodeMintPayload(record, MINT_BODY_VERSIONS.BTC_REFERRAL);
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
  if (bodyVersion !== MINT_BODY_VERSIONS.NOTE_REFERRAL && bodyVersion !== MINT_BODY_VERSIONS.BTC_REFERRAL) {
    throw new TypeError("unsupported MINT body encoding");
  }
  const noteReferral = bodyVersion === MINT_BODY_VERSIONS.NOTE_REFERRAL;

  const expectedNoReferralLength = 9 + 4 + 4 + 8 + 8 + 32 + 32 + CIPHER + 1 + 32 + 38;
  const expectedReferralLength = expectedNoReferralLength + 32 + (noteReferral ? 32 + CIPHER : 0);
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
    referral = noteReferral
      ? { referrerPk, referrerViewPk: take(32), referrerCiphertext: take(CIPHER) }
      : { referrerPk };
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

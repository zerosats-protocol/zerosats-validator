import { secp256k1 } from "@noble/curves/secp256k1.js";
import { hmac } from "@noble/hashes/hmac.js";
import { scryptAsync } from "@noble/hashes/scrypt.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, concatBytes } from "@noble/hashes/utils.js";
import {
  BN254_SCALAR_MODULUS,
  MAX_BUYER_KEY_INDEX,
  MAX_VIEW_KEY_SCAN_RANGE,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { PASSPHRASE_KDF_PARAMS } from "../../packages/zsat-core/src/params/address.mjs";

const FIELD = BN254_SCALAR_MODULUS;
const encoder = new TextEncoder();
// FROZEN_BEFORE_MINT: every wallet key follows from these labels; changing one changes every user's keys.
export const SIGNATURE_KEY_DOMAIN = "ZSAT-SIG-v1";
export const SEED_DOMAIN = "ZSAT-SEED-v1";
export const PASSPHRASE_SEED_DOMAIN = "ZSAT-SEED-PW-scrypt-v1";
export const WALLET_IDENTITY_KEY_DOMAIN = "ZSAT-WALLET-IDENTITY-v1\0";
export const VIEW_KEY_DOMAIN = "ZSAT-VIEW-v1";
export const BUY_ONE_TIME_KEY_DOMAIN = "ZSAT-BUY-ONE-TIME-v1\0";
export const MINT_ONE_TIME_KEY_DOMAIN = "ZSAT-MINT-ONE-TIME-v1\0";
export const MINT_VIEW_KEY_DOMAIN = "ZSAT-MINT-VIEW-KEY-v1\0";
// FROZEN_BEFORE_MINT: voucher purchases use a separate spend-key domain from MINT and market BUY.
export const VOUCHER_BUY_ONE_TIME_KEY_DOMAIN = "ZSAT-VOUCHER-BUY-v1\0";
// FROZEN_BEFORE_MINT: refund-owner keys are independent from note-owner keys.
export const REFUND_SPEND_KEY_DOMAIN = "ZSAT-REFUND-SPEND-v1\0";
// FROZEN_BEFORE_MINT (M6, not consensus): node signing keys from the wallet seed. Frozen with it: the message
// domain || network || 0x00 || u32le(index), the networks below, indexes up to 2^31 - 1 (the top bit is kept for a
// later variant) and the reduction mod (n - 1) + 1. Activation code version 0x01 means exactly this derivation.
export const NODE_SIGN_KEY_DOMAIN = "ZSAT-NODE-SIGN-v1\0";
export const MAX_NODE_SIGN_KEY_INDEX = 0x7fffffff;
export const NODE_SIGN_KEY_NETWORKS = Object.freeze(["mainnet", "signet", "regtest", "rehearsal"]);

// FROZEN_BEFORE_MINT: the viewing key inside a referral code, one per code.
export const REFERRAL_VIEW_KEY_DOMAIN = "ZSAT-REFERRAL-VIEW-v1\0";
const REFERRAL_KEY_SOURCE_BYTES = Object.freeze({ mint: 1, buy: 2 });

const COMPACT_SIGNATURE_BYTES = 65;
// 65 bytes in canonical padded base64 are exactly 88 characters ending in one "=".
const COMPACT_SIGNATURE_BASE64 = /^[A-Za-z0-9+/]{86}[AEIMQUYcgkosw048]=$/;
// BIP-137 header: 27 + recovery id (0-3) + 4 compressed + 4 P2SH-P2WPKH or 8 P2WPKH, so 27 to 42.
const MIN_COMPACT_SIGNATURE_HEADER = 27;
const MAX_COMPACT_SIGNATURE_HEADER = 42;

// A wallet returns a BIP-137 compact signature as base64 text or as bytes: 65 bytes, header first.
export function compactSignatureBytes(signature) {
  let bytes;
  if (signature instanceof Uint8Array) {
    bytes = signature;
  } else if (typeof signature === "string" && COMPACT_SIGNATURE_BASE64.test(signature)) {
    bytes = Uint8Array.from(atob(signature), (character) => character.charCodeAt(0));
  } else {
    throw new RangeError("Bitcoin signed message must be a 65-byte compact signature in base64");
  }
  if (bytes.length !== COMPACT_SIGNATURE_BYTES) {
    throw new RangeError("Bitcoin signed message must be a 65-byte compact signature");
  }
  if (bytes[0] < MIN_COMPACT_SIGNATURE_HEADER || bytes[0] > MAX_COMPACT_SIGNATURE_HEADER) {
    throw new RangeError("compact signature header must be 27 to 42");
  }
  return bytes;
}

// The 64 bytes r || s of a compact signature: what W8 hashes and what two signatures must share.
export function compactSignatureRs(signature) {
  return compactSignatureBytes(signature).subarray(1);
}

/**
 * W8: the one derivation from the wallet's signature to the seed every key follows from. sigKey hashes r || s only:
 * the header byte holds the recovery id and an address-type flag, which wallets may set differently for one key.
 * Without a passphrase seed = HMAC-SHA256(sigKey, "ZSAT-SEED-v1"); with one, the scrypt output of the NFKC
 * passphrase (salt sigKey) is appended to "ZSAT-SEED-PW-scrypt-v1".
 */
export async function deriveSeedFromSignature({ signature, passphrase = "" }) {
  const sigKey = sha256(concatBytes(encoder.encode(SIGNATURE_KEY_DOMAIN), compactSignatureRs(signature)));
  if (passphrase === "") return { sigKey, seed: hmac(sha256, sigKey, encoder.encode(SEED_DOMAIN)), kdf: "none" };
  if (typeof passphrase !== "string") throw new TypeError("passphrase must be text");
  const stretched = await scryptAsync(encoder.encode(passphrase.normalize("NFKC")), sigKey, PASSPHRASE_KDF_PARAMS);
  const seed = hmac(sha256, sigKey, concatBytes(encoder.encode(PASSPHRASE_SEED_DOMAIN), stretched));
  return { sigKey, seed, kdf: PASSPHRASE_KDF_PARAMS.name };
}

export async function seedHexFromSignature(signatureBase64) {
  return bytesToHex((await deriveSeedFromSignature({ signature: signatureBase64 })).seed);
}

// W3: a viewing secret for every use, from the seed at an index: HMAC-SHA256(seed, "ZSAT-VIEW-v1" || u32le(index)).
export function deriveViewSecretFromSeed({ seedHex, keyIndex }) {
  if (!Number.isSafeInteger(keyIndex) || keyIndex < 0 || keyIndex > 0xffffffff) {
    throw new RangeError("view key index must fit u32");
  }
  const index = new Uint8Array(4);
  new DataView(index.buffer).setUint32(0, keyIndex, true);
  return bytesToHex(hmac(sha256, hexToSeedBytes(seedHex), concatBytes(encoder.encode(VIEW_KEY_DOMAIN), index)));
}

// Operational note keys start after wallet identity index 0 so they cannot reuse its viewing key.
export function deriveOperationalViewSecretFromSeed({ seedHex, keyIndex, purpose }) {
  validateOperationalViewKeyIndex(keyIndex, purpose);
  return deriveViewSecretFromSeed({ seedHex, keyIndex });
}

export function validateOperationalViewKeyIndex(keyIndex, purpose = "operation") {
  if (!Number.isSafeInteger(keyIndex) || keyIndex < 1 || keyIndex > 0xffffffff) {
    throw new RangeError(`${purpose} requires a seed-derived view key index from 1 through u32 max`);
  }
  return keyIndex;
}

export function validateViewKeyScanRange(firstViewKeyIndex, lastViewKeyIndex, purpose = "view key scan") {
  validateOperationalViewKeyIndex(firstViewKeyIndex, `first ${purpose}`);
  validateOperationalViewKeyIndex(lastViewKeyIndex, `last ${purpose}`);
  if (lastViewKeyIndex < firstViewKeyIndex) {
    throw new RangeError(`last ${purpose} index must be at or after the first index`);
  }
  if (lastViewKeyIndex - firstViewKeyIndex + 1 > MAX_VIEW_KEY_SCAN_RANGE) {
    throw new RangeError(`${purpose} exceeds ${MAX_VIEW_KEY_SCAN_RANGE} viewing keys`);
  }
}

export async function deriveRefundSpendSecretFromSeed({ seedHex, keyIndex }) {
  validateOperationalViewKeyIndex(keyIndex, "refund spend key");
  const derived = await deriveSpendSecretFromSeed({
    seedHex,
    keyIndex,
    domainLabel: REFUND_SPEND_KEY_DOMAIN,
  });
  return {
    refundKeyIndex: derived.buyerKeyIndex,
    refundSpendSecret: derived.buyerSpendSecret,
  };
}

// The wallet's long-term spend secret, in its own domain so it never equals a MINT or BUY one-time key.
export async function deriveWalletIdentitySpendSecret({ seedHex }) {
  const { buyerSpendSecret } = await deriveSpendSecretFromSeed({
    seedHex,
    keyIndex: 0,
    domainLabel: WALLET_IDENTITY_KEY_DOMAIN,
  });
  return { spendSecret: buyerSpendSecret };
}

/**
 * M6: the node signing secret at `nodeIndex` for `network`, as 64 lowercase hex (the node-sign.key format):
 * d = (int_be(HMAC-SHA256(seed, NODE_SIGN_KEY_DOMAIN || network || 0x00 || u32le(nodeIndex))) mod (n - 1)) + 1, n the
 * secp256k1 order. Each index is an independent HMAC (no BIP32): a node key reveals neither the seed nor another key.
 */
export function deriveNodeSigningSecretFromSeed({ seedHex, network, nodeIndex }) {
  if (typeof seedHex !== "string" || !/^[0-9a-f]{64}$/i.test(seedHex)) {
    throw new RangeError("node signing key derivation needs the 32-byte wallet seed in hex");
  }
  if (!NODE_SIGN_KEY_NETWORKS.includes(network)) {
    throw new RangeError("node signing key network must be mainnet, signet, regtest or rehearsal");
  }
  if (!Number.isSafeInteger(nodeIndex) || nodeIndex < 0 || nodeIndex > MAX_NODE_SIGN_KEY_INDEX) {
    throw new RangeError(`node index must be an integer from 0 through ${MAX_NODE_SIGN_KEY_INDEX}`);
  }
  const index = new Uint8Array(4);
  new DataView(index.buffer).setUint32(0, nodeIndex, true);
  const message = concatBytes(encoder.encode(NODE_SIGN_KEY_DOMAIN), encoder.encode(network), Uint8Array.of(0), index);
  const order = secp256k1.Point.Fn.ORDER;
  const secret = (BigInt(`0x${bytesToHex(hmac(sha256, hexToSeedBytes(seedHex), message))}`) % (order - 1n)) + 1n;
  return secret.toString(16).padStart(64, "0");
}

/**
 * The viewing secret of the referral code for the MINT or BUY one-time key at `keyIndex`:
 * HMAC-SHA256(seed, REFERRAL_VIEW_KEY_DOMAIN || source byte || u64le(keyIndex)), an X25519 secret. A code with the
 * wallet's own viewing key would let anyone match it to the wallet's address. Only for networks that pay referrals in
 * bitcoin: where a referral is a private note ("zsat-note-v1"), that note is encrypted to the key in the code, and
 * wallet scans read it with the wallet's viewing key.
 */
export function deriveReferralViewSecretFromSeed({ seedHex, keySource, keyIndex }) {
  if (!Object.hasOwn(REFERRAL_KEY_SOURCE_BYTES, keySource)) {
    throw new RangeError("referral key source must be mint or buy");
  }
  const source = Uint8Array.of(REFERRAL_KEY_SOURCE_BYTES[keySource]);
  const message = concatBytes(encoder.encode(REFERRAL_VIEW_KEY_DOMAIN), source, u64IndexBytes(keyIndex));
  return bytesToHex(hmac(sha256, hexToSeedBytes(seedHex), message));
}

function hexToSeedBytes(seedHex) {
  const seedText = String(seedHex);
  const seed = Uint8Array.from(seedText.match(/.{2}/g) ?? [], (byte) => Number.parseInt(byte, 16));
  if (seed.length < 16 || seed.length > 64 || !/^(?:[0-9a-f]{2})+$/i.test(seedText))
    throw new RangeError("wallet seed must be 16 to 64 bytes in hex");
  return seed;
}

export async function deriveBuyerSpendSecretFromSignature({ signatureBase64, keyIndex }) {
  return deriveBuyerSpendSecretFromSeed({ seedHex: await seedHexFromSignature(signatureBase64), keyIndex });
}

export async function deriveBuyerSpendSecretFromSeed({ seedHex, keyIndex }) {
  return deriveSpendSecretFromSeed({ seedHex, keyIndex, domainLabel: BUY_ONE_TIME_KEY_DOMAIN });
}

export async function deriveMintSpendSecretFromSeed({ seedHex, keyIndex }) {
  return deriveSpendSecretFromSeed({ seedHex, keyIndex, domainLabel: MINT_ONE_TIME_KEY_DOMAIN });
}

export async function deriveVoucherBuySpendSecretFromSeed({ seedHex, keyIndex }) {
  return deriveSpendSecretFromSeed({ seedHex, keyIndex, domainLabel: VOUCHER_BUY_ONE_TIME_KEY_DOMAIN });
}

export async function deriveMintViewSecretFromSpendSecret({ buyerSpendSecret }) {
  const spendSecret = BigInt(buyerSpendSecret);
  if (spendSecret <= 0n || spendSecret >= FIELD) throw new RangeError("MINT spend secret must be canonical");
  // W3/R4 recovery: derive the viewing key from the MINT spend key so seed scans can decrypt MINT notes.
  return bytesToHex(sha256(encoder.encode(`${MINT_VIEW_KEY_DOMAIN}${spendSecret.toString()}`)));
}

function u64IndexBytes(keyIndex) {
  let indexValue;
  try {
    indexValue = BigInt(keyIndex);
  } catch {
    throw new RangeError("buyer key index must fit u64");
  }
  if (indexValue < 0n || indexValue > MAX_BUYER_KEY_INDEX) throw new RangeError("buyer key index must fit u64");
  const index = new Uint8Array(8);
  new DataView(index.buffer).setBigUint64(0, indexValue, true);
  return index;
}

async function deriveSpendSecretFromSeed({ seedHex, keyIndex, domainLabel }) {
  const seed = hexToSeedBytes(seedHex);
  const index = u64IndexBytes(keyIndex);
  const digest = bytesToHex(hmac(sha256, seed, concatBytes(encoder.encode(domainLabel), index)));
  return {
    buyerKeyIndex: BigInt(keyIndex).toString(),
    buyerSpendSecret: ((BigInt(`0x${digest}`) % (FIELD - 1n)) + 1n).toString(),
  };
}

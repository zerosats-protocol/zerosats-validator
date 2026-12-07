import { Bytes } from "../encoding/bytes.mjs";
import { createHash } from "../encoding/hash.mjs";
import { schnorr } from "@noble/curves/secp256k1.js";
const txidBytes = (value, label) => {
  if (!/^[0-9a-f]{64}$/i.test(String(value))) throw new TypeError(`${label} must be 32-byte hex`);
  return Bytes.from(value, "hex");
};

function u16le(value, label) {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff) throw new RangeError(`${label} must fit u16`);
  const bytes = Bytes.alloc(2);
  bytes.writeUInt16LE(value);
  return bytes;
}

function u32le(value, label) {
  if (!Number.isSafeInteger(value) || value < 0 || value > 0xffffffff) throw new RangeError(`${label} must fit u32`);
  const bytes = Bytes.alloc(4);
  bytes.writeUInt32LE(value);
  return bytes;
}

function digestPreimage({ stakeTxid, height, running_version, signal, stateRoot, state_root }) {
  if (!Number.isSafeInteger(height) || height < 0 || height > 0xffffffff)
    throw new RangeError("digest height must fit u32");
  const txid = txidBytes(stakeTxid, "stakeTxid");
  const root = txidBytes(stateRoot ?? state_root, "stateRoot");
  if (!signal || typeof signal !== "object" || Array.isArray(signal))
    throw new TypeError("DIGEST signal must be an object");
  const versionBytes = u16le(running_version, "DIGEST running_version");
  const version = signal.V;
  const activationHeight = signal.H;
  const versionSignalBytes = u16le(version, "DIGEST signal V");
  const activationHeightBytes = u32le(activationHeight, "DIGEST signal H");
  const ruleHash = txidBytes(signal.rule_hash, "DIGEST signal rule_hash");
  return Bytes.concat([
    txid,
    u32le(height, "digest height"),
    versionBytes,
    versionSignalBytes,
    activationHeightBytes,
    ruleHash,
    root,
  ]);
}

// V3 (audit 2026-10-31): the node also signs the hash of the block at `height` (display byte order, as
// getblockhash prints it). A DIGEST signed on another fork fails verification and is dropped, never adjudicated.
export function digestSigningMessage(fields) {
  const blockHash = txidBytes(fields.blockHash, "DIGEST blockHash");
  const apiUrl = fields.apiUrl ?? "";
  if (typeof apiUrl !== "string" || apiUrl.length > 120 || /[^\x00-\x7f]/.test(apiUrl)) {
    throw new TypeError("DIGEST apiUrl must be at most 120 ASCII bytes");
  }
  const apiUrlBytes = Uint8Array.from(apiUrl, (character) => character.charCodeAt(0));
  return createHash("sha256")
    .update("ZSAT-DIGEST-v4")
    .update(digestPreimage(fields))
    .update(blockHash)
    .update(u16le(apiUrlBytes.length, "DIGEST apiUrl length"))
    .update(apiUrlBytes)
    .digest();
}

export function signNodeDigest(fields, secretHex) {
  const secret = secretBytes(secretHex);
  if (secret.length !== 32) throw new RangeError("node signing secret must be 32 bytes");
  return Bytes.from(schnorr.sign(digestSigningMessage(fields), secret)).toString("hex");
}

export function nodeSignPublicKey(secretHex) {
  const secret = secretBytes(secretHex);
  if (secret.length !== 32) throw new RangeError("node signing secret must be 32 bytes");
  return Bytes.from(schnorr.getPublicKey(secret)).toString("hex");
}

export function unstakeSigningMessage({ stakeTxid }) {
  return createHash("sha256").update("ZSAT-UNSTAKE-v1").update(txidBytes(stakeTxid, "stakeTxid")).digest();
}

export function verifyNodeUnstake({ stakeTxid, nodeSignPk, sig }) {
  try {
    const publicKey = Bytes.from(nodeSignPk, "hex");
    const signature = Bytes.from(sig, "hex");
    return (
      publicKey.length === 32 &&
      signature.length === 64 &&
      schnorr.verify(signature, unstakeSigningMessage({ stakeTxid }), publicKey)
    );
  } catch {
    return false;
  }
}

export function signNodeUnstake(stakeTxid, secretHex) {
  const secret = secretBytes(secretHex);
  if (secret.length !== 32) throw new RangeError("node signing secret must be 32 bytes");
  return Bytes.from(schnorr.sign(unstakeSigningMessage({ stakeTxid }), secret)).toString("hex");
}

function secretBytes(secretHex) {
  if (typeof secretHex !== "string" || !/^(?:[0-9a-f]{2}){32}$/i.test(secretHex)) {
    throw new RangeError("node signing secret must be 32 bytes of hex");
  }
  return Bytes.from(secretHex, "hex");
}

export function verifyNodeDigest({ nodeSignPk, sig, ...fields }) {
  try {
    const publicKey = Bytes.from(nodeSignPk, "hex");
    const signature = Bytes.from(sig, "hex");
    if (publicKey.length !== 32 || signature.length !== 64) return false;
    const message = digestSigningMessage(fields);
    return schnorr.verify(signature, message, publicKey);
  } catch {
    return false;
  }
}

// M6 node activation code (ENCODING.md "Wallet-derived node signing keys"): the way a wallet hands a derived node
// signing key to install.sh. One bech32m line, HRP per network, 37 data bytes: version 0x01 || u32le(nodeIndex) ||
// the 32-byte secret big-endian. Version 0x01 means the ZSAT-NODE-SIGN-v1 derivation. FROZEN_BEFORE_MINT, not
// consensus. Errors carry a code and never the code text or the secret.
import { secp256k1 } from "@noble/curves/secp256k1.js";
import {
  BECH32_CHARSET,
  BECH32_CHECKSUM_LENGTH,
  BECH32M_CONST,
  bech32Encode,
  bech32ExpandHrp,
  bech32Polymod,
  bech32WordsToBytes,
  bytesToBech32Words,
} from "./bech32.mjs";

export const NODE_ACTIVATION_CODE_HRP = Object.freeze({
  mainnet: "zsnodesecret",
  signet: "tzsnodesecret",
  regtest: "rzsnodesecret",
  rehearsal: "pzsnodesecret",
});
export const NODE_ACTIVATION_CODE_VERSION = 1;
export const NODE_ACTIVATION_CODE_MAX_INDEX = 0x7fffffff;
const DATA_BYTES = 37;
// version (1 byte) || u32le node index (4 bytes) || secret: the secret starts after these.
const SECRET_OFFSET = Uint8Array.BYTES_PER_ELEMENT + Uint32Array.BYTES_PER_ELEMENT;
const MAX_CODE_LENGTH = 90;
const SECRET_HEX = /^[0-9a-f]{64}$/;

function codeError(code, message) {
  return Object.assign(new Error(message), { code });
}

function assertNetwork(network) {
  if (!Object.hasOwn(NODE_ACTIVATION_CODE_HRP, network)) {
    throw new RangeError("node activation code network must be mainnet, signet, regtest or rehearsal");
  }
}

function isValidSecret(secret) {
  return secret > 0n && secret < secp256k1.Point.Fn.ORDER;
}

/** The activation code (lowercase bech32m) for a node signing secret given as 64 hex. */
export function encodeNodeActivationCode({ network, nodeIndex, secretHex }) {
  assertNetwork(network);
  if (!Number.isSafeInteger(nodeIndex) || nodeIndex < 0 || nodeIndex > NODE_ACTIVATION_CODE_MAX_INDEX) {
    throw new RangeError(`node index must be an integer from 0 through ${NODE_ACTIVATION_CODE_MAX_INDEX}`);
  }
  if (typeof secretHex !== "string" || !SECRET_HEX.test(secretHex.toLowerCase())) {
    throw new RangeError("node signing secret must be 32 bytes of hex");
  }
  if (!isValidSecret(BigInt(`0x${secretHex}`))) throw new RangeError("node signing secret is outside [1, n - 1]");
  const data = new Uint8Array(DATA_BYTES);
  data[0] = NODE_ACTIVATION_CODE_VERSION;
  new DataView(data.buffer).setUint32(1, nodeIndex, true);
  data.set(
    Uint8Array.from(secretHex.match(/../g), (byte) => Number.parseInt(byte, 16)),
    SECRET_OFFSET,
  );
  return bech32Encode(NODE_ACTIVATION_CODE_HRP[network], bytesToBech32Words(data), BECH32M_CONST);
}

/**
 * The one activation code line in `text`, as install.sh reads a file or a paste: a UTF-8 BOM is dropped, each line is
 * trimmed (including \r), empty lines and lines starting with "#" are ignored, and exactly one line must remain.
 */
export function activationCodeLine(text) {
  if (typeof text !== "string") throw codeError("NODE_ACTIVATION_CODE_INVALID", "activation code must be text");
  const lines = text
    .replace(/^﻿/, "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
  if (lines.length !== 1) {
    throw codeError("NODE_ACTIVATION_CODE_LINES", "expected exactly one activation code line");
  }
  return lines[0];
}

/** Parses activation code text for `network`: { network, nodeIndex, secretHex } (secretHex lowercase). */
export function parseNodeActivationCode(text, network) {
  assertNetwork(network);
  const line = activationCodeLine(text);
  if (line.length > MAX_CODE_LENGTH) throw codeError("NODE_ACTIVATION_CODE_INVALID", "activation code is too long");
  if (line !== line.toLowerCase() && line !== line.toUpperCase()) {
    throw codeError("NODE_ACTIVATION_CODE_INVALID", "activation code mixes upper and lower case");
  }
  const code = line.toLowerCase();
  const separator = code.lastIndexOf("1");
  const hrp = separator > 0 ? code.slice(0, separator) : "";
  if (hrp !== NODE_ACTIVATION_CODE_HRP[network]) {
    const known = Object.values(NODE_ACTIVATION_CODE_HRP).includes(hrp);
    throw codeError(
      known ? "NODE_ACTIVATION_CODE_NETWORK" : "NODE_ACTIVATION_CODE_INVALID",
      known ? `activation code is not for ${network}` : "not a node activation code",
    );
  }
  const words = [];
  for (const character of code.slice(separator + 1)) {
    const word = BECH32_CHARSET.indexOf(character);
    if (word < 0) throw codeError("NODE_ACTIVATION_CODE_INVALID", "activation code has an invalid character");
    words.push(word);
  }
  if (words.length < BECH32_CHECKSUM_LENGTH || bech32Polymod([...bech32ExpandHrp(hrp), ...words]) !== BECH32M_CONST) {
    throw codeError("NODE_ACTIVATION_CODE_INVALID", "activation code checksum does not match");
  }
  const data = bech32WordsToBytes(words.slice(0, -BECH32_CHECKSUM_LENGTH));
  if (data === null || data.length !== DATA_BYTES) {
    throw codeError("NODE_ACTIVATION_CODE_INVALID", "activation code data has the wrong length");
  }
  if (data[0] !== NODE_ACTIVATION_CODE_VERSION) {
    throw codeError("NODE_ACTIVATION_CODE_VERSION", "activation code version is not supported");
  }
  const nodeIndex = new DataView(data.buffer, data.byteOffset).getUint32(1, true);
  if (nodeIndex > NODE_ACTIVATION_CODE_MAX_INDEX) {
    throw codeError("NODE_ACTIVATION_CODE_INVALID", "activation code node index is out of range");
  }
  const secretHex = Array.from(data.subarray(SECRET_OFFSET), (byte) => byte.toString(16).padStart(2, "0")).join("");
  if (!isValidSecret(BigInt(`0x${secretHex}`))) {
    throw codeError("NODE_ACTIVATION_CODE_INVALID", "activation code secret is outside [1, n - 1]");
  }
  return { network, nodeIndex, secretHex };
}

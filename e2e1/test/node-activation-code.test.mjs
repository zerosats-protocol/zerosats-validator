// M6 activation codes (ENCODING.md "Wallet-derived node signing keys"). The vector codes come from an independent
// Python bech32m encoder (embit) in scripts/generate_node_sign_key_vectors.py.
import test from "node:test";
import assert from "node:assert/strict";
import vectors from "../fixtures/node-sign-key-vectors.json" with { type: "json" };
import {
  NODE_ACTIVATION_CODE_HRP,
  activationCodeLine,
  encodeNodeActivationCode,
  parseNodeActivationCode,
} from "../../packages/zsat-core/src/encoding/node-activation-code.mjs";
import {
  BECH32M_CONST,
  BECH32_CONST,
  bech32Encode,
  bytesToBech32Words,
} from "../../packages/zsat-core/src/encoding/bech32.mjs";
import * as walletBrowser from "../src/wallet-browser.mjs";

const ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const signetVector = vectors.vectors.find((vector) => vector.network === "signet" && vector.nodeIndex === 1);

function rawCode(network, bytes, constant = BECH32M_CONST) {
  return bech32Encode(NODE_ACTIVATION_CODE_HRP[network], bytesToBech32Words(bytes), constant);
}

function dataBytes({ version = 1, nodeIndex = 1, secret = 5n, length = 37 } = {}) {
  const bytes = new Uint8Array(length);
  bytes[0] = version;
  new DataView(bytes.buffer).setUint32(1, nodeIndex, true);
  const secretHex = secret.toString(16).padStart(64, "0");
  bytes.set(Uint8Array.from(secretHex.match(/../g), (byte) => Number.parseInt(byte, 16)).subarray(0, length - 5), 5);
  return bytes;
}

function code(error) {
  return (thrown) => thrown.code === error;
}

test("activation codes match the independent encoder and round-trip", () => {
  for (const vector of vectors.vectors) {
    const encoded = encodeNodeActivationCode({
      network: vector.network,
      nodeIndex: vector.nodeIndex,
      secretHex: vector.secretHex,
    });
    assert.equal(encoded, vector.activationCode);
    assert.equal(encoded.length, vector.network === "mainnet" ? 79 : 80);
    assert.ok(encoded.startsWith(`${NODE_ACTIVATION_CODE_HRP[vector.network]}1`));
    assert.deepEqual(parseNodeActivationCode(encoded, vector.network), {
      network: vector.network,
      nodeIndex: vector.nodeIndex,
      secretHex: vector.secretHex,
    });
    assert.deepEqual(parseNodeActivationCode(encoded.toUpperCase(), vector.network).secretHex, vector.secretHex);
  }
  assert.equal(walletBrowser.encodeNodeActivationCode, encodeNodeActivationCode);
  assert.equal(walletBrowser.parseNodeActivationCode, parseNodeActivationCode);
});

test("activation code text: BOM, CRLF, blank lines, # comments and surrounding space; exactly one code line", () => {
  const { activationCode, secretHex } = signetVector;
  const file = `﻿# SECRET: Zerosats node signing key.\r\n\r\n  ${activationCode}  \r\n\n`;
  assert.equal(parseNodeActivationCode(file, "signet").secretHex, secretHex);
  assert.equal(activationCodeLine(`\n${activationCode}\n`), activationCode);
  for (const text of ["", "# only a comment\n", `${activationCode}\n${activationCode}\n`, `${activationCode} x\ny`]) {
    assert.throws(() => parseNodeActivationCode(text, "signet"), code("NODE_ACTIVATION_CODE_LINES"));
  }
  assert.throws(() => parseNodeActivationCode(42, "signet"), code("NODE_ACTIVATION_CODE_INVALID"));
});

test("activation codes reject typos, truncation, mixed case, other networks, versions and secrets out of range", () => {
  const { activationCode } = signetVector;
  const flipped = `${activationCode.slice(0, 30)}${activationCode[30] === "q" ? "p" : "q"}${activationCode.slice(31)}`;
  const invalid = [
    flipped,
    activationCode.slice(0, -1),
    activationCode.slice(0, 40),
    `${activationCode.slice(0, 20)}${activationCode.slice(20).toUpperCase()}`,
    `${activationCode}q`,
    activationCode.replace("tzsnodesecret1", "tzsnodesecretx"),
    "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4",
    `${activationCode}${"q".repeat(20)}`,
    rawCode("signet", dataBytes(), BECH32_CONST),
    rawCode("signet", dataBytes({ secret: 0n })),
    rawCode("signet", dataBytes({ secret: ORDER })),
    rawCode("signet", dataBytes({ secret: ORDER + 1n })),
    rawCode("signet", dataBytes({ length: 36 })),
    rawCode("signet", dataBytes({ length: 38 })),
    rawCode("signet", dataBytes({ nodeIndex: 2 ** 31 })),
  ];
  for (const text of invalid) {
    assert.throws(() => parseNodeActivationCode(text, "signet"), code("NODE_ACTIVATION_CODE_INVALID"), text);
  }
  assert.throws(
    () => parseNodeActivationCode(rawCode("signet", dataBytes({ version: 2 })), "signet"),
    code("NODE_ACTIVATION_CODE_VERSION"),
  );
  for (const network of ["mainnet", "regtest"]) {
    assert.throws(() => parseNodeActivationCode(activationCode, network), code("NODE_ACTIVATION_CODE_NETWORK"));
  }
  // Non-zero padding bits: 37 bytes leave 4 padding bits in the last data word.
  const words = bytesToBech32Words(dataBytes());
  words[words.length - 1] |= 1;
  assert.throws(
    () => parseNodeActivationCode(bech32Encode("tzsnodesecret", words, BECH32M_CONST), "signet"),
    code("NODE_ACTIVATION_CODE_INVALID"),
  );
  // Errors never carry the code or the secret.
  try {
    parseNodeActivationCode(flipped, "signet");
  } catch (error) {
    assert.ok(!error.message.includes(flipped.slice(14)) && !error.message.includes(signetVector.secretHex));
  }
});

test("encoding rejects a bad network, index or secret", () => {
  const base = { network: "signet", nodeIndex: 0, secretHex: signetVector.secretHex };
  for (const change of [
    { network: "testnet" },
    { nodeIndex: -1 },
    { nodeIndex: 2 ** 31 },
    { nodeIndex: 0.5 },
    { secretHex: "00".repeat(32) },
    { secretHex: ORDER.toString(16) },
    { secretHex: "ab".repeat(31) },
  ]) {
    assert.throws(
      () => encodeNodeActivationCode({ ...base, ...change }),
      { name: "RangeError" },
      JSON.stringify(change),
    );
  }
  assert.throws(() => parseNodeActivationCode(signetVector.activationCode, "testnet"), { name: "RangeError" });
});

import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  encodeGroth16Proof,
  decodeGroth16Proof,
  validateGroth16PublicInputs,
  BN254_SCALAR_MODULUS,
} from "../src/groth16-proof-binary.mjs";
import { encodeCanonicalBinaryPayload, decodeCanonicalBinaryPayload } from "../src/market-payload.mjs";
import {
  encodeCanonicalBinaryPayloadBrowser,
  decodeCanonicalBinaryPayloadBrowser,
} from "../src/market-payload-browser.mjs";

const proof = JSON.parse(
  await readFile(
    new URL("../fixtures/stage-c-regtest/stage-e-market/low-burn-list-1-payload.json", import.meta.url),
    "utf8",
  ),
).listingProof.proof;
test("fixed-width uncompressed Groth16 proof round trip", () => {
  const bytes = encodeGroth16Proof(proof);
  assert.equal(bytes.length, 256);
  assert.deepEqual(decodeGroth16Proof(bytes), proof);
});
test("fixed-width Groth16 decoder rejects length and noncanonical/off-curve G1 points", () => {
  const bytes = encodeGroth16Proof(proof);
  assert.throws(() => decodeGroth16Proof(bytes.subarray(0, 255)), /exactly 256/);
  assert.throws(() => decodeGroth16Proof(new Uint8Array(257)), /exactly 256/);
  const bad = bytes.slice();
  bad[31] = 0xff;
  assert.throws(() => decodeGroth16Proof(bad), /canonical|BN254/);
  const offCurve = bytes.slice();
  offCurve[32] = 3;
  assert.throws(() => decodeGroth16Proof(offCurve), /not on BN254/);
  for (const offset of [0, 32, 64, 96, 128, 160, 192, 224]) {
    const noncanonical = bytes.slice();
    noncanonical.fill(0, offset, offset + 32);
    noncanonical[offset + 31] = 0xff;
    assert.throws(() => decodeGroth16Proof(noncanonical), /canonical BN254 field element/);
  }
  const badG2 = bytes.slice();
  badG2.fill(0, 64, 192);
  assert.throws(() => decodeGroth16Proof(badG2), /G2 point/);
});
test("proof decoder explicitly rejects infinity encodings in A, B and C", () => {
  const bytes = encodeGroth16Proof(proof);
  const a = bytes.slice();
  a.fill(0, 0, 64);
  assert.throws(() => decodeGroth16Proof(a), /G1 point at infinity/);
  const b = bytes.slice();
  b.fill(0, 64, 192);
  assert.throws(() => decodeGroth16Proof(b), /G2 point at infinity/);
  const c = bytes.slice();
  c.fill(0, 192, 256);
  assert.throws(() => decodeGroth16Proof(c), /G1 point at infinity/);
});
test("shared public-input validator accepts r-1 and rejects r before proof verification", () => {
  assert.deepEqual(validateGroth16PublicInputs([BN254_SCALAR_MODULUS - 1n]), [(BN254_SCALAR_MODULUS - 1n).toString()]);
  assert.throws(() => validateGroth16PublicInputs([BN254_SCALAR_MODULUS]), /outside the scalar field/);
  assert.throws(() => validateGroth16PublicInputs(["01"]), /canonical nonnegative integer/);
});
test("fixed-width Groth16 decoder rejects a twist-curve G2 point outside the prime-order subgroup", () => {
  const bytes = encodeGroth16Proof(proof);
  // x=(1,0), y is a deterministic square root of x^3 + 3/(9+i).
  const coords = [
    "1",
    "0",
    "3610091866386166428467545612961983990332663701371483510632385378352395651980",
    "15975588672102553735566230729081043132501226101599136527557730645158523614371",
  ];
  for (let j = 0; j < 4; j++) {
    let n = BigInt(coords[j]);
    for (let i = 0; i < 32; i++) {
      bytes[64 + j * 32 + i] = Number(n & 255n);
      n >>= 8n;
    }
  }
  assert.throws(() => decodeGroth16Proof(bytes), /not in the BN254 prime-order subgroup/);
});
test("browser and validator payload encoders emit identical fixed-width proof bytes", () => {
  const record = {
    type: "TRANSFER",
    version: 1,
    root: "7",
    creditsSpent: 0,
    hbody: "11",
    envelopeHex: "00".repeat(38),
    ciphertextsHex: ["00"],
    proof: encodeGroth16Proof(proof),
    nullifiers: ["17", "19"],
    outputCommitments: ["23", "29"],
  };
  const validatorBytes = encodeCanonicalBinaryPayload("TRANSFER", record),
    browserBytes = Buffer.from(encodeCanonicalBinaryPayloadBrowser("TRANSFER", record));
  assert.deepEqual(Array.from(validatorBytes), Array.from(browserBytes));
  const decoded = decodeCanonicalBinaryPayload(validatorBytes, "TRANSFER");
  assert.equal(Object.hasOwn(decoded, "publicSignals"), false);
  assert.deepEqual(decoded.nullifiers, ["17", "19"]);
  assert.deepEqual(decodeCanonicalBinaryPayloadBrowser(browserBytes, "TRANSFER").outputCommitments, ["23", "29"]);
});
test("JSON shaped proof is not accepted by binary proof encoder", () => {
  assert.throws(
    () => encodeGroth16Proof({ pi_a: proof.pi_a, pi_b: proof.pi_b, pi_c: proof.pi_c }),
    /expected an uncompressed/,
  );
  const record = {
    type: "TRANSFER",
    version: 1,
    root: "7",
    creditsSpent: 0,
    hbody: "11",
    envelopeHex: "00".repeat(38),
    ciphertextsHex: ["00"],
    nullifiers: ["17", "19"],
    outputCommitments: ["23", "29"],
    proof: { pi_a: proof.pi_a, pi_b: proof.pi_b, pi_c: proof.pi_c, protocol: "groth16", curve: "bn128" },
  };
  assert.throws(() => encodeCanonicalBinaryPayload("TRANSFER", record), /256-byte Groth16 proof/);
  assert.throws(() => encodeCanonicalBinaryPayloadBrowser("TRANSFER", record), /256-byte Groth16 proof/);
});

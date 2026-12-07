import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { compressGroth16Proof, decompressGroth16Proof } from "../src/proof-point-compression.mjs";

test("BN254 Groth16 point compression round-trips the real regtest LIST proof", async () => {
  const report = JSON.parse(
    await readFile(
      new URL("../fixtures/stage-c-regtest/stage-e-market/low-burn-list-1-payload.json", import.meta.url),
      "utf8",
    ),
  );
  const original = report.listingProof.proof;
  const compressed = compressGroth16Proof(original);
  assert.equal(Buffer.from(compressed.pi_a, "hex").length, 32);
  assert.equal(Buffer.from(compressed.pi_b, "hex").length, 64);
  assert.equal(Buffer.from(compressed.pi_c, "hex").length, 32);
  assert.deepEqual(decompressGroth16Proof(compressed), {
    pi_a: original.pi_a,
    pi_b: original.pi_b,
    pi_c: original.pi_c,
    protocol: "groth16",
    curve: "bn128",
  });
});

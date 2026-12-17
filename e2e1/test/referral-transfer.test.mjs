import test from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { buildPoseidon } from "circomlibjs";
import { groth16 } from "snarkjs";
import { deriveTransferOutputRhosForInputs } from "../../packages/zsat-core/src/rules/transfer-rho.mjs";
import { encodeGroth16Proof } from "../../packages/zsat-core/src/encoding/proof-binary.mjs";
import { loadVerificationKey } from "../src/verification-keys.mjs";
import {
  verifyListingProof,
  verifyStakeProof,
  verifyTransferProof,
} from "../../packages/zsat-core/src/rules/proof-verifier.mjs";

await writeFile(
  new URL("../build/transfer2x2-referral/transfer2x2-referral_js/package.json", import.meta.url),
  '{\"type\":\"commonjs\"}\n',
);
const require = createRequire(import.meta.url);
const wcBuilder = require("../build/transfer2x2-referral/transfer2x2-referral_js/witness_calculator.js");
const poseidon = await buildPoseidon();
const P = (...xs) => poseidon.F.toObject(poseidon(xs.map(BigInt))).toString();

export async function referralSpendInput() {
  const spendSecret = "123456789";
  const rewardValue = "33333333333";
  const rewardRho = "54321";
  const buyerValue = "400000000000";
  const buyerRho = "98765";
  const ownerPk = P(spendSecret);
  const realLeaf = P("0", rewardValue, "0", ownerPk, rewardRho);
  const buyerLeaf = P("0", buyerValue, "5", ownerPk, buyerRho);
  let root = P(realLeaf, buyerLeaf);
  const pathElements = [[], []];
  const pathIndices = [Array(32).fill("0"), Array(32).fill("0")];
  let zero = "0";
  pathElements[0].push(buyerLeaf);
  pathIndices[0][0] = "0";
  pathElements[1].push(realLeaf);
  pathIndices[1][0] = "1";
  for (let level = 1; level < 32; level++) {
    pathElements[0].push(zero);
    pathElements[1].push(zero);
    root = P(root, zero);
    zero = P(zero, zero);
  }
  const input = {
    root,
    assetId: "0",
    vPubOut: "0",
    creditsSpent: "1",
    listingMode: "0",
    listingAmount: "0",
    hbody: "123456789",
    valueIn: [rewardValue, buyerValue],
    creditsIn: ["0", "5"],
    ownerPkIn: [ownerPk, ownerPk],
    rhoIn: [rewardRho, buyerRho],
    sIn: ["0", "0"],
    sk: [spendSecret, spendSecret],
    pathElements,
    pathIndices,
    valueOut: [(BigInt(rewardValue) + BigInt(buyerValue)).toString(), "0"],
    creditsOut: ["4", "0"],
    ownerPkOut: [ownerPk, ownerPk],
    rhoOut: await deriveTransferOutputRhosForInputs([spendSecret, spendSecret], [rewardRho, buyerRho]),
    sOut: ["333", "444"],
  };
  return input;
}

test("every transfer output, dummy included, needs a nonzero salt (N3)", async () => {
  const wasm = await readFile(
    new URL("../build/transfer2x2-referral/transfer2x2-referral_js/transfer2x2-referral.wasm", import.meta.url),
  );
  const wc = await wcBuilder(wasm);
  const valid = await wc.calculateWitness(await referralSpendInput(), true);
  // Signal 0 of every circom witness is the constant 1.
  assert.equal(valid[0], 1n);
  // Output 0 carries value; output 1 is a dummy (value 0, credits 0).
  const valueOutput = await referralSpendInput();
  valueOutput.sOut[0] = "0";
  await assert.rejects(wc.calculateWitness(valueOutput, true), /Assert Failed/);
  const dummyOutput = await referralSpendInput();
  dummyOutput.sOut[1] = "0";
  await assert.rejects(wc.calculateWitness(dummyOutput, true), /Assert Failed/);
  // A credits-only output (value 0, credits > 0) at index 1.
  const creditsOnly = await referralSpendInput();
  creditsOnly.creditsOut = ["3", "1"];
  creditsOnly.sOut[1] = "0";
  await assert.rejects(wc.calculateWitness(creditsOnly, true), /Assert Failed/);
  creditsOnly.sOut[1] = "555";
  assert.ok((await wc.calculateWitness(creditsOnly, true)).length > 1);
  const proving = await groth16.fullProve(
    await referralSpendInput(),
    new URL("../build/transfer2x2-referral/transfer2x2-referral_js/transfer2x2-referral.wasm", import.meta.url)
      .pathname,
    new URL("../build/transfer2x2-referral/transfer2x2-referral-local-test.zkey", import.meta.url).pathname,
  );
  // Loaded through the hash-pinned loader, so a build/ key that differs from consensus fails here.
  const vkey = await loadVerificationKey(
    "transfer2x2-referral",
    new URL("../build/transfer2x2-referral/verification_key.json", import.meta.url).pathname,
    "regtest",
  );
  assert.equal(await groth16.verify(vkey, proving.publicSignals, proving.proof), true);
});

test("nonzero-salt TRANSFER, LIST and STAKE proofs verify with the updated key", async () => {
  const input = await referralSpendInput();
  input.valueOut[0] = (BigInt(input.valueOut[0]) - 1n).toString();
  input.creditsOut[0] = "5";
  input.vPubOut = "1";
  input.creditsSpent = "0";
  input.listingMode = "1";
  input.listingAmount = "1";

  const wasmPath = new URL(
    "../build/transfer2x2-referral/transfer2x2-referral_js/transfer2x2-referral.wasm",
    import.meta.url,
  ).pathname;
  const zkeyPath = new URL("../build/transfer2x2-referral/transfer2x2-referral-local-test.zkey", import.meta.url)
    .pathname;
  const vkey = JSON.parse(
    await readFile(new URL("../build/transfer2x2-referral/verification_key.json", import.meta.url), "utf8"),
  );
  const transferInput = await referralSpendInput();
  const transferProof = await groth16.fullProve(transferInput, wasmPath, zkeyPath);
  const transferProofPackage = {
    proof: encodeGroth16Proof(transferProof.proof),
    nullifiers: transferProof.publicSignals.slice(0, 2),
    outputCommitments: transferProof.publicSignals.slice(2, 4),
  };
  const proving = await groth16.fullProve(input, wasmPath, zkeyPath);
  const proofBytes = encodeGroth16Proof(proving.proof);
  const proofPackage = {
    proof: proofBytes,
    nullifiers: proving.publicSignals.slice(0, 2),
    outputCommitments: proving.publicSignals.slice(2, 4),
  };
  const ciphertextHex = "00".repeat(176);

  const transferResult = await verifyTransferProof({
    network: "regtest",
    payload: {
      ...transferProofPackage,
      hbody: transferInput.hbody,
      root: transferInput.root,
      creditsSpent: transferInput.creditsSpent,
      ciphertextsHex: [ciphertextHex, ciphertextHex],
    },
    verificationKey: vkey,
  });
  assert.equal(transferResult.valid, true);

  const listingResult = await verifyListingProof({
    network: "regtest",
    payload: {
      listingProof: proofPackage,
      hbody: input.hbody,
      noteRoot: input.root,
      vPubOutAtomic: "1",
      changeCiphertextHex: ciphertextHex,
    },
    verificationKey: vkey,
  });
  assert.equal(listingResult.valid, true);

  const stakeResult = await verifyStakeProof({
    network: "regtest",
    payload: {
      stakeProof: proofPackage,
      hbody: input.hbody,
      noteRoot: input.root,
      stakeAtomic: "1",
      vPubOutAtomic: "1",
      changeCiphertextHex: ciphertextHex,
    },
    verificationKey: vkey,
  });
  assert.equal(stakeResult.valid, true);
});

test("the transfer circuit rejects an output rho not derived from the input nullifiers (audit M1)", async () => {
  const wasm = await readFile(
    new URL("../build/transfer2x2-referral/transfer2x2-referral_js/transfer2x2-referral.wasm", import.meta.url),
  );
  const wc = await wcBuilder(wasm);
  const derived = await referralSpendInput();
  for (const rhoOut of [
    ["111", "222"],
    [derived.rhoOut[1], derived.rhoOut[0]],
    [derived.rhoOut[0], derived.rhoOut[0]],
  ]) {
    await assert.rejects(wc.calculateWitness({ ...derived, rhoOut }, true), /Assert Failed/);
  }
  assert.ok((await wc.calculateWitness(derived, true)).length > 1);
});

test("the transfer circuit rejects spending more credits than the two input notes contain", async () => {
  const input = await referralSpendInput();
  input.creditsSpent = "6";
  input.creditsOut = ["0", "0"];
  const wasm = await readFile(
    new URL("../build/transfer2x2-referral/transfer2x2-referral_js/transfer2x2-referral.wasm", import.meta.url),
  );
  const wc = await wcBuilder(wasm);
  await assert.rejects(wc.calculateWitness(input, true));
});

import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { buildPoseidon } from "circomlibjs";
import { groth16 } from "../src/groth16-browser.mjs";
import { encodeGroth16Proof } from "../src/groth16-proof-binary.mjs";
import { BN254_SCALAR_MODULUS } from "../../packages/zsat-core/src/params/consensus.mjs";
import { deriveTransferOutputRhosForInputs } from "../../packages/zsat-core/src/rules/transfer-rho.mjs";

export async function createTransferProofSample(e2eRoot) {
  const poseidon = await buildPoseidon();
  const toField = (...values) => poseidon.F.toObject(poseidon(values.map(BigInt))).toString();
  const randomField = () => (BigInt(`0x${randomBytes(32).toString("hex")}`) % BN254_SCALAR_MODULUS).toString();
  const spendSecret = randomField();
  const rewardValue = "33333333333";
  const rewardRho = randomField();
  const buyerValue = "400000000000";
  const buyerRho = randomField();
  const ownerPk = toField(spendSecret);
  const realLeaf = toField("0", rewardValue, "0", ownerPk, rewardRho);
  const buyerLeaf = toField("0", buyerValue, "5", ownerPk, buyerRho);
  let root = toField(realLeaf, buyerLeaf);
  const pathElements = [[], []];
  const pathIndices = [Array(32).fill("0"), Array(32).fill("0")];
  let zero = "0";
  pathElements[0].push(buyerLeaf);
  pathElements[1].push(realLeaf);
  pathIndices[1][0] = "1";
  for (let level = 1; level < 32; level += 1) {
    pathElements[0].push(zero);
    pathElements[1].push(zero);
    root = toField(root, zero);
    zero = toField(zero, zero);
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
    sOut: [randomField(), randomField()],
  };
  const proofResult = await groth16.fullProve(
    input,
    resolve(e2eRoot, "build/transfer2x2-referral/transfer2x2-referral_js/transfer2x2-referral.wasm"),
    resolve(e2eRoot, "build/transfer2x2-referral/transfer2x2-referral-local-test.zkey"),
  );
  const signals = proofResult.publicSignals.map(String);
  return {
    payload: {
      proof: encodeGroth16Proof(proofResult.proof),
      nullifiers: signals.slice(0, 2),
      outputCommitments: signals.slice(2, 4),
      hbody: input.hbody,
      root: input.root,
      creditsSpent: input.creditsSpent,
      ciphertextsHex: ["00".repeat(176), "00".repeat(176)],
    },
  };
}

import test from "node:test";
import assert from "node:assert/strict";
import { buildPoseidon } from "circomlibjs";
import { groth16 } from "../src/groth16-browser.mjs";
import { prepareSpendInputs } from "../src/spend-witness.mjs";
import { buildTransferStatement } from "../src/transfer-statement.mjs";
import { deriveTransferOutputRhosForInputs } from "../../packages/zsat-core/src/rules/transfer-rho.mjs";

const poseidon = await buildPoseidon();
const P = (...values) => poseidon.F.toObject(poseidon(values.map(BigInt))).toString();
const build = (path) => new URL(`../build/transfer2x2-referral/${path}`, import.meta.url);

// One note given as both inputs would put its value into the outputs twice. Two layers refuse it: the circuit
// (transfer2x2-referral.circom, distinctNullifier: nf0 - nf1 must be non-zero) cannot produce such a proof, and
// consensus (proof-statements.mjs assertDistinctNullifiers) rejects duplicate public nullifiers in any statement.
test("the circuit refuses a witness that spends one note as both inputs", async () => {
  const spendSecret = "424242";
  const ownerPk = P(spendSecret);
  const note = { ownerPk, valueAtomic: "1000", credits: "0", rho: "9191", s: "17" };
  note.commitment = P(0, note.valueAtomic, note.credits, ownerPk, note.rho, note.s);
  const single = await prepareSpendInputs({ inputs: [{ note, spendSecret }], leafCommitments: [note.commitment] });
  // Forge the second input as a copy of the first: twice the value enters the circuit.
  const twice = (pair) => [pair[0], pair[0]];
  const forged = {
    ...single,
    realInputCount: 2,
    totalValueAtomic: 2000n,
    secondInputOwnerPk: ownerPk,
    outputRhos: await deriveTransferOutputRhosForInputs([spendSecret, spendSecret], [note.rho, note.rho]),
    circuitInputs: Object.fromEntries(
      Object.entries(single.circuitInputs).map(([key, value]) => [key, Array.isArray(value) ? twice(value) : value]),
    ),
  };
  const statement = await buildTransferStatement({
    prepared: forged,
    changeViewPkHex: "09".repeat(32),
    markerSats: 240,
    markerScriptHex: "51024e73",
  });
  assert.equal(statement.circuitInput.valueOut[0], "2000");
  await assert.rejects(
    groth16.fullProve(
      statement.circuitInput,
      build("transfer2x2-referral_js/transfer2x2-referral.wasm").pathname,
      build("transfer2x2-referral-local-test.zkey").pathname,
    ),
    /Assert Failed. Error in template Transfer2x2_\d+ line: 146/,
  );
  // The consensus layer is tested on duplicate public signals in nullifier-uniqueness.test.mjs.
});

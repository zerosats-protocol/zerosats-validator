import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  BN254_SCALAR_MODULUS,
  TRANSFER_NULLIFIER_TAG,
  TRANSFER_RHO_OUT_DOMAIN,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { poseidonHash } from "../../packages/zsat-core/src/rules/note-primitives.mjs";
import {
  deriveTransferNullifier,
  deriveTransferDummyInput,
  deriveTransferOutputRhos,
  deriveTransferOutputRhosForInputs,
  selectSpendableNotesByRho,
} from "../../packages/zsat-core/src/rules/transfer-rho.mjs";

// The rehearsal's circuit, and the one of the test networks' development key.
const circuitPaths = ["transfer2x2-referral.circom", "development/transfer2x2-referral.circom"].map((file) =>
  resolve(import.meta.dirname, "../circuits", file),
);

test("circuit constants match the single params definition", async () => {
  assert.equal(TRANSFER_RHO_OUT_DOMAIN, 6508617716810206809n);
  assert.equal(TRANSFER_NULLIFIER_TAG, 7n);
  for (const path of circuitPaths) {
    const circuit = await readFile(path, "utf8");
    assert.match(circuit, new RegExp(`outRhoHash\\[i\\]\\.inputs\\[0\\] <== ${TRANSFER_RHO_OUT_DOMAIN};`));
    assert.match(circuit, new RegExp(`nullifierHash\\[i\\]\\.inputs\\[2\\] <== ${TRANSFER_NULLIFIER_TAG};`));
    assert.match(circuit, /outRhoHash\[i\]\.out === rhoOut\[i\];/);
  }
});

test("output rhos are Poseidon(domain, nf0, nf1, index) of the input nullifiers", async () => {
  const nf0 = await deriveTransferNullifier("57", "123");
  const nf1 = await deriveTransferNullifier("58", "456");
  assert.equal(nf0, await poseidonHash([57n, 123n, 7n]));
  const [rho0, rho1] = await deriveTransferOutputRhos([nf0, nf1]);
  assert.equal(rho0, await poseidonHash([TRANSFER_RHO_OUT_DOMAIN, BigInt(nf0), BigInt(nf1), 0n]));
  assert.equal(rho1, await poseidonHash([TRANSFER_RHO_OUT_DOMAIN, BigInt(nf0), BigInt(nf1), 1n]));
  assert.notEqual(rho0, rho1);
  assert.deepEqual(await deriveTransferOutputRhosForInputs(["57", "58"], ["123", "456"]), [rho0, rho1]);
  // Swapping the inputs swaps the nullifier order and gives different output rhos.
  const swapped = await deriveTransferOutputRhosForInputs(["58", "57"], ["456", "123"]);
  assert.notEqual(swapped[0], rho0);
  await assert.rejects(deriveTransferNullifier("-1", "1"), /must be nonnegative/);
  // Like the circuit, a secret at or above the field modulus is reduced, not rejected.
  assert.equal(await deriveTransferNullifier((BN254_SCALAR_MODULUS + 57n).toString(), "123"), nf0);
});

test("TRANSFER quote padding input has a stable nullifier when voucher count changes", async () => {
  const first = await deriveTransferDummyInput("12345", "777", "888");
  const second = await deriveTransferDummyInput("12345", "777", "888");

  assert.deepEqual(first, {
    secret: "20672540630469661012790364918518913177377537524326472739731787234932926330107",
    rho: "5401385668806438918370584691447099923131731194374356601170248746189188894283",
  });
  assert.deepEqual(second, first);
  assert.notEqual(
    await deriveTransferNullifier(first.secret, first.rho),
    await deriveTransferNullifier("12345", "777"),
  );
});

test("a wallet keeps only the larger of two notes that share owner and rho", () => {
  const notes = [
    { ownerPk: "9", rho: "5", valueAtomic: "100", commitment: "11" },
    { ownerPk: "9", rho: "5", valueAtomic: "700", commitment: "12" },
    { ownerPk: "9", rho: "6", valueAtomic: "50", commitment: "13" },
    { ownerPk: "8", rho: "5", valueAtomic: "10", commitment: "14" },
    { ownerPk: "9", rho: "5", valueAtomic: "700", commitment: "10" },
  ];
  const kept = (input) =>
    selectSpendableNotesByRho(input)
      .map((note) => note.commitment)
      .sort();
  assert.deepEqual(kept(notes), ["10", "13", "14"]);
  assert.deepEqual(kept([...notes].reverse()), ["10", "13", "14"]);
  assert.throws(() => selectSpendableNotesByRho([{ ownerPk: "9", rho: "5", valueAtomic: "1" }]), /note commitment/);
  // More credits win when values tie; hex and decimal spellings of one rho are the same key.
  const creditsNotes = [
    { ownerPk: "9", rho: "31", valueAtomic: "0", credits: 5, commitment: "20" },
    { ownerPk: "0x9", rho: "0x1f", valueAtomic: "0", credits: 0, commitment: "19" },
  ];
  assert.deepEqual(kept(creditsNotes), ["20"]);
  assert.throws(() => selectSpendableNotesByRho([{ ownerPk: "9", rho: "5", commitment: "1" }]), /note value/);
});

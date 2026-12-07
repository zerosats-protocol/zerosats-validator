import test from "node:test";
import assert from "node:assert/strict";
import { buildPoseidon } from "circomlibjs";
import { decryptNote } from "../src/exp2/note-encryption.mjs";
import { createKnownNoteSpendProof } from "../src/transfer-proof.mjs";
import { deriveViewSecretFromSeed } from "../src/market-key-derivation-primitives-browser.mjs";

const poseidon = await buildPoseidon();
const P = (...values) => poseidon.F.toObject(poseidon(values.map(BigInt))).toString();

test("known-note transfer can send a zero-value voucher note and return private value and credit change", async () => {
  const spendSecret = "123456789";
  const recipientSpendSecret = "987654321";
  const seedHex = "11".repeat(32);
  const changeViewSecretHex = deriveViewSecretFromSeed({ seedHex, keyIndex: 1 });
  const recipientViewSecretHex = "22".repeat(32);
  const note = {
    assetId: 0,
    valueAtomic: "200000000000",
    credits: "5",
    ownerPk: P(spendSecret),
    rho: "456789",
    s: "0",
  };
  note.commitment = P(note.assetId, note.valueAtomic, note.credits, note.ownerPk, note.rho);

  const result = await createKnownNoteSpendProof({
    note,
    spendSecret,
    leafCommitments: [note.commitment],
    recipient: { spendSecret: recipientSpendSecret, viewSecretHex: recipientViewSecretHex },
    transferValueAtomic: "0",
    recipientCredits: 2,
    seedHex,
    changeViewKeyIndex: 1,
    configPath: new URL("../config.json", import.meta.url).pathname,
    wasmPath: new URL(
      "../build/transfer2x2-referral/transfer2x2-referral_js/transfer2x2-referral.wasm",
      import.meta.url,
    ).pathname,
    zkeyPath: new URL("../build/transfer2x2-referral/transfer2x2-referral-local-test.zkey", import.meta.url).pathname,
  });

  assert.equal(result.proofVerified, true);
  assert.equal(result.valueOut[0], "0");
  assert.equal(result.valueOut[1], "200000000000");
  assert.equal(result.creditsOut[0], "2");
  assert.equal(result.creditsOut[1], "3");
  const recipientNote = decryptNote(
    Buffer.from(recipientViewSecretHex, "hex"),
    Buffer.from(result.ciphertextsHex[0], "hex"),
  );
  const changeNote = decryptNote(Buffer.from(changeViewSecretHex, "hex"), Buffer.from(result.ciphertextsHex[1], "hex"));
  assert.equal(recipientNote.value, "0");
  assert.equal(recipientNote.credits, "2");
  assert.equal(
    result.outputCommitments[0],
    P(0, recipientNote.value, recipientNote.credits, P(recipientSpendSecret), recipientNote.rho, recipientNote.s),
  );
  assert.equal(changeNote.value, "200000000000");
  assert.equal(changeNote.credits, "3");
  assert.equal(
    result.outputCommitments[1],
    P(0, changeNote.value, changeNote.credits, P(spendSecret), changeNote.rho, changeNote.s),
  );
  // 08b2: the same transfer with 1 atomic of ZSAT added to the recipient note is refused before proving.
  await assert.rejects(
    createKnownNoteSpendProof({
      note,
      spendSecret,
      leafCommitments: [note.commitment],
      recipient: { spendSecret: recipientSpendSecret, viewSecretHex: recipientViewSecretHex },
      transferValueAtomic: "1",
      recipientCredits: 2,
      seedHex,
      changeViewKeyIndex: 1,
      configPath: new URL("../config.json", import.meta.url).pathname,
      wasmPath: "unused",
      zkeyPath: "unused",
    }),
    /either ZSAT or privacy credits, not both/,
  );
});

import test from "node:test";
import assert from "node:assert/strict";
import { buildPoseidon } from "circomlibjs";
import { computeNoteCommitment, decryptNote, deriveViewPublicKey } from "../src/exp2/note-encryption.mjs";
import { createListingSpendProof } from "../src/listing-proof.mjs";
import { scanEncryptedNoteFromSeed } from "../src/seed-note-scanning.mjs";
import { deriveOperationalViewSecretFromSeed } from "../src/market-key-derivation-primitives-browser.mjs";
import { nextViewKeyIndex } from "../wallet-api/index.mjs";

test("fixed-seed LIST change note and refund recognition are recovered by index scan", async () => {
  const poseidon = await buildPoseidon();
  const spendSecret = "12345";
  const ownerPk = poseidon.F.toObject(poseidon([BigInt(spendSecret)])).toString();
  const inputNote = {
    assetId: "0",
    value: "200000000000",
    credits: "2",
    rho: "777",
    s: "888",
  };
  const inputCommitment = await computeNoteCommitment(poseidon, inputNote, ownerPk);
  const seedHex = "51".repeat(32);
  const request = {
    spendNoteOverride: { ...inputNote, commitment: inputCommitment },
    spendOwnerPkOverride: ownerPk,
    spendSecretOverride: spendSecret,
    spendAdditionalIndex: 0,
    seedHex,
    changeViewKeyIndex: 1,
    refundViewKeyIndex: 2,
    shareTableAtomic: ["100000000000"],
    sharePricesSats: [120],
    currentPrice: 120,
    refHeight: 1,
    nodePayoutScriptHex: `5120${"a1".repeat(32)}`,
    outputs: [{ sats: 240, scriptHex: "51024e73" }],
  };
  const fixtureRoot = new URL("./fixtures/wallet-view-scan/", import.meta.url);
  const proof = await createListingSpendProof({
    request,
    configPath: new URL("../config.json", import.meta.url).pathname,
    chainReportPath: new URL("listing-chain-report.json", fixtureRoot).pathname,
    fixtureDir: new URL("../fixtures/", import.meta.url).pathname,
    sourceMintKeysPath: new URL("listing-source-keys.json", fixtureRoot).pathname,
    priorTransferPaths: [],
    spendTransferPath: null,
    additionalPriorCommitments: [inputCommitment],
    wasmPath: new URL(
      "../build/transfer2x2-referral/transfer2x2-referral_js/transfer2x2-referral.wasm",
      import.meta.url,
    ).pathname,
    zkeyPath: new URL("../build/transfer2x2-referral/transfer2x2-referral-local-test.zkey", import.meta.url).pathname,
    verificationKeyPath: new URL("../build/transfer2x2-referral/verification_key.json", import.meta.url).pathname,
  });
  const scannedChange = await scanEncryptedNoteFromSeed({
    seedHex,
    firstViewKeyIndex: 1,
    lastViewKeyIndex: 2,
    ciphertextHex: proof.payload.changeCiphertextHex,
    ownerPk,
    commitment: proof.outputCommitments[0],
  });
  assert.equal(scannedChange.ok, true, scannedChange.reason);
  assert.equal(scannedChange.viewKeyIndex, 1);
  assert.equal(scannedChange.note.ownerPk, ownerPk);
  assert.equal(scannedChange.note.commitment, proof.outputCommitments[0]);

  const refundViewSecret = Buffer.from(
    deriveOperationalViewSecretFromSeed({ seedHex, keyIndex: 2, purpose: "LIST refund scan" }),
    "hex",
  );
  const refundRecognition = decryptNote(
    refundViewSecret,
    Buffer.from(proof.payload.sellerRecognitionCiphertextHex, "hex"),
  );
  assert.equal(refundRecognition.value, "0");
  assert.equal(refundRecognition.credits, "0");
  assert.equal(Buffer.from(deriveViewPublicKey(refundViewSecret)).toString("hex"), proof.payload.sellerRefundViewPkHex);
});

test("view-key allocator assigns distinct ascending operational indexes", () => {
  assert.equal(nextViewKeyIndex(), 1);
  assert.equal(nextViewKeyIndex([1]), 2);
  assert.equal(nextViewKeyIndex([3, 1]), 2);
  assert.equal(nextViewKeyIndex([1, 2, 3]), 4);
  assert.throws(() => nextViewKeyIndex([0]), { name: "RangeError" });
});

test("seed note scanner validates owner and commitment before trying candidate keys", async () => {
  const { scanEncryptedNoteFromSeed } = await import("../src/seed-note-scanning.mjs");
  await assert.rejects(
    scanEncryptedNoteFromSeed({
      seedHex: "71".repeat(32),
      firstViewKeyIndex: 1,
      lastViewKeyIndex: 1,
      ciphertextHex: "00".repeat(176),
      ownerPk: "0",
      commitment: "1",
    }),
    { name: "RangeError", message: /ownerPk/ },
  );
  await assert.rejects(
    scanEncryptedNoteFromSeed({
      seedHex: "71".repeat(32),
      firstViewKeyIndex: 1,
      lastViewKeyIndex: 1,
      ciphertextHex: "00".repeat(176),
      ownerPk: "1",
      commitment: "01",
    }),
    { name: "RangeError", message: /commitment/ },
  );
  // A chain ciphertext with an all-zero ephemeral key is not decryptable by any key: the scan reports it as not
  // found instead of failing, so anyone posting such bytes cannot stop a wallet from scanning its own notes.
  assert.deepEqual(
    await scanEncryptedNoteFromSeed({
      seedHex: "71".repeat(32),
      firstViewKeyIndex: 1,
      lastViewKeyIndex: 3,
      ciphertextHex: "00".repeat(176),
      ownerPk: "1",
      commitment: "1",
    }),
    { ok: false, reason: "note was not found in the requested seed-derived index range" },
  );
});

test("view key allocation reserves explicit indexes first and refuses to guess without the used list", async () => {
  const { allocateViewKeyIndexes } = await import("../wallet-api/view-key-index.mjs");
  assert.deepEqual(allocateViewKeyIndexes(["change", "refund"], { requested: { refund: 1 }, usedViewKeyIndexes: [] }), {
    refund: 1,
    change: 2,
  });
  assert.deepEqual(allocateViewKeyIndexes(["change", "refund"], { usedViewKeyIndexes: [1, 2, 4] }), {
    change: 3,
    refund: 5,
  });
  assert.deepEqual(allocateViewKeyIndexes(["change", "refund"], { requested: { change: 7, refund: 8 } }), {
    change: 7,
    refund: 8,
  });
  assert.throws(() => allocateViewKeyIndexes(["change", "refund"], {}), /pass usedViewKeyIndexes/);
  assert.throws(
    () => allocateViewKeyIndexes(["change", "refund"], { requested: { change: 3, refund: 3 } }),
    /refund view key index 3 is already used/,
  );
});

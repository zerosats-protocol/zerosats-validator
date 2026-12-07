import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Transaction } from "@scure/btc-signer";
import { pubSchnorr } from "@scure/btc-signer/utils.js";
import { buildPoseidon } from "circomlibjs";
import { computeNoteCommitment } from "../src/exp2/note-encryption.mjs";
import { createListingSpendProof } from "../src/listing-proof.mjs";
import { buildList, prepareList, setWalletNetwork } from "../wallet-api/index.mjs";
// Rule state a node reports for the next block (statusView.ruleVersion / upgrade), required by every wallet builder.
const RULE_STATE = { ruleVersion: 1, upgrade: { status: "CURRENT", quietPeriod: false } };

setWalletNetwork("regtest");

test("LIST commit, reveal and anchor presign inputs never signal RBF", async () => {
  const config = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));
  const verificationKey = JSON.parse(
    await readFile(new URL("../build/transfer2x2-referral/verification_key.json", import.meta.url), "utf8"),
  );
  const poseidon = await buildPoseidon();
  const spendSecret = "12345";
  const ownerPk = poseidon.F.toObject(poseidon([BigInt(spendSecret)])).toString();
  const inputNote = { assetId: "0", value: "200000000000000000", credits: "2", rho: "777", s: "888" };
  const inputCommitment = await computeNoteCommitment(poseidon, inputNote, ownerPk);
  const lots = [{ valueAtomic: "100000000000000000", unitPriceSats: 120 }];
  const sourceScriptHex = `0014${"44".repeat(20)}`;
  const carrierSecret = new Uint8Array(32);
  carrierSecret[31] = 32;
  const anchorSecret = new Uint8Array(32);
  anchorSecret[31] = 31;
  const args = {
    lots,
    noteRoot: "1",
    changeCiphertextHex: "01".repeat(176),
    sellerRefundPk: "123",
    sellerRefundViewPkHex: "02".repeat(32),
    sellerRecognitionCiphertextHex: "03".repeat(176),
    fundingUtxos: [{ txid: "51".repeat(32), index: 0, scriptHex: sourceScriptHex, amountSats: "1000000" }],
    carrierFundingUtxo: { txid: "52".repeat(32), index: 0, scriptHex: sourceScriptHex, amountSats: "100000" },
    carrierSigningPubKeyHex: Buffer.from(pubSchnorr(carrierSecret)).toString("hex"),
    anchorSigningPubKeyHex: Buffer.from(pubSchnorr(anchorSecret)).toString("hex"),
    feeRateSatVb: 1,
    feeMode: "self",
    refHeight: 96,
    statusView: {
      ...RULE_STATE,
      height: 100,
      config,
      proofKeys: { listing: verificationKey },
      market: {
        open: true,
        currentPrice: 120,
        priceHistory: [{ height: 96, price: 120 }],
        allowedRefHeights: [96],
      },
    },
  };
  const prepared = await prepareList(args);
  const fixtureRoot = new URL("./fixtures/wallet-view-scan/", import.meta.url);
  const proof = await createListingSpendProof({
    request: {
      spendNoteOverride: { ...inputNote, commitment: inputCommitment },
      spendOwnerPkOverride: ownerPk,
      spendSecretOverride: spendSecret,
      spendAdditionalIndex: 0,
      seedHex: "51".repeat(32),
      changeViewKeyIndex: 1,
      refundViewKeyIndex: 2,
      usedViewKeyIndexes: [],
      shareTableAtomic: lots.map((lot) => lot.valueAtomic),
      sharePricesSats: lots.map((lot) => lot.unitPriceSats),
      currentPrice: 120,
      refHeight: 96,
      outputs: prepared.outputs.map((row) => ({ sats: row.amountSats, scriptHex: row.scriptHex })),
    },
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
  const draft = await buildList({
    ...args,
    noteRoot: proof.payload.noteRoot,
    changeCiphertextHex: proof.payload.changeCiphertextHex,
    sellerRefundPk: proof.payload.sellerRefundPk,
    sellerRefundViewPkHex: proof.payload.sellerRefundViewPkHex,
    sellerRecognitionCiphertextHex: proof.payload.sellerRecognitionCiphertextHex,
    listingProof: proof.payload.listingProof,
  });
  const inputSequences = (psbt) => Transaction.fromPSBT(Buffer.from(psbt, "base64")).inputs.map((row) => row.sequence);
  // Fable R1: a LIST commit does not signal RBF; replacing it would change the reveal txid the presignatures bind.
  assert.deepEqual(inputSequences(draft.commitPsbt), [0xffffffff]);
  // The carrier alone covers this LIST reveal (listing.mjs), so its only input is the carrier, which keeps 0xffffffff.
  assert.deepEqual(inputSequences(draft.revealPsbt), [0xffffffff]);
  assert.deepEqual(inputSequences(draft.anchorPresignPsbts[0]), [0xffffffff]);
  assert.equal(draft.commitFeeSats, "153");
  assert.equal(draft.estimatedVsize, prepared.estimatedVsize);
  assert.equal(Buffer.from(draft.payloadHex, "hex").readUInt16LE(5), 1);
  // After H the real LIST builder writes rule version 2 into the header (Fable review round 2, N1).
  const v2Draft = await buildList({
    ...args,
    statusView: { ...args.statusView, ruleVersion: 2 },
    noteRoot: proof.payload.noteRoot,
    changeCiphertextHex: proof.payload.changeCiphertextHex,
    sellerRefundPk: proof.payload.sellerRefundPk,
    sellerRefundViewPkHex: proof.payload.sellerRefundViewPkHex,
    sellerRecognitionCiphertextHex: proof.payload.sellerRecognitionCiphertextHex,
    listingProof: proof.payload.listingProof,
  });
  assert.equal(Buffer.from(v2Draft.payloadHex, "hex").readUInt16LE(5), 2);
  assert.equal(v2Draft.payloadHex.slice(14), draft.payloadHex.slice(14));
});

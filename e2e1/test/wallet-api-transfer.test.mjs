import test from "node:test";
import { assertSigningPlanMatchesPsbts } from "./helpers/signing-plan-check.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { buildPoseidon } from "circomlibjs";
import { Transaction } from "@scure/btc-signer";
import { createKnownNoteSpendProof } from "../src/transfer-proof.mjs";
import { buildTransfer, planProofCarrierCommit, estimateProofCarrierRevealFee } from "../wallet-api/index.mjs";
import { setWalletNetwork } from "../wallet-api/wallet-network.mjs";
// Rule state a node reports for the next block (statusView.ruleVersion / upgrade), required by every wallet builder.
const RULE_STATE = { ruleVersion: 1, upgrade: { status: "CURRENT", quietPeriod: false } };

// Builders take destinations from the wallet's own network (W4); these tests run on regtest.
setWalletNetwork("regtest");

const configPath = new URL("../config.json", import.meta.url).pathname;
const wasmPath = new URL(
  "../build/transfer2x2-referral/transfer2x2-referral_js/transfer2x2-referral.wasm",
  import.meta.url,
).pathname;
const zkeyPath = new URL("../build/transfer2x2-referral/transfer2x2-referral-local-test.zkey", import.meta.url)
  .pathname;

test("buildTransfer verifies a real local proof, payload hbody and exact proof-bound outputs", async () => {
  const poseidon = await buildPoseidon();
  const P = (...values) => poseidon.F.toObject(poseidon(values.map(BigInt))).toString();
  const spendSecret = "12345",
    ownerPk = P(spendSecret),
    rho = "777",
    salt = "888",
    valueAtomic = "500000000000";
  const commitment = P("0", valueAtomic, "2", ownerPk, rho, salt);
  const outputScriptHex = "0014" + "ab".repeat(20);
  const carrierFundingUtxo = {
    txid: "92".repeat(32),
    index: 0,
    scriptHex: outputScriptHex,
    amountSats: "100000",
  };
  const commitPlan = planProofCarrierCommit({ carrierFundingUtxo, feeRateSatVb: 1, network: "regtest" });
  const changeSats = BigInt(commitPlan.commitChangeSats) + BigInt(commitPlan.carrierSats) - 240n - 448n;
  const extraOutputs = [{ sats: changeSats.toString(), scriptHex: outputScriptHex }];
  const proofResult = await createKnownNoteSpendProof({
    note: { ownerPk, rho, s: salt, valueAtomic, credits: 2, commitment },
    spendSecret,
    seedHex: "42".repeat(32),
    changeViewKeyIndex: 1,
    leafCommitments: [commitment],
    configPath,
    wasmPath,
    zkeyPath,
    extraOutputs,
  });
  assert.equal(proofResult.outputNotes.length, 2);
  assert.equal(proofResult.outputNotes[0].commitment, proofResult.outputCommitments[0]);
  assert.equal(proofResult.outputNotes[0].valueAtomic, proofResult.valueOut[0]);
  const config = JSON.parse(await readFile(configPath, "utf8"));
  const statusView = {
    ...RULE_STATE,
    config: { ...config, market: config.market },
    proofKeys: {
      transfer: JSON.parse(
        await readFile(new URL("../build/transfer2x2-referral/verification_key.json", import.meta.url), "utf8"),
      ),
    },
  };
  const fundingUtxo = {
    txid: "91".repeat(32),
    index: 0,
    scriptHex: outputScriptHex,
    amountSats: commitPlan.commitChangeSats,
  };
  const carrierSigningPubKeyHex = "93".repeat(32);
  await assert.rejects(
    buildTransfer({
      proofResult,
      outputs: proofResult.outputs,
      fundingUtxos: [fundingUtxo],
      carrierFundingUtxo,
      carrierSigningPubKeyHex,
      feeRateSatVb: 1,
      statusView,
    }),
    { code: "SELF_FEE_MODE_REQUIRED" },
  );
  const draft = await buildTransfer({
    proofResult,
    outputs: proofResult.outputs,
    fundingUtxos: [fundingUtxo],
    carrierFundingUtxo,
    carrierSigningPubKeyHex,
    feeRateSatVb: 1,
    statusView,
    feeMode: "self",
  });
  assertSigningPlanMatchesPsbts(draft);
  assert.equal(draft.operation, "TRANSFER");
  assert.equal(draft.psbts.length, 2);
  assert.deepEqual(
    Transaction.fromPSBT(Buffer.from(draft.commitPsbt, "base64")).inputs.map((input) => input.sequence),
    [0xfffffffd],
  );
  assert.deepEqual(
    Transaction.fromPSBT(Buffer.from(draft.revealPsbt, "base64")).inputs.map((input) => input.sequence),
    [0xfffffffd, 0xffffffff],
  );
  assert.ok(BigInt(draft.feeSats) > 0n);
  // The header carries statusView.ruleVersion (bytes 5-6); the rest is the proof result's payload.
  const headerVersion = (payloadHex) => Buffer.from(payloadHex, "hex").readUInt16LE(5);
  const withoutVersion = (payloadHex) => payloadHex.slice(0, 10) + payloadHex.slice(14);
  assert.equal(headerVersion(draft.payloadHex), statusView.ruleVersion);
  assert.equal(withoutVersion(draft.payloadHex), withoutVersion(proofResult.payloadHex));
  // After H the same proof result is built with rule version 2 (Fable review round 2, N1).
  const v2Draft = await buildTransfer({
    proofResult,
    outputs: proofResult.outputs,
    fundingUtxos: [fundingUtxo],
    carrierFundingUtxo,
    carrierSigningPubKeyHex,
    feeRateSatVb: 1,
    statusView: { ...statusView, ruleVersion: 2 },
    feeMode: "self",
  });
  assert.equal(headerVersion(proofResult.payloadHex), 1);
  assert.equal(headerVersion(v2Draft.payloadHex), 2);
  assert.equal(withoutVersion(v2Draft.payloadHex), withoutVersion(proofResult.payloadHex));
  const singleUtxoDraft = await buildTransfer({
    proofResult,
    outputs: proofResult.outputs,
    fundingUtxos: [],
    revealFromCommitChange: true,
    carrierFundingUtxo,
    carrierSigningPubKeyHex,
    feeRateSatVb: 1,
    statusView,
    feeMode: "self",
  });
  assertSigningPlanMatchesPsbts(singleUtxoDraft);
  const revealEstimate = estimateProofCarrierRevealFee({
    operation: "TRANSFER",
    outputs: singleUtxoDraft.outputs,
    feeRateSatVb: 1,
    fundingScriptHex: commitPlan.commitChangeScriptHex,
    network: "regtest",
  });
  assert.equal(revealEstimate.estimatedVsize, singleUtxoDraft.estimatedVsize);
  assert.equal(revealEstimate.feeSats, String(revealEstimate.estimatedVsize));
  await assert.rejects(
    buildTransfer({
      proofResult,
      outputs: proofResult.outputs,
      revealFromCommitChange: true,
      relayQuote: { quoteId: "quote-id" },
      statusView,
    }),
    { name: "TypeError", message: "node-funded TRANSFER drafts must not include wallet BTC inputs" },
  );
  const commitTx = Transaction.fromPSBT(Buffer.from(singleUtxoDraft.commitPsbt, "base64"));
  const revealTx = Transaction.fromPSBT(Buffer.from(singleUtxoDraft.revealPsbt, "base64"));
  assert.equal(revealTx.inputsLength, 2);
  assert.equal(Buffer.from(revealTx.getInput(0).txid).toString("hex"), commitTx.id);
  assert.equal(revealTx.getInput(0).index, 1);
  assert.deepEqual(
    commitTx.inputs.map((input) => input.sequence),
    [0xfffffffd],
  );
  assert.deepEqual(
    revealTx.inputs.map((input) => input.sequence),
    [0xfffffffd, 0xffffffff],
  );
  assert.equal(revealTx.getInput(0).witnessUtxo.amount.toString(), commitPlan.commitChangeSats);
  assert.equal(singleUtxoDraft.outputs[1].amountSats, changeSats.toString());
  assert.equal(singleUtxoDraft.commitFeeSats, commitPlan.commitFeeSats);
  assert.equal(singleUtxoDraft.feeSats, "448");
  assert.equal(singleUtxoDraft.estimatedVsize, 439);
  // 08b2: the first output here carries 500000000000 atomic and 2 credits, so it cannot be a recipient note.
  await assert.rejects(
    buildTransfer({
      proofResult,
      outputs: proofResult.outputs,
      fundingUtxos: [fundingUtxo],
      carrierFundingUtxo,
      carrierSigningPubKeyHex,
      feeRateSatVb: 1,
      statusView,
      feeMode: "self",
      recipientCredits: 2,
    }),
    /either ZSAT or privacy credits, not both/,
  );
  const creditOnlyProof = await createKnownNoteSpendProof({
    note: { ownerPk, rho, s: salt, valueAtomic, credits: 2, commitment },
    spendSecret,
    seedHex: "42".repeat(32),
    changeViewKeyIndex: 1,
    leafCommitments: [commitment],
    configPath,
    wasmPath,
    zkeyPath,
    extraOutputs,
    recipient: { spendSecret: "54321", viewSecretHex: "11".repeat(32) },
    transferValueAtomic: "0",
    recipientCredits: 2,
  });
  assert.deepEqual(creditOnlyProof.valueOut, ["0", valueAtomic]);
  assert.deepEqual(creditOnlyProof.creditsOut, ["2", "0"]);
  const relayVoucherProof = await createKnownNoteSpendProof({
    note: { ownerPk, rho, s: salt, valueAtomic, credits: 2, commitment },
    spendSecret,
    seedHex: "42".repeat(32),
    changeViewKeyIndex: 1,
    leafCommitments: [commitment],
    configPath,
    wasmPath,
    zkeyPath,
    extraOutputs: [{ sats: 1000, scriptHex: "51024e73" }],
    relayNodePayoutScriptHex: `5120${"71".repeat(32)}`,
    creditsSpent: 1,
  });
  assert.equal(relayVoucherProof.creditsSpent, 1);
  assert.deepEqual(relayVoucherProof.creditsOut, ["1", "0"]);
  assert.deepEqual(relayVoucherProof.nullifiers, proofResult.nullifiers);
  const creditDraft = await buildTransfer({
    proofResult: creditOnlyProof,
    outputs: creditOnlyProof.outputs,
    fundingUtxos: [fundingUtxo],
    carrierFundingUtxo,
    carrierSigningPubKeyHex,
    feeRateSatVb: 1,
    statusView,
    feeMode: "self",
    recipientCredits: 2,
  });
  assert.equal(creditDraft.operation, "TRANSFER");
  assert.equal(creditDraft.payloadHex, creditOnlyProof.payloadHex);
  assert.equal(creditOnlyProof.recipientOutputIndex, 0);
  assert.equal(proofResult.recipientOutputIndex, null);
  const transferArgs = {
    fundingUtxos: [fundingUtxo],
    carrierFundingUtxo,
    carrierSigningPubKeyHex,
    feeRateSatVb: 1,
    statusView,
    feeMode: "self",
  };
  // The prover's recipient mark enforces the rule without the optional recipientCredits argument.
  await assert.rejects(
    buildTransfer({
      ...transferArgs,
      proofResult: { ...proofResult, recipientOutputIndex: 0 },
      outputs: proofResult.outputs,
    }),
    /either ZSAT or privacy credits, not both/,
  );
  // An edited recipient note no longer matches the proof's first output commitment.
  const editedNotes = [{ ...creditOnlyProof.outputNotes[0], credits: "1" }, creditOnlyProof.outputNotes[1]];
  await assert.rejects(
    buildTransfer({
      ...transferArgs,
      proofResult: { ...creditOnlyProof, outputNotes: editedNotes },
      outputs: creditOnlyProof.outputs,
    }),
    /does not match the proof's first output commitment/,
  );
  await assert.rejects(
    buildTransfer({
      proofResult,
      outputs: [{ ...proofResult.outputs[0], sats: 241 }, proofResult.outputs[1]],
      fundingUtxos: [fundingUtxo],
      carrierFundingUtxo,
      carrierSigningPubKeyHex,
      feeRateSatVb: 1,
      statusView,
      feeMode: "self",
    }),
    /outputs differ|hbody/,
  );
});

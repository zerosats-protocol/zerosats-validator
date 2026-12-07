import test from "node:test";
import { assertSigningPlanMatchesPsbts } from "./helpers/signing-plan-check.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { buildPoseidon } from "circomlibjs";
import { Transaction } from "@scure/btc-signer";
import { createKnownNoteStakeProof } from "../src/stake-proof.mjs";
import { createKnownNoteStakeProofForTesting } from "../src/testing/stake-proof.mjs";
import { isOwnStake } from "../src/market-settlement-browser.mjs";
import { buildStake, planProofCarrierCommit, estimateProofCarrierRevealFee } from "../wallet-api/index.mjs";
import { setWalletNetwork } from "../wallet-api/wallet-network.mjs";
import { decryptNote, deriveViewPublicKey } from "../src/exp2/note-encryption.mjs";
import {
  deriveOperationalViewSecretFromSeed,
  deriveRefundSpendSecretFromSeed,
} from "../src/market-key-derivation-primitives-browser.mjs";
import { scanEncryptedNoteFromSeed } from "../src/seed-note-scanning.mjs";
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
const verificationKeyPath = new URL("../build/transfer2x2-referral/verification_key.json", import.meta.url).pathname;

test("buildStake verifies a real local proof and assembles its exact payload carrier", async () => {
  const config = JSON.parse(await readFile(configPath, "utf8")),
    poseidon = await buildPoseidon();
  const P = (...values) => poseidon.F.toObject(poseidon(values.map(BigInt))).toString();
  const spendSecret = "23456",
    ownerPk = P(spendSecret),
    rho = "888";
  const stakeAtomic = BigInt(config.nodes.stake_atomic_zsat),
    valueAtomic = (stakeAtomic * 2n).toString();
  const commitment = P("0", valueAtomic, "2", ownerPk, rho);
  const scriptHex = "0014" + "ab".repeat(20);
  const carrierFundingUtxo = { txid: "95".repeat(32), index: 0, scriptHex, amountSats: "100000" };
  const carrierSigningPubKeyHex = "c3".repeat(32);
  const commitPlan = planProofCarrierCommit({ carrierFundingUtxo, feeRateSatVb: 1, network: "regtest" });
  const changeSats = BigInt(commitPlan.commitChangeSats) + BigInt(commitPlan.carrierSats) - 240n - 896n;
  const outputs = [
    { sats: 240, scriptHex: config.mint.p2a_marker_script },
    { sats: changeSats.toString(), scriptHex },
  ];
  const proof = await createKnownNoteStakeProofForTesting({
    note: { assetId: "0", value: valueAtomic, valueAtomic, credits: "2", ownerPk, rho, s: "0", commitment },
    spendSecret,
    leafCommitments: [commitment],
    request: {
      seedHex: "42".repeat(32),
      changeViewKeyIndex: 1,
      refundViewKeyIndex: 2,
      stakeAtomic: stakeAtomic.toString(),
      nodePayoutScriptHex: `5120${"a1".repeat(32)}`,
      nodeSignPk: "b2".repeat(32),
      unstakeRefundPk: ownerPk,
      outputs,
    },
    configPath,
    wasmPath,
    zkeyPath,
    verificationKeyPath,
  });
  // Without an explicit refund key the STAKE refund identity is the seed's refund key at its index, so the STAKE is
  // not linked to the input note's owner.
  const defaultRefund = await createKnownNoteStakeProof({
    note: { assetId: "0", value: valueAtomic, valueAtomic, credits: "2", ownerPk, rho, s: "0", commitment },
    spendSecret,
    leafCommitments: [commitment],
    request: {
      seedHex: "42".repeat(32),
      usedViewKeyIndexes: [1, 2],
      stakeAtomic: stakeAtomic.toString(),
      nodePayoutScriptHex: `5120${"a1".repeat(32)}`,
      nodeSignPk: "b2".repeat(32),
      outputs,
    },
    configPath,
    wasmPath,
    zkeyPath,
    verificationKeyPath,
  });
  const { refundSpendSecret } = await deriveRefundSpendSecretFromSeed({ seedHex: "42".repeat(32), keyIndex: 4 });
  assert.equal(defaultRefund.changeViewKeyIndex, 3);
  assert.equal(defaultRefund.refundViewKeyIndex, 4);
  assert.equal(defaultRefund.unstakeRefundSpendSecret, refundSpendSecret);
  assert.equal(defaultRefund.stake.unstakeRefundPk, P(refundSpendSecret));
  assert.notEqual(defaultRefund.stake.unstakeRefundPk, ownerPk);
  assert.equal(await isOwnStake(defaultRefund.stake, { seedHex: "42".repeat(32) }), true);
  assert.equal(await isOwnStake(defaultRefund.stake, { seedHex: "43".repeat(32) }), false);
  const changeViewSecret = Buffer.from(
    deriveOperationalViewSecretFromSeed({ seedHex: "42".repeat(32), keyIndex: 1, purpose: "STAKE change note" }),
    "hex",
  );
  const scannedChange = decryptNote(changeViewSecret, Buffer.from(proof.stake.changeCiphertextHex, "hex"));
  assert.equal(scannedChange.value, proof.changeNote.value);
  assert.equal(scannedChange.credits, proof.changeNote.credits);
  assert.equal(
    P(0, scannedChange.value, scannedChange.credits, ownerPk, scannedChange.rho, scannedChange.s),
    proof.outputCommitments[0],
  );
  const seedScan = await scanEncryptedNoteFromSeed({
    seedHex: "42".repeat(32),
    firstViewKeyIndex: 1,
    lastViewKeyIndex: 2,
    ciphertextHex: proof.stake.changeCiphertextHex,
    ownerPk,
    commitment: proof.outputCommitments[0],
  });
  assert.equal(seedScan.ok, true, seedScan.reason);
  assert.equal(seedScan.viewKeyIndex, 1);
  assert.equal(seedScan.note.ownerPk, ownerPk);
  assert.equal(seedScan.note.commitment, proof.outputCommitments[0]);
  const refundViewSecret = Buffer.from(
    deriveOperationalViewSecretFromSeed({ seedHex: "42".repeat(32), keyIndex: 2, purpose: "STAKE refund recognition" }),
    "hex",
  );
  const scannedRefund = decryptNote(refundViewSecret, Buffer.from(proof.stake.unstakeRecognitionCiphertextHex, "hex"));
  assert.equal(scannedRefund.value, "0");
  assert.equal(scannedRefund.credits, "0");
  assert.equal(Buffer.from(deriveViewPublicKey(refundViewSecret)).toString("hex"), proof.stake.unstakeRefundViewPkHex);
  const statusView = {
    ...RULE_STATE,
    config,
    proofKeys: { stake: JSON.parse(await readFile(verificationKeyPath, "utf8")) },
  };
  const draft = await buildStake({
    ...proof,
    outputs,
    fundingUtxos: [{ txid: "94".repeat(32), index: 0, scriptHex, amountSats: commitPlan.commitChangeSats }],
    carrierFundingUtxo,
    carrierSigningPubKeyHex,
    feeRateSatVb: 1,
    statusView,
  });
  assert.equal(draft.operation, "STAKE");
  assertSigningPlanMatchesPsbts(draft);
  assert.equal(draft.psbts.length, 2);
  assert.equal(draft.payload.hbody, proof.stakeProof.publicSignals[11]);
  assert.equal(Object.hasOwn(draft, "witnessPayloads"), false);
  const singleUtxoDraft = await buildStake({
    ...proof,
    outputs,
    fundingUtxos: [],
    revealFromCommitChange: true,
    carrierFundingUtxo,
    carrierSigningPubKeyHex,
    feeRateSatVb: 1,
    statusView,
  });
  assertSigningPlanMatchesPsbts(singleUtxoDraft);
  const revealEstimate = estimateProofCarrierRevealFee({
    operation: "STAKE",
    outputs: singleUtxoDraft.outputs,
    feeRateSatVb: 1,
    fundingScriptHex: commitPlan.commitChangeScriptHex,
    network: "regtest",
  });
  // A 22-byte payout script is 12 bytes shorter than the bound, so the estimate is at most three vbytes high.
  assert.ok(revealEstimate.estimatedVsize >= singleUtxoDraft.estimatedVsize);
  assert.ok(revealEstimate.estimatedVsize <= singleUtxoDraft.estimatedVsize + 3);
  assert.equal(revealEstimate.feeSats, String(revealEstimate.estimatedVsize));
  const commitTx = Transaction.fromPSBT(Buffer.from(singleUtxoDraft.commitPsbt, "base64"));
  const revealTx = Transaction.fromPSBT(Buffer.from(singleUtxoDraft.revealPsbt, "base64"));
  assert.equal(revealTx.inputsLength, 2);
  assert.deepEqual(
    commitTx.inputs.map((input) => input.sequence),
    [0xfffffffd],
  );
  assert.deepEqual(
    revealTx.inputs.map((input) => input.sequence),
    [0xfffffffd, 0xffffffff],
  );
  assert.equal(Buffer.from(revealTx.getInput(0).txid).toString("hex"), commitTx.id);
  assert.equal(revealTx.getInput(0).index, 1);
  assert.equal(revealTx.getInput(0).witnessUtxo.amount.toString(), commitPlan.commitChangeSats);
  assert.equal(singleUtxoDraft.outputs[1].amountSats, changeSats.toString());
  assert.equal(singleUtxoDraft.commitFeeSats, commitPlan.commitFeeSats);
  assert.equal(singleUtxoDraft.feeSats, "896");
  assert.equal(singleUtxoDraft.estimatedVsize, 459);

  // A node may not take a payout script a referrer already receives on; the wallet refuses before building.
  const referrerView = {
    ...statusView,
    referrers: new Map([["777", { eligible: true, payoutScriptHex: `5120${"a1".repeat(32)}` }]]),
  };
  await assert.rejects(
    buildStake({
      ...proof,
      outputs,
      fundingUtxos: [{ txid: "94".repeat(32), index: 0, scriptHex, amountSats: commitPlan.commitChangeSats }],
      carrierFundingUtxo,
      carrierSigningPubKeyHex,
      feeRateSatVb: 1,
      statusView: referrerView,
    }),
    { code: "STAKE_PAYOUT_IS_REFERRER_SCRIPT" },
  );
});

test("formal STAKE proof rejects a caller-selected unstake refund public key", async () => {
  await assert.rejects(
    createKnownNoteStakeProof({
      request: { unstakeRefundPk: "123" },
      configPath,
    }),
    { code: "STAKE_REFUND_KEY_NOT_ALLOWED" },
  );
});

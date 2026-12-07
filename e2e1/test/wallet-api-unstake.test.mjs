import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Transaction } from "@scure/btc-signer";
import {
  buildUnstake,
  planFunding,
  planProofCarrierCommit,
  estimateProofCarrierRevealFee,
} from "../wallet-api/index.mjs";
import { MARKET_DUST_THRESHOLD_SATS } from "../../packages/zsat-core/src/params/consensus.mjs";
import { setWalletNetwork } from "../wallet-api/wallet-network.mjs";
import { assertSigningPlanMatchesPsbts } from "./helpers/signing-plan-check.mjs";
// Rule state a node reports for the next block (statusView.ruleVersion / upgrade), required by every wallet builder.
const RULE_STATE = { ruleVersion: 1, upgrade: { status: "CURRENT", quietPeriod: false } };

// Builders take destinations from the wallet's own network (W4); these tests run on regtest.
setWalletNetwork("regtest");

test("buildUnstake returns a draft with the exact decoded request payload", async () => {
  const config = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));
  const stakeTxid = "11".repeat(32);
  const sig = [
    "b3d29aeaa2ddfb0cfa0a7724a5daacda5d4589aa61b9c9d5b947a3e860666d33",
    "3ad5bafe860074f31875bf55209c08b13d4c6749ea3dc22cf5253a3b56afd762",
  ].join("");
  const fundingScript = `0014${"33".repeat(20)}`;
  const fundingUtxo = {
    txid: "44".repeat(32),
    index: 0,
    witnessUtxo: { scriptHex: fundingScript, amountSats: "100000" },
  };
  const planned = planFunding({
    network: "regtest",
    fundingUtxos: [fundingUtxo],
    requiredInputs: [
      {
        txid: "66".repeat(32),
        index: 0,
        witnessUtxo: { scriptHex: fundingScript, amountSats: "50000" },
        estimatedWitnessBytes: 500,
      },
    ],
    outputs: [{ amountSats: "60000", scriptHex: fundingScript }],
    changeScriptHex: fundingScript,
    feeRateSatVb: 1,
  });
  const outputs = planned.outputs.map((row) => ({ sats: Number(row.amountSats), scriptHex: row.scriptHex }));
  const carrierFundingUtxo = {
    txid: "55".repeat(32),
    index: 0,
    scriptHex: fundingScript,
    amountSats: "100000",
  };

  const draft = buildUnstake({
    stakeTxid,
    sig,
    outputs,
    fundingUtxos: [fundingUtxo],
    carrierFundingUtxo,
    carrierSigningPubKeyHex: "66".repeat(32),
    feeRateSatVb: 1,
    statusView: {
      ...RULE_STATE,
      config,
      nodes: {
        stakes: [{ stakeTxid, nodeSignPk: "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798" }],
      },
    },
  });

  assert.equal(draft.operation, "UNSTAKE");
  assert.deepEqual(
    { type: draft.payload.type, stakeTxid: draft.payload.stakeTxid, hbody: draft.payload.hbody },
    {
      type: "UNSTAKE",
      stakeTxid,
      hbody: "8036249730132468691860285348636593941132964740837976397277952358835066117546",
    },
  );
  assert.ok(BigInt(draft.feeSats) < 100_000n);
  assert.equal(draft.outputs.length, outputs.length);
  assert.equal(draft.feeSats, "307");
  assert.deepEqual(
    draft.outputs.map((output) => output.amountSats),
    ["60000", "89693"],
  );

  const statusView = {
    ...RULE_STATE,
    config,
    nodes: {
      stakes: [{ stakeTxid, nodeSignPk: "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798" }],
    },
  };
  const commitPlan = planProofCarrierCommit({ carrierFundingUtxo, feeRateSatVb: 1, network: "regtest" });
  const changeSats = BigInt(commitPlan.commitChangeSats) + BigInt(commitPlan.carrierSats) - 700n;
  const singleUtxoArgs = {
    stakeTxid,
    sig,
    outputs: [{ sats: changeSats.toString(), scriptHex: fundingScript }],
    fundingUtxos: [],
    revealFromCommitChange: true,
    carrierFundingUtxo,
    carrierSigningPubKeyHex: "66".repeat(32),
    feeRateSatVb: 1,
    statusView,
  };
  // A wallet-funded reveal keeps its previous behavior: the overpayment cap applies only to commit-change mode.
  const walletFundedOverpay = buildUnstake({
    ...singleUtxoArgs,
    fundingUtxos: [fundingUtxo],
    revealFromCommitChange: false,
    outputs: [{ sats: "149000", scriptHex: fundingScript }],
  });
  assert.equal(walletFundedOverpay.feeSats, "1000");
  const carrierOnlyDraft = buildUnstake({
    ...singleUtxoArgs,
    revealFromCommitChange: undefined,
    outputs: [{ sats: "49600", scriptHex: fundingScript }],
  });
  const carrierOnlyReveal = Transaction.fromPSBT(Buffer.from(carrierOnlyDraft.revealPsbt, "base64"));
  assert.equal(carrierOnlyReveal.inputsLength, 1);
  assert.equal(carrierOnlyDraft.feeSats, "400");
  assert.throws(
    () =>
      buildUnstake({
        ...singleUtxoArgs,
        fundingUtxos: [fundingUtxo],
        outputs,
      }),
    { code: "COMMIT_CHANGE_WITH_FUNDING" },
  );
  const singleUtxoDraft = buildUnstake(singleUtxoArgs);
  assertSigningPlanMatchesPsbts(singleUtxoDraft);
  const revealEstimate = estimateProofCarrierRevealFee({
    operation: "UNSTAKE",
    outputs: singleUtxoDraft.outputs,
    feeRateSatVb: 1,
    fundingScriptHex: commitPlan.commitChangeScriptHex,
    network: "regtest",
  });
  assert.equal(revealEstimate.estimatedVsize, singleUtxoDraft.estimatedVsize);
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
  assert.equal(singleUtxoDraft.outputs[0].amountSats, changeSats.toString());
  assert.equal(singleUtxoDraft.commitFeeSats, commitPlan.commitFeeSats);
  assert.equal(singleUtxoDraft.feeSats, "700");
  assert.equal(singleUtxoDraft.estimatedVsize, 227);
  assert.deepEqual(commitPlan, {
    commitChangeSats: "49847",
    commitChangeScriptHex: fundingScript,
    commitFeeSats: "153",
    carrierSats: "50000",
  });
  assert.equal(commitTx.getOutput(1).amount.toString(), commitPlan.commitChangeSats);
  assert.equal(Buffer.from(commitTx.getOutput(1).script).toString("hex"), commitPlan.commitChangeScriptHex);
  const inputSats = BigInt(commitPlan.commitChangeSats) + BigInt(commitPlan.carrierSats);
  // At 1 sat/vB the estimate (227) is below the dust threshold, so the allowed excess is the dust threshold.
  const estimatedFeeSats = BigInt(singleUtxoDraft.estimatedVsize);
  const maximumFeeSats =
    estimatedFeeSats + (estimatedFeeSats > MARKET_DUST_THRESHOLD_SATS ? estimatedFeeSats : MARKET_DUST_THRESHOLD_SATS);
  assert.equal(maximumFeeSats, 773n);
  const maximumFeeOutputs = [{ sats: (inputSats - maximumFeeSats).toString(), scriptHex: fundingScript }];
  assert.equal(buildUnstake({ ...singleUtxoArgs, outputs: maximumFeeOutputs }).feeSats, maximumFeeSats.toString());
  const excessiveFeeOutputs = [{ sats: (inputSats - maximumFeeSats - 1n).toString(), scriptHex: fundingScript }];
  assert.throws(() => buildUnstake({ ...singleUtxoArgs, outputs: excessiveFeeOutputs }), {
    code: "REVEAL_FEE_EXCEEDS_ESTIMATE",
  });
  const dustCommitFunding = { ...carrierFundingUtxo, amountSats: "50698" };
  const dustCommitPlan = planProofCarrierCommit({
    carrierFundingUtxo: dustCommitFunding,
    feeRateSatVb: 1,
    network: "regtest",
  });
  assert.equal(dustCommitPlan.commitChangeSats, "0");
  const exactDustPlan = planProofCarrierCommit({
    carrierFundingUtxo: { ...carrierFundingUtxo, amountSats: "50699" },
    feeRateSatVb: 1,
    network: "regtest",
  });
  assert.equal(exactDustPlan.commitChangeSats, "546");
  assert.throws(() => buildUnstake({ ...singleUtxoArgs, carrierFundingUtxo: dustCommitFunding }), {
    code: "COMMIT_CHANGE_UNAVAILABLE",
  });
  assert.throws(() => planProofCarrierCommit({ carrierFundingUtxo, feeRateSatVb: 1.5, network: "regtest" }), {
    name: "RangeError",
    message: "feeRateSatVb must be a positive integer",
  });
  const legacyFunding = { ...carrierFundingUtxo, scriptHex: `76a914${"33".repeat(20)}88ac` };
  assert.throws(
    () => planProofCarrierCommit({ carrierFundingUtxo: legacyFunding, feeRateSatVb: 1, network: "regtest" }),
    { code: "NON_SEGWIT_FUNDING_INPUT" },
  );
  const frontendFeeOutputs = [
    { sats: "240", scriptHex: config.mint.p2a_marker_script },
    { sats: (inputSats - 240n - 896n).toString(), scriptHex: fundingScript },
  ];
  assert.throws(() => buildUnstake({ ...singleUtxoArgs, outputs: frontendFeeOutputs }), {
    code: "REVEAL_FEE_EXCEEDS_ESTIMATE",
  });
});

test("buildUnstake rejects a stakeTxid that is not 32-byte hexadecimal", async () => {
  const config = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));

  assert.throws(
    () =>
      buildUnstake({
        stakeTxid: "1234",
        sig: "22".repeat(64),
        outputs: [{ sats: 48_000, scriptHex: `0014${"33".repeat(20)}` }],
        fundingUtxos: [],
        carrierFundingUtxo: {},
        carrierSigningPubKeyHex: "66".repeat(32),
        feeRateSatVb: 1,
        statusView: { ...RULE_STATE, config },
      }),
    { name: "RangeError", message: "stakeTxid must be 32 bytes" },
  );
});

test("buildUnstake rejects an invalid signature before creating a PSBT", async () => {
  const config = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));
  const stakeTxid = "11".repeat(32);
  assert.throws(
    () =>
      buildUnstake({
        stakeTxid,
        sig: "22".repeat(64),
        outputs: [{ sats: 48_000, scriptHex: `0014${"33".repeat(20)}` }],
        fundingUtxos: [],
        carrierFundingUtxo: {},
        carrierSigningPubKeyHex: "66".repeat(32),
        feeRateSatVb: 1,
        statusView: { ...RULE_STATE, config, nodes: { stakes: [{ stakeTxid, nodeSignPk: "77".repeat(32) }] } },
      }),
    (error) => error.code === "NODE_UNSTAKE_SIGNATURE_INVALID",
  );
});

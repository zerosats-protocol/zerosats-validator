import test from "node:test";
import assert from "node:assert/strict";
import { Transaction } from "@scure/btc-signer";
import { pubSchnorr } from "@scure/btc-signer/utils.js";
import { buildMint, buildVoucherBuy, setWalletNetwork } from "../wallet-api/index.mjs";
import config from "../config.json" with { type: "json" };
import mintKeyFixture from "../fixtures/mint-key-derivation.json" with { type: "json" };
import testSecrets from "../fixtures/m5-voucher-buy/test-secrets.json" with { type: "json" };
import { assertSigningPlanMatchesPsbts } from "./helpers/signing-plan-check.mjs";
import { decodeZsatPayloadBrowser, hexBytes } from "../src/market-payload-browser.mjs";
// Rule state a node reports for the next block (statusView.ruleVersion / upgrade), required by every wallet builder.
const RULE_STATE = { ruleVersion: 1, upgrade: { status: "CURRENT", quietPeriod: false } };

setWalletNetwork("regtest");

const carrierSecret = new Uint8Array(32);
carrierSecret[31] = 63;
const carrierSigningPubKeyHex = Buffer.from(pubSchnorr(carrierSecret)).toString("hex");
const paymentScriptHex = `0014${"66".repeat(20)}`;
const carrierUtxo = {
  txid: "a1".repeat(32),
  index: 0,
  scriptHex: paymentScriptHex,
  amountSats: "1472953",
};
const smallUtxo = {
  txid: "a2".repeat(32),
  index: 0,
  scriptHex: paymentScriptHex,
  amountSats: "49535",
};
const txFromBase64 = (psbt) => Transaction.fromPSBT(Buffer.from(psbt, "base64"));

test("MINT pays from commit change when the existing payment UTXO is too small", async () => {
  const draft = await buildMint({
    requestedShares: 1,
    fundingUtxos: [smallUtxo],
    carrierFundingUtxo: carrierUtxo,
    carrierSigningPubKeyHex,
    feeRateSatVb: 1,
    statusView: { ...RULE_STATE, config, height: 100, mint: { mintSoldAtomic: "450000000000000" } },
    walletSeedHex: mintKeyFixture.seedHex,
    mintKeyIndex: 401,
  });
  const commitTx = txFromBase64(draft.commitPsbt);
  const revealTx = txFromBase64(draft.revealPsbt);
  assert.equal(BigInt(draft.outputs[0].sats), 240n);
  assert.equal(BigInt(draft.outputs[1].sats), 135000n);
  assert.equal(BigInt(draft.outputs[2].sats), 25000n);
  assert.equal(Buffer.from(commitTx.getInput(0).witnessUtxo.script).toString("hex"), paymentScriptHex);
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
  assert.equal(Buffer.from(revealTx.getInput(0).witnessUtxo.script).toString("hex"), paymentScriptHex);
  assert.equal(BigInt(draft.outputs[3].sats), 1312211n);
  assert.equal(draft.commitFeeSats, "153");
  assert.equal(draft.feeSats, "349");
  assert.equal(draft.networkFeeSats, "502");
  assert.equal(240n + 135000n + 25000n + 349n, 160589n);
  assert.equal(draft.decodedPayload.hbody, draft.payload.hbody);
  assertSigningPlanMatchesPsbts(draft);
});

test("MINT builds with one sufficient wallet UTXO and rejects one insufficient UTXO", async () => {
  const sufficientDraft = await buildMint({
    requestedShares: 1,
    fundingUtxos: [],
    carrierFundingUtxo: { ...carrierUtxo, txid: "c1".repeat(32) },
    carrierSigningPubKeyHex,
    feeRateSatVb: 1,
    statusView: { ...RULE_STATE, config, height: 100, mint: { mintSoldAtomic: "450000000000000" } },
    walletSeedHex: mintKeyFixture.seedHex,
    mintKeyIndex: 402,
  });
  assert.equal(sufficientDraft.commitFeeSats, "153");
  assert.equal(sufficientDraft.feeSats, "349");
  assert.equal(txFromBase64(sufficientDraft.revealPsbt).inputsLength, 2);
  const shortMint = (amountSats, mintKeyIndex) =>
    buildMint({
      requestedShares: 1,
      fundingUtxos: [],
      carrierFundingUtxo: { ...carrierUtxo, txid: "c2".repeat(32), amountSats },
      carrierSigningPubKeyHex,
      feeRateSatVb: 1,
      statusView: { ...RULE_STATE, config, height: 100, mint: { mintSoldAtomic: "450000000000000" } },
      walletSeedHex: mintKeyFixture.seedHex,
      mintKeyIndex,
    });
  let shortfallSats;
  await assert.rejects(shortMint("100000", 403), (error) => {
    assert.equal(error.code, "INSUFFICIENT_FUNDS");
    shortfallSats = error.shortfallSats;
    return true;
  });
  assert.ok(Number.isSafeInteger(shortfallSats) && shortfallSats > 0);
  // The shortfall is conservative: funding that much more lets the same MINT build.
  const toppedUp = await shortMint(String(100_000 + shortfallSats), 409);
  assert.equal(toppedUp.psbts.length, 2);
});

test("MINT rejects legacy funding inputs instead of returning an invalid witness-only reveal", async () => {
  await assert.rejects(
    buildMint({
      requestedShares: 1,
      fundingUtxos: [],
      carrierFundingUtxo: {
        ...carrierUtxo,
        txid: "c3".repeat(32),
        scriptHex: `76a914${"55".repeat(20)}88ac`,
      },
      carrierSigningPubKeyHex,
      feeRateSatVb: 1,
      statusView: { ...RULE_STATE, config, height: 100, mint: { mintSoldAtomic: "450000000000000" } },
      walletSeedHex: mintKeyFixture.seedHex,
      mintKeyIndex: 404,
    }),
    { code: "NON_SEGWIT_FUNDING_INPUT" },
  );
});

test("VOUCHER_BUY accepts an empty fundingUtxos list and pays from commit change", async () => {
  const draft = await buildVoucherBuy({
    fundingUtxos: [],
    carrierFundingUtxo: { ...carrierUtxo, txid: "b1".repeat(32) },
    carrierSigningPubKeyHex,
    feeRateSatVb: 1,
    statusView: { ...RULE_STATE, config, mint: { closeHeight: 10 }, chain: { height: 11 } },
    walletSeedHex: testSecrets.walletSeedHex,
    usedVoucherKeyIndexes: [],
    usedViewKeyIndexes: [],
    count: 100,
  });
  const commitTx = txFromBase64(draft.commitPsbt);
  const revealTx = txFromBase64(draft.revealPsbt);
  assert.equal(BigInt(draft.outputs[0].sats), 240n);
  assert.equal(BigInt(draft.outputs[1].sats), 500000n);
  assert.equal(BigInt(draft.outputs[2].sats), 972246n);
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
  assert.equal(Buffer.from(revealTx.getInput(0).witnessUtxo.script).toString("hex"), paymentScriptHex);
  assert.equal(draft.commitFeeSats, "153");
  assert.equal(draft.feeSats, "314");
  assert.equal(BigInt(draft.outputs[0].sats) + BigInt(draft.outputs[1].sats) + BigInt(draft.outputs[2].sats), 1472486n);
  assert.equal(draft.networkFeeSats, "467");
  const decodedPayload = decodeZsatPayloadBrowser(hexBytes(draft.payloadHex));
  assert.equal(decodedPayload.hbody, draft.payload.hbody);
  assertSigningPlanMatchesPsbts(draft);
});

test("VOUCHER_BUY reports insufficient funds when its only wallet UTXO cannot fund the purchase", async () => {
  await assert.rejects(
    buildVoucherBuy({
      fundingUtxos: [],
      carrierFundingUtxo: { ...carrierUtxo, txid: "d1".repeat(32), amountSats: "100000" },
      carrierSigningPubKeyHex,
      feeRateSatVb: 1,
      statusView: { ...RULE_STATE, config, mint: { closeHeight: 10 }, chain: { height: 11 } },
      walletSeedHex: testSecrets.walletSeedHex,
      usedVoucherKeyIndexes: [],
      usedViewKeyIndexes: [],
      count: 100,
    }),
    (error) => {
      assert.equal(error.code, "INSUFFICIENT_FUNDS");
      assert.ok(Number.isSafeInteger(error.shortfallSats) && error.shortfallSats > 0);
      return true;
    },
  );
});

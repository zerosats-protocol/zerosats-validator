// Fable V2 (coordinator 2026-11-01): the BUY seller payout is computed per lot with the project's rounding rule
// (node and referrer shares round down, the remainder goes to the seller), so it equals the amount the seller
// presigned at LIST time even when a multi-lot BUY's per-lot floors differ from the floors of its total.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { SigHash, Transaction, p2tr } from "@scure/btc-signer";
import { pubSchnorr } from "@scure/btc-signer/utils.js";
import { quoteMarketBuy, splitLotGross } from "../../packages/zsat-core/src/rules/market-policy.mjs";
// Rule state a node reports for the next block (statusView.ruleVersion / upgrade), required by every wallet builder.
const RULE_STATE = { ruleVersion: 1, upgrade: { status: "CURRENT", quietPeriod: false } };

const SHARE_RULES = { referrerFeeBps: 500, nodeFeeBps: 300 };
const lotSellerPayoutSats = (gross) => splitLotGross(gross, SHARE_RULES).sellerSats;
import { lotSellerPresignSats } from "../../packages/zsat-core/src/rules/anchor-presign.mjs";
import { lotAmountSats } from "../../packages/zsat-core/src/rules/price-ticks.mjs";
import { validateMultiListingBuyPayment } from "../../packages/zsat-core/src/rules/market-multi-buy-verifier.mjs";
import { ANCHOR_PRESIGN_INVALID, verifyAnchorPresign } from "../src/anchor-presign.mjs";
import { buildAnchorPresignPsbt } from "../wallet-api/psbt.mjs";
import { buildBuy, createRandomBuyerKeyIndex, setWalletNetwork } from "../wallet-api/index.mjs";
import mintKeyFixture from "../fixtures/mint-key-derivation.json" with { type: "json" };
import { NETWORK_MARKET_PARAMETERS } from "../../packages/zsat-core/src/params/consensus.mjs";

const UNIT_PRICE = 120;
// 120 sats/ZSAT x this value is 110,633 sats: node 3,318 (3,318.99), referrer 5,531 (5,531.65), seller 101,784.
// The old whole-BUY 92% rule gave 101,782 for this lot.
const LOT_VALUE_ATOMIC = "92194166666";
const LOT_GROSS = 110_633n;
const listingTxid = "cd".repeat(32);

function keyFor(byte) {
  const secret = new Uint8Array(32);
  secret[31] = byte;
  return { secret, carrier: p2tr(pubSchnorr(secret)) };
}

function presignedAnchor(anchor, vout, sellerSats) {
  const built = buildAnchorPresignPsbt(
    {
      txid: listingTxid,
      index: vout,
      witnessUtxo: { scriptHex: Buffer.from(anchor.carrier.script).toString("hex"), amountSats: "330" },
      tapInternalKey: anchor.carrier.tapInternalKey,
      sighashType: SigHash.SINGLE_ANYONECANPAY,
      estimatedWitnessBytes: 67,
    },
    { scriptHex: Buffer.from(anchor.carrier.script).toString("hex"), amountSats: sellerSats.toString() },
  );
  const tx = Transaction.fromPSBT(Buffer.from(built.psbt, "base64"));
  tx.sign(anchor.secret, [SigHash.SINGLE_ANYONECANPAY]);
  return { psbt: Buffer.from(tx.toPSBT()).toString("base64"), input: tx.getInput(0) };
}

test("a lot's seller payout is its gross minus each fee share rounded down", () => {
  assert.equal(lotAmountSats(UNIT_PRICE, LOT_VALUE_ATOMIC), LOT_GROSS);
  assert.equal(lotSellerPayoutSats(LOT_GROSS), 101_784n);
  assert.equal(lotSellerPresignSats(UNIT_PRICE, LOT_VALUE_ATOMIC), 101_784n);
  assert.equal(lotSellerPayoutSats(125_000n), 115_000n);
  assert.equal(lotSellerPayoutSats(11_001n), 10_121n);
});

test("a multi-lot quote sums per-lot shares, and needs every lot", () => {
  const rules = { referrerFeeBps: 500, nodeFeeBps: 300, fixedNodeFeeSats: 2_500, anchorRefundSats: 330 };
  const quote = quoteMarketBuy({
    grossSats: 2n * LOT_GROSS,
    k: 2,
    lotGrossSats: [LOT_GROSS, LOT_GROSS],
    hasReferrer: true,
    rules: { ...rules, dustThresholdSats: 546, version: 1 },
  });
  assert.equal(quote.referrerSats, 11_062);
  assert.equal(quote.nodeSats, 6_636);
  assert.equal(quote.sellerSats, 203_568);
  assert.equal(quote.sellerSats + quote.referrerSats + quote.nodeSats, 221_266);
  assert.throws(
    () => quoteMarketBuy({ grossSats: 2n * LOT_GROSS, k: 2, hasReferrer: true, rules }),
    /needs lotGrossSats/,
  );
  assert.throws(
    () => quoteMarketBuy({ grossSats: 2n * LOT_GROSS, k: 2, lotGrossSats: [LOT_GROSS, 1n], hasReferrer: true, rules }),
    /sum of lotGrossSats/,
  );
});

test("a two-lot BUY with rounding remainders pays each seller its presigned amount and passes consensus", async () => {
  setWalletNetwork("regtest");
  const node = keyFor(10);
  const nodeScriptHex = Buffer.from(node.carrier.script).toString("hex");
  const anchors = [keyFor(7), keyFor(8)];
  const sellerSats = lotSellerPresignSats(UNIT_PRICE, LOT_VALUE_ATOMIC);
  const lots = anchors.map((anchor, lotIndex) => {
    const scriptHex = Buffer.from(anchor.carrier.script).toString("hex");
    const { input } = presignedAnchor(anchor, lotIndex, sellerSats);
    return {
      lotIndex,
      valueAtomic: LOT_VALUE_ATOMIC,
      priceSats: Number(LOT_GROSS),
      unitPriceSats: UNIT_PRICE,
      status: "open",
      anchorOutpoint: { txid: listingTxid, vout: lotIndex },
      anchorScriptHex: scriptHex,
      anchorValueSats: "330",
      anchorInput: {
        sighashType: SigHash.SINGLE_ANYONECANPAY,
        tapKeySig: input.tapKeySig,
        witnessUtxo: { scriptHex, amountSats: "330" },
        tapInternalKey: anchor.carrier.tapInternalKey,
        estimatedWitnessBytes: 67,
      },
    };
  });
  const listing = { id: listingTxid, rulesVersion: 1, nodePayoutScriptHex: nodeScriptHex, lots };
  const buyerScriptHex = "0014" + "33".repeat(20);
  const referrerScriptHex = "0014" + "55".repeat(20);
  const market = {
    seller_payout_bps: 9200,
    referrer_fee_bps: 500,
    node_fee_bps: 300,
    buyer_fixed_fee_sats: 2500,
    anchor_refund_sats_per_share: 330,
    dust_threshold_sats: 546,
    min_lot_price_sats: 100000,
    min_buy_total_sats: 12_500,
    market_rules_version: 1,
  };
  const bindingKey = createHash("sha256").update(Buffer.from(buyerScriptHex, "hex")).digest("hex");
  const draft = await buildBuy({
    selectedLots: [
      { listingTxid, lotIndex: 0 },
      { listingTxid, lotIndex: 1 },
    ],
    buyerUtxos: [{ txid: "66".repeat(32), index: 1, scriptHex: buyerScriptHex, amountSats: "400000" }],
    carrierFundingUtxo: {
      txid: "77".repeat(32),
      index: 0,
      scriptHex: buyerScriptHex,
      amountSats: "100000",
      confirmedHeight: 0,
    },
    carrierSigningPubKeyHex: Buffer.from(pubSchnorr(anchors[0].secret)).toString("hex"),
    walletSeedHex: mintKeyFixture.seedHex,
    buyerKeyIndex: createRandomBuyerKeyIndex(),
    feeRateSatVb: 1,
    statusView: {
      ...RULE_STATE,
      config: { protocol: { network: "regtest" }, market },
      market: { currentPrice: UNIT_PRICE, listings: [listing] },
      referralBindings: new Map([[bindingKey, "4242"]]),
      referrers: {
        4242: { eligible: true, ownerPk: "4242", payoutScriptHex: referrerScriptHex, registrationHeight: 1 },
      },
      height: 236,
    },
  });
  const sellerOutputs = draft.outputs.filter((output) => output.role === "seller");
  assert.deepEqual(
    sellerOutputs.map((output) => output.amountSats),
    ["101784", "101784"],
  );
  const referrerOutput = draft.outputs.find((output) => output.role === "referrer");
  const nodeOutputs = draft.outputs.filter((output) => output.role === "node");
  assert.equal(referrerOutput.amountSats, "11062");
  // One node group: the per-lot node shares (3,318 each) plus the buyer's fixed node fee.
  assert.deepEqual(
    nodeOutputs.map((output) => output.amountSats),
    [String(6_636 + 2_500)],
  );
  const validation = validateMultiListingBuyPayment({
    payload: draft.decodedPayload,
    tx: { outputs: draft.outputs.map((output) => ({ ...output, sats: BigInt(output.amountSats) })) },
    listings: new Map([[listingTxid, listing]]),
    config: { market },
    referralContext: {
      boundReferrerPk: "4242",
      payerScriptHex: buyerScriptHex,
      inclusionHeight: 237,
      referrers: new Map([["4242", { eligible: true, payoutScriptHex: referrerScriptHex }]]),
    },
  });
  assert.equal(validation.valid, true, validation.reason);
});

test("no-referrer BUY of an unassigned listing pays node and no-referrer fees to one script", async () => {
  // ENCODING.md "LIST node assignment", n = 0: the listing records assignedStakeTxid null and the no-referrer script.
  setWalletNetwork("regtest");
  const noReferrerScriptHex = NETWORK_MARKET_PARAMETERS.regtest.noReferrerPayoutScriptHex;
  const anchors = [keyFor(7), keyFor(8)];
  const sellerSats = lotSellerPresignSats(UNIT_PRICE, LOT_VALUE_ATOMIC);
  const lots = anchors.map((anchor, lotIndex) => {
    const scriptHex = Buffer.from(anchor.carrier.script).toString("hex");
    const { input } = presignedAnchor(anchor, lotIndex, sellerSats);
    return {
      lotIndex,
      valueAtomic: LOT_VALUE_ATOMIC,
      priceSats: Number(LOT_GROSS),
      unitPriceSats: UNIT_PRICE,
      status: "open",
      anchorOutpoint: { txid: listingTxid, vout: lotIndex },
      anchorScriptHex: scriptHex,
      anchorValueSats: "330",
      anchorInput: {
        sighashType: SigHash.SINGLE_ANYONECANPAY,
        tapKeySig: input.tapKeySig,
        witnessUtxo: { scriptHex, amountSats: "330" },
        tapInternalKey: anchor.carrier.tapInternalKey,
        estimatedWitnessBytes: 67,
      },
    };
  });
  const listing = {
    id: listingTxid,
    rulesVersion: 1,
    assignedStakeTxid: null,
    nodePayoutScriptHex: noReferrerScriptHex,
    lots,
  };
  const buyerScriptHex = "0014" + "33".repeat(20);
  const market = {
    seller_payout_bps: 9200,
    referrer_fee_bps: 500,
    node_fee_bps: 300,
    buyer_fixed_fee_sats: 2500,
    anchor_refund_sats_per_share: 330,
    dust_threshold_sats: 546,
    min_lot_price_sats: 100000,
    min_buy_total_sats: 12_500,
    market_rules_version: 1,
    no_referrer_payout_script: noReferrerScriptHex,
  };
  const draft = await buildBuy({
    selectedLots: [
      { listingTxid, lotIndex: 0 },
      { listingTxid, lotIndex: 1 },
    ],
    buyerUtxos: [{ txid: "66".repeat(32), index: 1, scriptHex: buyerScriptHex, amountSats: "400000" }],
    carrierFundingUtxo: {
      txid: "77".repeat(32),
      index: 0,
      scriptHex: buyerScriptHex,
      amountSats: "100000",
      confirmedHeight: 0,
    },
    carrierSigningPubKeyHex: Buffer.from(pubSchnorr(anchors[0].secret)).toString("hex"),
    walletSeedHex: mintKeyFixture.seedHex,
    buyerKeyIndex: createRandomBuyerKeyIndex(),
    feeRateSatVb: 1,
    statusView: {
      ...RULE_STATE,
      config: { protocol: { network: "regtest" }, market },
      market: { currentPrice: UNIT_PRICE, listings: [listing] },
      referralBindings: new Map(),
      referrers: {},
      height: 236,
    },
  });
  const feeOutputs = draft.outputs
    .filter((output) => output.role === "node" || output.role === "no-referrer")
    .map((output) => [output.role, output.scriptHex, output.amountSats]);
  // Per lot of 110,633 sats: node 3,318 and referrer share 5,531, both rounded down; the buyer's fixed fee joins the
  // node output. Two outputs to the same script, at different indexes, as the verifier expects.
  assert.deepEqual(feeOutputs, [
    ["no-referrer", noReferrerScriptHex, "11062"],
    ["node", noReferrerScriptHex, String(6_636 + 2_500)],
  ]);
  assert.equal(
    draft.outputs.some((output) => output.role === "referrer"),
    false,
  );
  assert.deepEqual(
    draft.outputs.filter((output) => output.role === "seller").map((output) => output.amountSats),
    ["101784", "101784"],
  );
  assert.notEqual(draft.decodedPayload.noReferrerOutputIndex, draft.decodedPayload.nodeFeeOutputIndexes[0]);
  const validation = validateMultiListingBuyPayment({
    payload: draft.decodedPayload,
    tx: { outputs: draft.outputs.map((output) => ({ ...output, sats: BigInt(output.amountSats) })) },
    listings: new Map([[listingTxid, listing]]),
    config: { market },
    referralContext: {
      boundReferrerPk: null,
      payerScriptHex: buyerScriptHex,
      inclusionHeight: 237,
      referrers: new Map(),
    },
  });
  assert.equal(validation.valid, true, validation.reason);
  assert.equal(validation.nodeFeeSats, 9_136);
});

test("a presignature for the old whole-BUY 92% amount is refused", () => {
  const anchor = keyFor(7);
  const scriptHex = Buffer.from(anchor.carrier.script).toString("hex");
  const lot = {
    lotIndex: 0,
    valueAtomic: BigInt(LOT_VALUE_ATOMIC),
    unitPriceSats: UNIT_PRICE,
    status: "open",
    anchorOutpoint: { txid: listingTxid, vout: 0 },
    anchorScriptHex: scriptHex,
  };
  const oldAmount = (LOT_GROSS * 9_200n) / 10_000n;
  assert.equal(oldAmount, 101_782n);
  assert.throws(() => verifyAnchorPresign({ psbtBase64: presignedAnchor(anchor, 0, oldAmount).psbt, lot }), {
    code: ANCHOR_PRESIGN_INVALID,
  });
  assert.doesNotThrow(() =>
    verifyAnchorPresign({ psbtBase64: presignedAnchor(anchor, 0, lotSellerPayoutSats(LOT_GROSS)).psbt, lot }),
  );
});

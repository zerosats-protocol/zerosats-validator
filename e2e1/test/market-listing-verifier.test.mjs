import test from "node:test";
import assert from "node:assert/strict";
import {
  validateListingTerms,
  validateMarketBuyPayment as validateMarketBuyPaymentCore,
  validateMultiListingBuyPayment,
} from "../src/market-listing-verifier.mjs";
import { createRefundRecognition } from "../src/market-settlement.mjs";
import {
  createBuyPayload,
  createCancelPayload,
  createListingPayload,
  createMultiListingBuyPayload,
  decodeMarketPayload,
} from "../src/market-payload.mjs";
import config from "../config.json" with { type: "json" };

function validateMarketBuyPayment({ payload, ...options }) {
  if (Array.isArray(payload.anchors)) {
    return validateMarketBuyPaymentCore({ payload, ...options });
  }
  const listingId = payload.listingTxid ?? options.listing.id;
  const lotIndexes = payload.lotIndexes ?? [0];
  const nodeFeeOutputIndexes = payload.nodeFeeOutputIndexes ?? [payload.nodeFeeOutputIndex];
  const canonicalPayload = {
    ...payload,
    anchors: lotIndexes.map((lotIndex, index) => ({
      listingTxid: listingId,
      lotIndex,
      sellerOutputIndex:
        payload.sellerOutputIndexes?.[index] ?? (lotIndexes.length > 1 ? index : (payload.sellerOutputIndex ?? index)),
      nodeFeeOutputIndex: payload.nodeFeeOutputIndexes?.[index] ?? payload.nodeFeeOutputIndex,
      anchorRefundOutputIndex: payload.anchorRefundOutputIndexes?.[index] ?? payload.anchorRefundOutputIndex,
    })),
    buyerKeyIndex: String(payload.buyerKeyIndex ?? "0"),
    nodeFeeOutputIndexes,
  };
  for (const key of [
    "listingTxid",
    "lotIndexes",
    "sellerOutputIndex",
    "sellerOutputIndexes",
    "nodeFeeOutputIndex",
    "anchorRefundOutputIndexes",
    "buyerViewPkHex",
    "buyerRecognitionCiphertextHex",
  ])
    delete canonicalPayload[key];
  return validateMarketBuyPaymentCore({
    payload: canonicalPayload,
    ...options,
  });
}

test("LIST verifier requires principal plus seller burn in vPub and validates all anchors", async () => {
  const refund = await createRefundRecognition({
    spendSecret: "321",
    seedHex: "ab".repeat(32),
    viewKeyIndex: 1,
  });
  const fields = {
    shareTableAtomic: ["100000000000", "100000000000", "100000000000"],
    sharePricesSats: [100000, 100000, 100000],
    anchorOutputIndexes: [0, 1, 2],
    refHeight: 0,
    currentPrice: 100000,
    recentSales: Array.from({ length: 5 }, (_, i) => ({
      height: 190 + i,
      unitPriceSats: 137500,
    })),
    outputs: [0, 1, 2].map(() => ({
      sats: 330,
      scriptHex: "0014" + "ab".repeat(20),
    })),
    sellerRefundPk: refund.sellerRefundPk,
    sellerRefundViewPkHex: refund.sellerRefundViewPkHex,
    sellerRecognitionCiphertextHex: refund.ciphertextHex,
  };
  const payload = createListingPayload(fields);
  const outputs = fields.outputs;
  assert.equal(payload.sellerBurnAtomic, "0");
  assert.equal(payload.vPubOutAtomic, "300000000000");
  const priceContext = {
    allowedRefHeights: [0],
    priceAtRefHeight: () => 100000,
  };
  const validation = validateListingTerms({
    payload,
    outputs,
    config,
    listingHeight: 200,
    ...priceContext,
    ruleVersion: 1,
  });
  assert.equal(validation.valid, true, validation.reason);

  const wrongVpub = { ...payload, vPubOutAtomic: "30000000000" };
  assert.equal(
    validateListingTerms({
      payload: wrongVpub,
      outputs,
      config,
      listingHeight: 200,
      ...priceContext,
      ruleVersion: 1,
    }).valid,
    false,
  );
  const missingAnchor = validateListingTerms({
    payload,
    outputs: outputs.slice(0, 2),
    config,
    listingHeight: 200,
    ...priceContext,
    ruleVersion: 1,
  });
  assert.equal(missingAnchor.valid, false);
  assert.match(missingAnchor.reason, /anchor/i);
});

test("LIST payload and verifier accept 10 and 20 lots while rejecting lot 21", async () => {
  const refund = await createRefundRecognition({
    spendSecret: "777",
    seedHex: "ad".repeat(32),
    viewKeyIndex: 1,
  });
  const make = (count) => {
    const values = Array(count).fill("100000000000");
    const prices = Array(count).fill(100_000);
    const outputs = [...Array(count)].map(() => ({
      sats: 330,
      scriptHex: "0014" + "ab".repeat(20),
    }));
    return createListingPayload({
      shareTableAtomic: values,
      sharePricesSats: prices,
      anchorOutputIndexes: values.map((_, i) => i),
      outputs,
      sellerRefundPk: refund.sellerRefundPk,
      sellerRefundViewPkHex: refund.sellerRefundViewPkHex,
      refHeight: 0,
      currentPrice: 100000,
      sellerRecognitionCiphertextHex: refund.ciphertextHex,
      listingHeight: 200,
      recentSales: [],
    });
  };
  for (const count of [10, 20]) {
    const payload = make(count);
    assert.equal(payload.shareTableAtomic.length, count);
    const validation = validateListingTerms({
      payload,
      outputs: Array(count).fill({
        sats: 330,
        scriptHex: "0014" + "ab".repeat(20),
      }),
      config,
      listingHeight: 200,
      allowedRefHeights: [0],
      priceAtRefHeight: () => 100000,
      ruleVersion: 1,
    });
    assert.equal(validation.valid, true, validation.reason);
  }
  assert.throws(() => make(21), /1 to 20/);
});

test("LIST accepts only current or previous refHeight and derives burn from its historical price", async () => {
  const seller = await createRefundRecognition({
    spendSecret: "992",
    seedHex: "9a".repeat(32),
    viewKeyIndex: 1,
  });
  const fields = {
    shareTableAtomic: ["100000000000000"],
    sharePricesSats: [110],
    refHeight: 6,
    currentPrice: 120,
    outputs: [{ sats: 330, scriptHex: "0014" + "ab".repeat(20) }],
    sellerRefundPk: seller.sellerRefundPk,
    sellerRefundViewPkHex: seller.sellerRefundViewPkHex,
    sellerRecognitionCiphertextHex: seller.ciphertextHex,
  };
  const payload = createListingPayload(fields);
  const accepted = validateListingTerms({
    payload,
    outputs: fields.outputs,
    config,
    listingHeight: 7,
    allowedRefHeights: [6, 0],
    priceAtRefHeight: (h) => (h === 6 ? 120 : 110),
    ruleVersion: 1,
  });
  assert.equal(accepted.valid, true, accepted.reason);
  const stale = validateListingTerms({
    payload: { ...payload, refHeight: 0 },
    outputs: fields.outputs,
    config,
    listingHeight: 13,
    allowedRefHeights: [12, 6],
    priceAtRefHeight: () => 120,
    ruleVersion: 1,
  });
  assert.equal(stale.valid, false);
  assert.match(stale.reason, /refHeight/);
  const forged = validateListingTerms({
    payload: { ...payload, refHeight: 0 },
    outputs: fields.outputs,
    config,
    listingHeight: 7,
    allowedRefHeights: [6, 0],
    priceAtRefHeight: (h) => (h === 0 ? 110 : 120),
    ruleVersion: 1,
  });
  assert.equal(forged.valid, false);
  assert.match(forged.reason, /burn/);
});

test("BUY and bulk CANCEL address lot indexes through 19", () => {
  const listingTxid = "ab".repeat(32);
  const outputs = [{ sats: 330, scriptHex: "0014" + "ab".repeat(20) }];
  const buy = createBuyPayload({
    anchors: [
      {
        listingTxid,
        lotIndex: 19,
        sellerOutputIndex: 0,
        nodeFeeOutputIndex: 0,
        anchorRefundOutputIndex: 0,
      },
    ],
    outputs,
    buyerPk: "1",
    buyerKeyIndex: "0",
    buyerPaidOutputIndexes: [0],
    nodeFeeOutputIndexes: [0],
    fixedNodeFeeOutputIndex: 0,
  });
  assert.deepEqual(
    buy.anchors.map(({ lotIndex }) => lotIndex),
    [19],
  );
  const cancel = createCancelPayload({
    listingTxid,
    lotIndexes: Array.from({ length: 20 }, (_, i) => i),
    outputs,
  });
  assert.equal(cancel.lotIndexes.length, 20);
});

test("LIST terms accept a payload without any node payout script", async () => {
  const refund = await createRefundRecognition({
    spendSecret: "654",
    seedHex: "ac".repeat(32),
    viewKeyIndex: 1,
  });
  const fields = {
    shareTableAtomic: ["100000000000"],
    sharePricesSats: [100000],
    outputs: [{ sats: 330, scriptHex: "0014" + "ab".repeat(20) }],
    sellerRefundPk: refund.sellerRefundPk,
    sellerRefundViewPkHex: refund.sellerRefundViewPkHex,
    sellerRecognitionCiphertextHex: refund.ciphertextHex,
    refHeight: 0,
    currentPrice: 100000,
  };
  const payload = createListingPayload(fields);
  assert.equal(Object.hasOwn(payload, "nodePayoutScriptHex"), false);
  const validation = validateListingTerms({
    payload,
    outputs: fields.outputs,
    config,
    allowedRefHeights: [0],
    priceAtRefHeight: () => 100000,
    ruleVersion: 1,
  });
  assert.equal(validation.valid, true, validation.reason);
  assert.equal(validation.quote.vPubOutAtomic, "100000000000");
});

test("BUY payment verifier accepts the exact split and rejects a one-satoshi short node fee", () => {
  const config = {
    market: {
      seller_payout_bps: 9200,
      referrer_fee_bps: 500,
      node_fee_bps: 300,
      buyer_fixed_fee_sats: 2500,
      anchor_refund_sats_per_share: 330,
      dust_threshold_sats: 546,
      no_referrer_payout_script: "51209e3da9e7034f292933c7d6f69d3fb2d11a6804675fe07b348fe73359f7818b60",
    },
  };
  const sellerScript = "5120" + "11".repeat(32);
  const nodeScript = "5120" + "22".repeat(32);
  const listing = {
    id: "11".repeat(32),
    rulesVersion: 1,
    nodePayoutScriptHex: nodeScript,
    lots: [{ priceSats: 125000, anchorScriptHex: sellerScript }],
  };
  const payload = {
    listingTxid: listing.id,
    lotIndexes: [0],
    referrerPk: "0",
    rulesVersion: 1,
    sellerOutputIndex: 0,
    noReferrerOutputIndex: 3,
    nodeFeeOutputIndex: 1,
    fixedNodeFeeOutputIndex: 1,
    referrerOutputIndex: null,
    anchorRefundOutputIndexes: [2],
    buyerPaidOutputIndexes: [0, 3, 1],
  };
  const makeTx = (nodeFee) => ({
    outputs: [
      { sats: 115000, scriptHex: sellerScript },
      { sats: nodeFee, scriptHex: nodeScript },
      { sats: 330, scriptHex: sellerScript },
      { sats: 6250, scriptHex: config.market.no_referrer_payout_script },
      { sats: 9_000_000, scriptHex: "0014" + "33".repeat(20) },
    ],
  });
  const good = validateMarketBuyPayment({
    payload,
    tx: makeTx(6250),
    listing,
    config,
  });
  assert.equal(good.valid, true, good.reason);
  assert.equal(good.buyerPaidSats, 127500);
  const waitingForReferrerClaim = validateMarketBuyPayment({
    payload: { ...payload, referrerPk: "123" },
    tx: makeTx(6250),
    listing,
    config,
    referralContext: { boundReferrerPk: "123", referrers: new Map() },
  });
  assert.equal(waitingForReferrerClaim.valid, true, waitingForReferrerClaim.reason);
  assert.equal(waitingForReferrerClaim.buyerPaidSats, 127500);
  const bad = validateMarketBuyPayment({
    payload,
    tx: makeTx(6249),
    listing,
    config,
  });
  assert.equal(bad.valid, false);
  assert.match(bad.reason, /node fee/);
  assert.equal(bad.buyerPaidSats, 127499);
});

test("BUY referral payment is bound to the payer address state and registered referrer script", () => {
  const config = {
    market: {
      seller_payout_bps: 9200,
      referrer_fee_bps: 500,
      node_fee_bps: 300,
      buyer_fixed_fee_sats: 2500,
      anchor_refund_sats_per_share: 330,
      dust_threshold_sats: 546,
      no_referrer_payout_script: "51209e3da9e7034f292933c7d6f69d3fb2d11a6804675fe07b348fe73359f7818b60",
    },
  };
  const sellerScript = "5120" + "11".repeat(32),
    nodeScript = "5120" + "22".repeat(32);
  const payerScript = "0014" + "33".repeat(20),
    r1Script = "0014" + "44".repeat(20),
    r2Script = "0014" + "55".repeat(20);
  const listing = {
    id: "11".repeat(32),
    rulesVersion: 1,
    nodePayoutScriptHex: nodeScript,
    lots: [{ priceSats: 125000, anchorScriptHex: sellerScript }],
  };
  const make = ({ declared = "11", recipient = r1Script, referralSats = 6250 } = {}) => ({
    payload: {
      listingTxid: listing.id,
      lotIndexes: [0],
      referrerPk: declared,
      referrerScriptHex: recipient,
      rulesVersion: 1,
      sellerOutputIndex: 0,
      referrerOutputIndex: 1,
      nodeFeeOutputIndex: 2,
      fixedNodeFeeOutputIndex: 2,
      anchorRefundOutputIndexes: [3],
      buyerPaidOutputIndexes: [0, 1, 2],
    },
    tx: {
      outputs: [
        { sats: 115000, scriptHex: sellerScript },
        { sats: referralSats, scriptHex: recipient },
        { sats: 6250, scriptHex: nodeScript },
        { sats: 330, scriptHex: sellerScript },
      ],
    },
  });
  const boundR1 = {
    payerScriptHex: payerScript,
    boundReferrerPk: "11",
    height: 500,
    inclusionHeight: 501,
    referrers: new Map([
      ["11", { payoutScriptHex: r1Script, eligible: true, registrationHeight: 200 }],
      ["22", { payoutScriptHex: r2Script, eligible: true, registrationHeight: 200 }],
    ]),
  };
  const verify = (candidate, referralContext = boundR1) =>
    validateMarketBuyPayment({
      ...candidate,
      listing,
      config,
      referralContext,
    });

  assert.equal(verify(make()).valid, true, JSON.stringify(verify(make())));
  assert.equal(
    verify(make({ declared: "22", recipient: r2Script })).valid,
    false,
    "payload cannot replace a permanent R1 binding",
  );
  assert.equal(verify(make({ recipient: r2Script })).valid, false, "payout script must be R1 registered script");
  assert.equal(verify(make({ referralSats: 6249 })).valid, false, "referrer must receive at least five percent");
  const omitted = make();
  omitted.payload.referrerPk = "0";
  omitted.payload.referrerScriptHex = undefined;
  omitted.payload.referrerOutputIndex = null;
  omitted.payload.buyerPaidOutputIndexes = [0, 1];
  omitted.tx.outputs.splice(1, 1);
  omitted.payload.nodeFeeOutputIndex = 1;
  omitted.payload.fixedNodeFeeOutputIndex = 1;
  omitted.payload.anchorRefundOutputIndexes = [2];
  assert.equal(verify(omitted).valid, false, "a bound payer cannot omit its referral payout");

  const unbound = { ...boundR1, boundReferrerPk: undefined };
  assert.equal(verify(make({ declared: "11" }), unbound).valid, true, "eligible referral can bind an unbound payer");
  assert.equal(
    verify(make({ declared: "11" }), { ...unbound, payerScriptHex: r1Script }).valid,
    false,
    "self-referral is rejected",
  );
  assert.equal(
    verify(make({ declared: "11" }), {
      ...unbound,
      referrers: new Map([["11", { payoutScriptHex: r1Script, eligible: false }]]),
    }).valid,
    false,
    "unqualified referrer is rejected",
  );
});

test("canonical BUY payload commits the referrer payout script", () => {
  const outputs = [
    { sats: 115000, scriptHex: "5120" + "11".repeat(32) },
    { sats: 6250, scriptHex: "0014" + "22".repeat(20) },
    { sats: 6250, scriptHex: "5120" + "33".repeat(32) },
    { sats: 330, scriptHex: "5120" + "11".repeat(32) },
  ];
  const buy = createBuyPayload({
    anchors: [
      {
        listingTxid: "ab".repeat(32),
        lotIndex: 0,
        sellerOutputIndex: 0,
        nodeFeeOutputIndex: 2,
        anchorRefundOutputIndex: 3,
      },
    ],
    outputs,
    buyerPk: "123",
    buyerKeyIndex: "1",
    referrerPk: "456",
    referrerScriptHex: "0014" + "22".repeat(20),
    referrerOutputIndex: 1,
    buyerPaidOutputIndexes: [0, 1],
    nodeFeeOutputIndexes: [2],
    fixedNodeFeeOutputIndex: 2,
  });
  assert.equal(decodeMarketPayload(buy.payload).referrerScriptHex, "0014" + "22".repeat(20));
});

test("BUY payment verifier accepts the required two-lot partial-fill transaction", () => {
  const config = {
    market: {
      seller_payout_bps: 9200,
      referrer_fee_bps: 500,
      node_fee_bps: 300,
      buyer_fixed_fee_sats: 2500,
      anchor_refund_sats_per_share: 330,
      dust_threshold_sats: 546,
      no_referrer_payout_script: "51209e3da9e7034f292933c7d6f69d3fb2d11a6804675fe07b348fe73359f7818b60",
    },
  };
  const sellerScript = "5120" + "11".repeat(32),
    nodeScript = "5120" + "22".repeat(32);
  const listing = {
    id: "aa".repeat(32),
    rulesVersion: 1,
    nodePayoutScriptHex: nodeScript,
    lots: [0, 1].map(() => ({
      priceSats: 125000,
      anchorScriptHex: sellerScript,
    })),
  };
  const payload = {
    listingTxid: listing.id,
    lotIndexes: [0, 1],
    referrerPk: "0",
    rulesVersion: 1,
    sellerOutputIndex: 0,
    noReferrerOutputIndex: 5,
    nodeFeeOutputIndex: 2,
    fixedNodeFeeOutputIndex: 2,
    referrerOutputIndex: null,
    anchorRefundOutputIndexes: [3, 4],
    buyerPaidOutputIndexes: [0, 1, 5, 2],
  };
  const tx = {
    outputs: [
      { sats: 115000, scriptHex: sellerScript },
      { sats: 115000, scriptHex: sellerScript },
      { sats: 10000, scriptHex: nodeScript },
      { sats: 330, scriptHex: sellerScript },
      { sats: 330, scriptHex: sellerScript },
      { sats: 12500, scriptHex: config.market.no_referrer_payout_script },
    ],
  };
  const result = validateMarketBuyPayment({ payload, tx, listing, config });
  assert.equal(result.valid, true, result.reason);
  assert.equal(Object.hasOwn(result, "grossSats"), false);
  const mismatchedGross = validateMarketBuyPayment({ payload, tx, listing, config, grossSats: 1n });
  assert.equal(mismatchedGross.valid, false);
  assert.equal(mismatchedGross.reason, "BUY declared gross does not match resolved lot prices");
});

test("BUY verifier rejects a 12,499-sat total and accepts the 12,500-sat boundary", () => {
  const sellerScript = `5120${"11".repeat(32)}`,
    nodeScript = `5120${"22".repeat(32)}`;
  const listing = {
    id: "ac".repeat(32),
    rulesVersion: 1,
    nodePayoutScriptHex: nodeScript,
    lots: [{ priceSats: 12_499, anchorScriptHex: sellerScript }],
  };
  const payload = {
    listingTxid: listing.id,
    lotIndexes: [0],
    rulesVersion: 1,
    referrerPk: "0",
    sellerOutputIndex: 0,
    noReferrerOutputIndex: 3,
    nodeFeeOutputIndex: 1,
    fixedNodeFeeOutputIndex: 1,
    anchorRefundOutputIndexes: [2],
    buyerPaidOutputIndexes: [0, 3, 1],
  };
  const tx = {
    outputs: [
      { sats: 11_500, scriptHex: sellerScript },
      { sats: 2_875, scriptHex: nodeScript },
      { sats: 330, scriptHex: sellerScript },
      { sats: 625, scriptHex: "51209e3da9e7034f292933c7d6f69d3fb2d11a6804675fe07b348fe73359f7818b60" },
    ],
  };
  const cfg = {
    market: {
      min_buy_total_sats: 12_500,
      seller_payout_bps: 9200,
      referrer_fee_bps: 500,
      node_fee_bps: 300,
      buyer_fixed_fee_sats: 2500,
      anchor_refund_sats_per_share: 330,
      dust_threshold_sats: 546,
      no_referrer_payout_script: "51209e3da9e7034f292933c7d6f69d3fb2d11a6804675fe07b348fe73359f7818b60",
    },
  };
  const rejected = validateMarketBuyPayment({
    payload,
    tx,
    listing,
    config: cfg,
  });
  assert.equal(rejected.valid, false);
  assert.match(rejected.reason, /buy_below_minimum_total/);
  listing.lots[0].priceSats = 12_500;
  tx.outputs[0].sats = 11_500;
  tx.outputs[1].sats = 2_875;
  const accepted = validateMarketBuyPayment({
    payload,
    tx,
    listing,
    config: cfg,
  });
  assert.equal(accepted.valid, true, accepted.reason);
});

test("multi-listing BUY pays each seller output and merges shared referral and node fees", () => {
  const multiConfig = {
    market: {
      seller_payout_bps: 9200,
      referrer_fee_bps: 500,
      node_fee_bps: 300,
      buyer_fixed_fee_sats: 2500,
      anchor_refund_sats_per_share: 330,
      dust_threshold_sats: 546,
    },
  };
  const scripts = ["11", "22", "33"].map((byte) => `5120${byte.repeat(32)}`);
  const listings = new Map(
    scripts.map((scriptHex, i) => {
      const id = `${i + 1}`.repeat(64);
      return [
        id,
        {
          id,
          rulesVersion: 1,
          nodePayoutId: "node-common",
          nodePayoutScriptHex: `5120${"55".repeat(32)}`,
          rulesVersion: 1,
          lots: [{ priceSats: 125000, anchorScriptHex: scriptHex }],
        },
      ];
    }),
  );
  const anchors = [...listings.values()].map((listing, i) => ({
    listingTxid: listing.id,
    lotIndex: 0,
    sellerOutputIndex: i,
    anchorRefundOutputIndex: i + 5,
    nodeFeeOutputIndex: 4,
  }));
  const payload = {
    anchors,
    referrerPk: "123",
    rulesVersion: 1,
    buyerPaidOutputIndexes: [0, 1, 2, 3, 4],
    referrerOutputIndex: 3,
    referrerScriptHex: "5120" + "44".repeat(32),
    nodeFeeOutputIndexes: [4],
    fixedNodeFeeOutputIndex: 4,
  };
  const tx = {
    outputs: [
      ...scripts.map((scriptHex) => ({ sats: 115000, scriptHex })),
      { sats: 18750, scriptHex: "5120" + "44".repeat(32) },
      { sats: 13750, scriptHex: "5120" + "55".repeat(32) },
      ...scripts.map((scriptHex) => ({ sats: 330, scriptHex })),
    ],
  };
  const accepted = validateMultiListingBuyPayment({
    payload,
    tx,
    listings,
    config: multiConfig,
    referralContext: {
      payerScriptHex: "0014" + "66".repeat(20),
      referrers: new Map([["123", { payoutScriptHex: payload.referrerScriptHex, eligible: true }]]),
    },
  });
  assert.equal(accepted.valid, true, accepted.reason);
  assert.equal(accepted.buyerPaidSats, 377500);
  assert.equal(accepted.lotCount, 3);

  const duplicatePaidIndex = validateMultiListingBuyPayment({
    payload: { ...payload, buyerPaidOutputIndexes: [0, 0, 1, 2, 3, 4] },
    tx,
    listings,
    config: multiConfig,
    referralContext: {
      payerScriptHex: "0014" + "66".repeat(20),
      referrers: new Map([["123", { payoutScriptHex: payload.referrerScriptHex, eligible: true }]]),
    },
  });
  assert.equal(duplicatePaidIndex.valid, false);
  assert.match(duplicatePaidIndex.reason, /payer output indexes contain a duplicate/);
  assert.equal(duplicatePaidIndex.buyerPaidSats, 377500);

  const shortSeller = structuredClone(tx);
  shortSeller.outputs[1].sats--;
  const rejected = validateMultiListingBuyPayment({
    payload,
    tx: shortSeller,
    listings,
    config: multiConfig,
    referralContext: {
      payerScriptHex: "0014" + "66".repeat(20),
      referrers: new Map([["123", { payoutScriptHex: payload.referrerScriptHex, eligible: true }]]),
    },
  });
  assert.equal(rejected.valid, false);
  assert.match(rejected.reason, /seller payout/i);

  const sharedRefund = structuredClone(payload);
  sharedRefund.anchors[1].anchorRefundOutputIndex = sharedRefund.anchors[0].anchorRefundOutputIndex;
  const sharedRefundResult = validateMultiListingBuyPayment({
    payload: sharedRefund,
    tx,
    listings,
    config: multiConfig,
    referralContext: {
      payerScriptHex: "0014" + "66".repeat(20),
      referrers: new Map([["123", { payoutScriptHex: payload.referrerScriptHex, eligible: true }]]),
    },
  });
  assert.equal(sharedRefundResult.valid, false);
  assert.match(sharedRefundResult.reason, /output index duplicates/i);

  const sharedReferralAndNode = structuredClone(payload);
  sharedReferralAndNode.nodeFeeOutputIndexes = [sharedReferralAndNode.referrerOutputIndex];
  sharedReferralAndNode.fixedNodeFeeOutputIndex = sharedReferralAndNode.referrerOutputIndex;
  for (const anchor of sharedReferralAndNode.anchors) {
    anchor.nodeFeeOutputIndex = sharedReferralAndNode.referrerOutputIndex;
  }
  const sharedPayoutResult = validateMultiListingBuyPayment({
    payload: sharedReferralAndNode,
    tx,
    listings,
    config: multiConfig,
    referralContext: {
      payerScriptHex: "0014" + "66".repeat(20),
      referrers: new Map([["123", { payoutScriptHex: payload.referrerScriptHex, eligible: true }]]),
    },
  });
  assert.equal(sharedPayoutResult.valid, false);
  assert.match(sharedPayoutResult.reason, /output index duplicates/i);
});

test("multi-listing no-referral BUY splits node and designated five-percent payout", () => {
  const noRefScript = `5120${"99".repeat(32)}`,
    sellerScript = `5120${"66".repeat(32)}`,
    nodeScript = `5120${"77".repeat(32)}`;
  const config = {
    market: {
      seller_payout_bps: 9200,
      referrer_fee_bps: 500,
      node_fee_bps: 300,
      buyer_fixed_fee_sats: 2500,
      anchor_refund_sats_per_share: 330,
      dust_threshold_sats: 546,
      no_referrer_payout_script: noRefScript,
    },
  };
  const ids = ["aa", "bb"].map((byte) => byte.repeat(32));
  const listings = new Map(
    ids.map((id, i) => [
      id,
      {
        id,
        nodePayoutScriptHex: nodeScript,
        rulesVersion: 1,
        lots: [{ priceSats: 125000, anchorScriptHex: sellerScript }],
      },
    ]),
  );
  const payload = {
    anchors: ids.map((listingTxid, i) => ({
      listingTxid,
      lotIndex: 0,
      sellerOutputIndex: i,
      nodeFeeOutputIndex: 3,
      anchorRefundOutputIndex: 4 + i,
    })),
    buyerPk: "123",
    buyerKeyIndex: "1",
    referrerPk: "0",
    rulesVersion: 1,
    buyerPaidOutputIndexes: [0, 1, 2, 3],
    referrerOutputIndex: null,
    noReferrerOutputIndex: 2,
    nodeFeeOutputIndexes: [3],
    fixedNodeFeeOutputIndex: 3,
  };
  const tx = {
    outputs: [
      { sats: 115000, scriptHex: sellerScript },
      { sats: 115000, scriptHex: sellerScript },
      { sats: 12500, scriptHex: noRefScript },
      { sats: 10000, scriptHex: nodeScript },
      { sats: 330, scriptHex: sellerScript },
      { sats: 330, scriptHex: sellerScript },
    ],
  };
  const result = validateMultiListingBuyPayment({
    payload,
    tx,
    listings,
    config,
  });
  assert.equal(result.valid, true, result.reason);
  assert.equal(result.nodeFeeSats, 10000);
  assert.equal(result.buyerPaidSats, 252500);
  const graceContext = {
    boundReferrerPk: "9",
    inclusionHeight: 243,
    payerScriptHex: "0014" + "66".repeat(20),
    referrers: new Map([["9", { eligible: true, registrationHeight: 100, payoutScriptHex: "5120" + "44".repeat(32) }]]),
  };
  const graceAccepted = validateMultiListingBuyPayment({
    payload,
    tx,
    listings,
    config,
    referralContext: graceContext,
  });
  assert.equal(graceAccepted.valid, true, graceAccepted.reason);
  const graceExpired = validateMultiListingBuyPayment({
    payload,
    tx,
    listings,
    config,
    referralContext: { ...graceContext, inclusionHeight: 244 },
  });
  assert.equal(graceExpired.valid, false);
  assert.match(graceExpired.reason, /after the 144-block registration grace period/);
  // A binding whose referrer is no longer eligible pays nobody: declaring that same referrer is accepted as a
  // no-referrer BUY, and declaring any other referrer is rejected.
  const unavailableContext = { ...graceContext, referrers: new Map() };
  const declaredUnavailable = validateMultiListingBuyPayment({
    payload: { ...payload, referrerPk: "9" },
    tx,
    listings,
    config,
    referralContext: unavailableContext,
  });
  assert.equal(declaredUnavailable.valid, true, declaredUnavailable.reason);
  assert.equal(declaredUnavailable.bindReferrerPk, null);
  const declaredOther = validateMultiListingBuyPayment({
    payload: { ...payload, referrerPk: "8" },
    tx,
    listings,
    config,
    referralContext: unavailableContext,
  });
  assert.equal(declaredOther.valid, false);
  assert.match(declaredOther.reason, /BUY referrer differs from the payer address binding/);
  const oldRule = validateMultiListingBuyPayment({
    payload: {
      ...payload,
      noReferrerOutputIndex: null,
      buyerPaidOutputIndexes: [0, 1, 3],
    },
    tx: {
      outputs: [tx.outputs[0], tx.outputs[1], tx.outputs[3], tx.outputs[4], tx.outputs[5]],
    },
    listings,
    config,
  });
  assert.equal(oldRule.valid, false);
});

test("BUY accepts fixed fee merged into the first same-node fee output", () => {
  const slimConfig = {
    market: {
      seller_payout_bps: 9200,
      referrer_fee_bps: 500,
      node_fee_bps: 300,
      buyer_fixed_fee_sats: 2500,
      anchor_refund_sats_per_share: 330,
      dust_threshold_sats: 546,
      no_referrer_payout_script: "51209e3da9e7034f292933c7d6f69d3fb2d11a6804675fe07b348fe73359f7818b60",
    },
  };
  const sellerScript = "5120" + "66".repeat(32);
  const nodeScript = "5120" + "77".repeat(32);
  const id = "88".repeat(32);
  const listings = new Map([
    [
      id,
      {
        id,
        nodePayoutScriptHex: nodeScript,
        rulesVersion: 1,
        lots: [
          { priceSats: 125000, anchorScriptHex: sellerScript },
          { priceSats: 125000, anchorScriptHex: sellerScript },
        ],
      },
    ],
  ]);
  const payload = {
    anchors: [0, 1].map((i) => ({
      listingTxid: id,
      lotIndex: i,
      sellerOutputIndex: i,
      nodeFeeOutputIndex: 2,
      anchorRefundOutputIndex: 3 + i,
    })),
    referrerPk: "0",
    rulesVersion: 1,
    noReferrerOutputIndex: 5,
    buyerPaidOutputIndexes: [0, 1, 5, 2],
    referrerOutputIndex: null,
    nodeFeeOutputIndexes: [2],
    fixedNodeFeeOutputIndex: 2,
  };
  const tx = {
    outputs: [
      { sats: 115000, scriptHex: sellerScript },
      { sats: 115000, scriptHex: sellerScript },
      { sats: 10000, scriptHex: nodeScript },
      { sats: 330, scriptHex: sellerScript },
      { sats: 330, scriptHex: sellerScript },
      { sats: 12500, scriptHex: slimConfig.market.no_referrer_payout_script },
    ],
  };
  const result = validateMultiListingBuyPayment({
    payload,
    tx,
    listings,
    config: slimConfig,
  });
  assert.equal(result.valid, true, result.reason);
  assert.equal(result.nodeFeeSats, 10000);
});

test("single-lot BUY merges fixed fee into node output and pays configured no-referrer share", () => {
  const slimConfig = {
    market: {
      seller_payout_bps: 9200,
      referrer_fee_bps: 500,
      node_fee_bps: 300,
      buyer_fixed_fee_sats: 2500,
      anchor_refund_sats_per_share: 330,
      dust_threshold_sats: 546,
      no_referrer_payout_script: `5120${"99".repeat(32)}`,
    },
  };
  const sellerScript = "5120" + "66".repeat(32),
    nodeScript = "5120" + "77".repeat(32);
  const listing = {
    id: "88".repeat(32),
    rulesVersion: 1,
    nodePayoutScriptHex: nodeScript,
    lots: [{ priceSats: 125000, anchorScriptHex: sellerScript }],
  };
  const payload = {
    listingTxid: listing.id,
    lotIndexes: [0],
    referrerPk: "0",
    rulesVersion: 1,
    sellerOutputIndex: 0,
    noReferrerOutputIndex: 1,
    nodeFeeOutputIndex: 2,
    fixedNodeFeeOutputIndex: 2,
    referrerOutputIndex: null,
    anchorRefundOutputIndexes: [3],
    buyerPaidOutputIndexes: [0, 1, 2],
  };
  const tx = {
    outputs: [
      { sats: 115000, scriptHex: sellerScript },
      { sats: 6250, scriptHex: slimConfig.market.no_referrer_payout_script },
      { sats: 6250, scriptHex: nodeScript },
      { sats: 330, scriptHex: sellerScript },
      { sats: 240, scriptHex: "51024e73" },
    ],
  };
  const result = validateMarketBuyPayment({
    payload,
    tx,
    listing,
    config: slimConfig,
  });
  assert.equal(result.valid, true, result.reason);
  assert.equal(result.nodeFeeSats, 6250);
  const oldRule = validateMarketBuyPayment({
    payload: {
      ...payload,
      noReferrerOutputIndex: null,
      buyerPaidOutputIndexes: [0, 2],
    },
    tx: {
      outputs: [tx.outputs[0], tx.outputs[2], tx.outputs[3], tx.outputs[4]],
    },
    listing,
    config: slimConfig,
  });
  assert.equal(oldRule.valid, false);
  assert.match(oldRule.reason, /no-referrer payout/i);
});

test("canonical BUY body v3 omits public recognition encryption and round-trips its one-time key", () => {
  const txid = "99".repeat(32);
  const payload = createMultiListingBuyPayload({
    anchors: [0, 1].map((i) => ({
      listingTxid: txid,
      lotIndex: i,
      sellerOutputIndex: i,
      nodeFeeOutputIndex: 2,
      anchorRefundOutputIndex: 3 + i,
    })),
    outputs: Array.from({ length: 5 }, (_, i) => ({
      sats: 330 + i,
      scriptHex: "0014" + "aa".repeat(20),
    })),
    buyerPk: "789",
    buyerKeyIndex: "7",
    referrerPk: "0",
    buyerPaidOutputIndexes: [0, 1, 2],
    nodeFeeOutputIndexes: [2],
    fixedNodeFeeOutputIndex: 2,
  });
  const decoded = decodeMarketPayload(payload.payload);
  assert.equal(decoded.encodingVersion, 3);
  assert.equal(decoded.buyerPk, "789");
  assert.equal(decoded.buyerKeyIndex, "7");
  assert.equal("buyerViewPkHex" in decoded, false);
  assert.equal("buyerRecognitionCiphertextHex" in decoded, false);
});

test("the registration grace rule treats a missing referrer record as unregistered", async () => {
  const { validateBoundReferrerGrace } = await import("../../packages/zsat-core/src/rules/referral-grace.mjs");
  const unregistered = { boundReferrerPk: "9", hasReferrer: false, inclusionHeight: 500 };
  assert.equal(validateBoundReferrerGrace({ ...unregistered, referrer: undefined }), undefined);
  assert.equal(validateBoundReferrerGrace({ ...unregistered, referrer: null }), undefined);
  assert.throws(
    () => validateBoundReferrerGrace({ ...unregistered, referrer: { registrationHeight: 100 } }),
    /BUY omits the payer address bound referrer after the 144-block registration grace period/,
  );
});

test("R3: BUYs may pay the previous payout script for 144 blocks after a change, then only the new one", async () => {
  const { validateReferralBinding } = await import("../../packages/zsat-core/src/rules/market-buy-verifier.mjs");
  const oldScript = `0014${"aa".repeat(20)}`;
  const newScript = `0014${"bb".repeat(20)}`;
  const referralContext = (inclusionHeight) => ({
    inclusionHeight,
    payerScriptHex: `0014${"66".repeat(20)}`,
    referrers: new Map([
      [
        "9",
        {
          eligible: true,
          registrationHeight: 10,
          payoutScriptHex: newScript,
          previousPayoutScriptHex: oldScript,
          changedAtHeight: 100,
        },
      ],
    ]),
  });
  const buy = (referrerScriptHex, inclusionHeight) =>
    validateReferralBinding({
      payload: { referrerPk: "9", referrerScriptHex, buyerPk: "123" },
      referralContext: referralContext(inclusionHeight),
    });
  // Single- and multi-lot BUYs both decide the payout script here (validateReferralPayment).
  for (const height of [100, 243]) {
    assert.equal(buy(oldScript, height).payoutScriptHex, oldScript, `old script at ${height}`);
    assert.equal(buy(newScript, height).payoutScriptHex, newScript, `new script at ${height}`);
  }
  assert.throws(() => buy(oldScript, 244), /BUY referrer script differs from the registered payout script/);
  assert.equal(buy(newScript, 244).payoutScriptHex, newScript);
  assert.throws(() => buy(`0014${"cc".repeat(20)}`, 120), /differs from the registered payout script/);
  assert.equal(buy(newScript, 245).payoutScriptHex, newScript);
  // Paying the old script from the old script during the grace period is still a self-referral.
  const selfBuy = () =>
    validateReferralBinding({
      payload: { referrerPk: "9", referrerScriptHex: oldScript, buyerPk: "123" },
      referralContext: { ...referralContext(120), payerScriptHex: oldScript },
    });
  assert.throws(selfBuy, /BUY self-referral is not allowed/);

  const { referrerPayoutChangeRejection } = await import("../../packages/zsat-core/src/rules/referral-grace.mjs");
  assert.equal(
    referrerPayoutChangeRejection({ payoutScriptHex: newScript }, 500),
    "CLAIM referrer entry has no registration height to count from",
  );
  assert.equal(referrerPayoutChangeRejection({ payoutScriptHex: newScript, registrationHeight: 356 }, 500), null);
});

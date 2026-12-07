import test from "node:test";
import assert from "node:assert/strict";
import { replayMarketBlocksForTesting } from "./helpers/market-replay-testing.mjs";
import { BUY_RHO_DOMAIN } from "../../packages/zsat-core/src/params/consensus.mjs";
import { createListingPayload, createBuyPayload } from "../src/market-payload.mjs";
import { createRefundRecognition } from "../src/market-settlement.mjs";
import { computeNoteTreeRoot } from "../src/note-tree.mjs";
import { rollbackMarketBlocksForTesting, createMarketChainStateForTesting } from "./helpers/market-replay-testing.mjs";
import { withSyntheticPayloadCarriers } from "./helpers/payload-carrier-fixture.mjs";
import { registerMarketListing } from "../../packages/zsat-core/src/state/market-ledger.mjs";
import { MINT_STAGE_SHARES, MINT_TOTAL_SHARES } from "../../packages/zsat-core/src/params/consensus.mjs";

const config = {
  mint: {},
  market: {
    anchor_refund_sats_per_share: 330,
    opening_price_fallback_unit_price: 10,
    opening_price_policy: "last_minted_stage_unit_price",
    refund_rho_domain: "6508617716810206805",
    buy_rho_domain: String(BUY_RHO_DOMAIN),
  },
};
const scriptHex = "0014" + "ab".repeat(20);
const out = (sats) => ({ sats, scriptHex });

test("market opening price follows the last minted stage and falls back only when nothing was minted", async () => {
  const cases = [
    { mintedShares: 0, expectedPrice: 10 },
    { mintedShares: 1, expectedPrice: 10 },
    { mintedShares: 9 * MINT_STAGE_SHARES + 1, expectedPrice: 19 },
    { mintedShares: MINT_TOTAL_SHARES, expectedPrice: 40 },
  ];
  for (const { mintedShares, expectedPrice } of cases) {
    const replay = await replayMarketBlocksForTesting({
      blocks: [{ height: 0, transactions: [] }],
      config,
      initialMintedShares: mintedShares,
    });
    assert.equal(replay.state.marketPrice.currentPrice, expectedPrice, `minted shares: ${mintedShares}`);
  }
});

async function openedMarketLedger() {
  const initial = await replayMarketBlocksForTesting({
    blocks: [],
    config,
    initialMintedAtomic: 10n ** 18n,
    initialCirculatingAtomic: 10n ** 18n,
  });
  initial.ledger.currentPrice = 120;
  initial.ledger.resetHeight = 0;
  initial.ledger.priceHistory = [{ height: 0, price: 120 }];
  initial.ledger.priceEvents = [];
  return initial.ledger;
}

async function listing(txid, price) {
  const seller = await createRefundRecognition({
    spendSecret: price === 110 ? "111" : "222",
    seedHex: (price === 110 ? "11" : "22").repeat(32),
    viewKeyIndex: 1,
  });
  const outputs = [out(330)];
  const payload = createListingPayload({
    shareTableAtomic: ["100000000000000"],
    sharePricesSats: [price],
    currentPrice: 120,
    refHeight: 0,
    outputs,
    sellerRefundPk: seller.sellerRefundPk,
    sellerRefundViewPkHex: seller.sellerRefundViewPkHex,
    sellerRecognitionCiphertextHex: seller.ciphertextHex,
    noteRoot: await computeNoteTreeRoot([]),
  });
  return { txid, outputs, payload };
}

test("confirmed low-price sales lower current price by one tick at the next six-block evaluation", async () => {
  const listed = await listing("11".repeat(32), 110);
  const buy = createBuyPayload({
    anchors: [
      {
        listingTxid: listed.txid,
        lotIndex: 0,
        sellerOutputIndex: 0,
        nodeFeeOutputIndex: 1,
        anchorRefundOutputIndex: 2,
      },
    ],
    outputs: [out(1)],
    buyerPk: "333",
    buyerKeyIndex: "0",
    referrerPk: "0",
    buyerPaidOutputIndexes: [0],
    nodeFeeOutputIndexes: [1],
    fixedNodeFeeOutputIndex: 1,
  });
  const blocks = Array.from({ length: 6 }, (_, i) => ({
    height: i + 1,
    transactions: [],
  }));
  blocks[0].transactions.push({
    txid: listed.txid,
    inputs: [],
    outputs: listed.outputs,
    marketPayloadHex: listed.payload.payloadHex,
  });
  blocks[1].transactions.push({
    txid: "55".repeat(32),
    inputs: [{ txid: listed.txid, vout: 0 }],
    outputs: [out(1)],
    marketPayloadHex: buy.payloadHex,
  });
  const result = await replayMarketBlocksForTesting({
    blocks,
    config,
    initialLedger: await openedMarketLedger(),
    initialMintedAtomic: 10n ** 18n,
    initialCirculatingAtomic: 10n ** 18n,
    verifyListing: async () => ({ valid: true }),
    verifyMultiBuy: async () => ({ valid: true, buyerPaidSats: 1 }),
  });
  assert.equal(result.state.marketPrice.currentPrice, 120);
  assert.equal(result.ledger.burnedAtomic, BigInt(listed.payload.sellerBurnAtomic));
  assert.equal(result.ledger.circulatingAtomic, 10n ** 18n - BigInt(listed.payload.sellerBurnAtomic));
  assert.deepEqual(result.state.marketPrice.priceEvents, []);
});

test("price evaluation requires three sales and uses transaction-value weighted median", async () => {
  async function evaluate(sales) {
    const initialLedger = await openedMarketLedger();
    initialLedger.roundSales = sales.map((sale, txIndex) => ({
      height: 1,
      txIndex: sale.txIndex ?? txIndex,
      listingId: String(txIndex + 1).padStart(64, "0"),
      lotIndex: 0,
      unitPriceSats: sale.price,
      amountSats: String(sale.amountSats ?? sale.weight * 12_500),
    }));
    const result = await replayMarketBlocksForTesting({
      blocks: Array.from({ length: 6 }, (_, index) => ({
        height: index + 1,
        transactions: [],
      })),
      config,
      initialLedger,
      initialMintedAtomic: 10n ** 18n,
      initialCirculatingAtomic: 10n ** 18n,
    });
    return result.state.marketPrice;
  }

  assert.equal((await evaluate([])).currentPrice, 120);
  assert.equal(
    (
      await evaluate([
        { price: 80, weight: 1 },
        { price: 80, weight: 1 },
      ])
    ).currentPrice,
    120,
  );
  assert.equal(
    (
      await evaluate([
        { price: 80, amountSats: 6_500, txIndex: 0 },
        { price: 80, amountSats: 6_500, txIndex: 0 },
        { price: 80, amountSats: 12_500, txIndex: 1 },
        { price: 80, amountSats: 12_500, txIndex: 2 },
      ])
    ).currentPrice,
    110,
  );
  const weighted = await evaluate([
    { price: 100, weight: 1 },
    { price: 80, weight: 9 },
    { price: 130, weight: 1 },
  ]);
  assert.equal(weighted.currentPrice, 110);
  assert.deepEqual(weighted.priceEvents.at(-1), {
    height: 6,
    from: 120,
    to: 110,
    trigger: "burned_low_price_sales",
  });
  const tied = await evaluate([
    { price: 119, weight: 1 },
    { price: 121, weight: 1 },
    { price: 119, weight: 1 },
    { price: 121, weight: 1 },
  ]);
  assert.equal(tied.currentPrice, 120);
  const equalLowSales = await evaluate([
    { price: 80, weight: 1 },
    { price: 80, weight: 1 },
    { price: 80, weight: 1 },
    { price: 80, weight: 1 },
  ]);
  assert.equal(equalLowSales.currentPrice, 110);
  const rateLimitedLedger = await openedMarketLedger();
  rateLimitedLedger.priceDownshifts = Array.from({ length: 6 }, (_, index) => ({
    height: (index + 1) * 6,
    ticks: 1,
  }));
  rateLimitedLedger.roundSales = [0, 1, 2].map((txIndex) => ({
    height: 1,
    txIndex,
    listingId: String(txIndex + 10).padStart(64, "0"),
    lotIndex: 0,
    unitPriceSats: 80,
    amountSats: "12500",
  }));
  const rateLimitedSale = await replayMarketBlocksForTesting({
    blocks: [{ height: 42, transactions: [] }],
    config,
    initialLedger: rateLimitedLedger,
    initialMintedAtomic: 10n ** 18n,
    initialCirculatingAtomic: 10n ** 18n,
  });
  assert.equal(rateLimitedSale.state.marketPrice.currentPrice, 120);
  assert.deepEqual(rateLimitedSale.state.marketPrice.priceEvents.at(-1), {
    height: 42,
    from: 120,
    to: 120,
    trigger: "burned_low_price_sales",
    rateLimited: true,
  });
  assert.equal(
    (
      await evaluate([
        { price: 80, weight: 1 },
        { price: 80, weight: 1 },
        { price: 80, amountSats: 12_499 },
      ])
    ).currentPrice,
    120,
  );
  const malformedRoundSales = [
    { height: 1, unitPriceSats: 80, listingId: "legacy", lotIndex: 0 },
    { height: 1, txIndex: 0, unitPriceSats: 80, listingId: "x", lotIndex: 0, amountSats: "0" },
    { height: 1, txIndex: 0, unitPriceSats: 80, listingId: "x", lotIndex: 0, amountSats: 12_500 },
  ];
  for (const sale of malformedRoundSales) {
    const checkpoint = await openedMarketLedger();
    checkpoint.roundSales = [sale];
    // Height 1 is not a price-evaluation height: the record is rejected when the checkpoint loads.
    await assert.rejects(
      replayMarketBlocksForTesting({
        blocks: [{ height: 1, transactions: [] }],
        config,
        initialLedger: checkpoint,
        initialMintedAtomic: 10n ** 18n,
        initialCirculatingAtomic: 10n ** 18n,
      }),
      /roundSales checkpoint record is malformed/,
    );
  }
});

test("sale and timeout evaluations share the six-tick window limit", async () => {
  const initialLedger = await openedMarketLedger();
  initialLedger.priceDownshifts = Array.from({ length: 5 }, (_, index) => ({ height: index + 1, ticks: 1 }));
  initialLedger.roundSales = Array.from({ length: 3 }, (_, txIndex) => ({
    height: 1,
    txIndex,
    listingId: String(txIndex + 1).padStart(64, "0"),
    lotIndex: 0,
    unitPriceSats: 80,
    amountSats: "12500",
  }));
  registerMarketListing(initialLedger, {
    listingTxid: "88".repeat(32),
    lots: [
      {
        valueAtomic: "1000000000000000",
        unitPriceSats: 110,
        anchorOutpoint: { txid: "88".repeat(32), vout: 0 },
      },
    ],
    sellerRefundPk: "1",
    sellerRefundViewPkHex: "11".repeat(32),
    sellerRecognitionCiphertextHex: "11".repeat(176),
  });
  const result = await replayMarketBlocksForTesting({
    blocks: Array.from({ length: 37 }, (_, index) => ({ height: index + 6, transactions: [] })),
    config,
    initialLedger,
    initialMintedAtomic: 10n ** 18n,
    initialCirculatingAtomic: 10n ** 18n,
  });
  assert.equal(result.state.marketPrice.currentPrice, 110);
  assert.deepEqual(result.state.marketPrice.priceEvents, [
    { height: 6, from: 120, to: 110, trigger: "burned_low_price_sales" },
    {
      height: 42,
      from: 110,
      to: 110,
      trigger: "36_block_no_buyer_timeout",
      rateLimited: true,
    },
  ]);
  assert.deepEqual(result.ledger.priceDownshifts, [
    { height: 1, ticks: 1 },
    { height: 2, ticks: 1 },
    { height: 3, ticks: 1 },
    { height: 4, ticks: 1 },
    { height: 5, ticks: 1 },
    { height: 6, ticks: 1 },
  ]);
  assert.equal(result.state.marketPrice.resetHeight, 6);
  const delayedTimeout = await replayMarketBlocksForTesting({
    blocks: Array.from({ length: 145 }, (_, index) => ({ height: index + 6, transactions: [] })),
    config,
    initialLedger,
    initialMintedAtomic: 10n ** 18n,
    initialCirculatingAtomic: 10n ** 18n,
  });
  assert.deepEqual(
    delayedTimeout.state.marketPrice.priceEvents.filter((event) => event.rateLimited).map((event) => event.height),
    Array.from({ length: 18 }, (_, index) => 42 + index * 6),
  );
  assert.deepEqual(delayedTimeout.state.marketPrice.priceEvents.at(-1), {
    height: 150,
    from: 110,
    to: 100,
    trigger: "36_block_no_buyer_timeout",
  });
  assert.equal(delayedTimeout.state.marketPrice.resetHeight, 150);
});

test("higher-price sale cannot raise price while any current-price lot remains open", async () => {
  const base = await listing("11".repeat(32), 120),
    high = await listing("22".repeat(32), 130);
  const buy = createBuyPayload({
    anchors: [
      {
        listingTxid: high.txid,
        lotIndex: 0,
        sellerOutputIndex: 0,
        nodeFeeOutputIndex: 1,
        anchorRefundOutputIndex: 2,
      },
    ],
    outputs: [out(1)],
    buyerPk: "333",
    buyerKeyIndex: "0",
    referrerPk: "0",
    buyerPaidOutputIndexes: [0],
    nodeFeeOutputIndexes: [1],
    fixedNodeFeeOutputIndex: 1,
  });
  const blocks = Array.from({ length: 6 }, (_, i) => ({
    height: i + 1,
    transactions: [],
  }));
  blocks[0].transactions.push(
    ...[base, high].map((x) => ({
      txid: x.txid,
      inputs: [],
      outputs: x.outputs,
      marketPayloadHex: x.payload.payloadHex,
    })),
  );
  blocks[1].transactions.push({
    txid: "55".repeat(32),
    inputs: [{ txid: high.txid, vout: 0 }],
    outputs: [out(1)],
    marketPayloadHex: buy.payloadHex,
  });
  const result = await replayMarketBlocksForTesting({
    blocks,
    config,
    initialLedger: await openedMarketLedger(),
    initialMintedAtomic: 10n ** 18n,
    initialCirculatingAtomic: 10n ** 18n,
    verifyListing: async () => ({ valid: true }),
    verifyMultiBuy: async () => ({ valid: true, buyerPaidSats: 1 }),
  });
  assert.equal(result.state.marketPrice.currentPrice, 120);
  assert.equal(
    result.state.marketPrice.priceEvents.some(
      (event) => event.trigger === "current_price_lots_bought_out_with_higher_sale",
    ),
    false,
  );
});

test("price limiter rollback restores the boundary and replays a different branch", async () => {
  const seller = await createRefundRecognition({
    spendSecret: "444",
    seedHex: "44".repeat(32),
    viewKeyIndex: 1,
  });
  const txid = "66".repeat(32),
    outputs = [out(330), out(330)];
  const listingPayload = createListingPayload({
    shareTableAtomic: ["100000000000000", "100000000000000"],
    sharePricesSats: [120, 120],
    currentPrice: 120,
    refHeight: 0,
    outputs,
    sellerRefundPk: seller.sellerRefundPk,
    sellerRefundViewPkHex: seller.sellerRefundViewPkHex,
    sellerRecognitionCiphertextHex: seller.ciphertextHex,
    noteRoot: await computeNoteTreeRoot([]),
  });
  const buy = createBuyPayload({
    anchors: [
      {
        listingTxid: txid,
        lotIndex: 0,
        sellerOutputIndex: 0,
        nodeFeeOutputIndex: 1,
        anchorRefundOutputIndex: 2,
      },
    ],
    outputs: [out(1)],
    buyerPk: "555",
    buyerKeyIndex: "0",
    referrerPk: "0",
    buyerPaidOutputIndexes: [0],
    nodeFeeOutputIndexes: [1],
    fixedNodeFeeOutputIndex: 1,
  });
  const blocks = Array.from({ length: 72 }, (_, i) => ({
    height: i + 1,
    transactions: [],
  }));
  blocks[0].transactions.push({
    txid,
    inputs: [],
    outputs,
    marketPayloadHex: listingPayload.payloadHex,
  });
  blocks[34].transactions.push({
    txid: "77".repeat(32),
    inputs: [{ txid, vout: 0 }],
    outputs: [out(1)],
    marketPayloadHex: buy.payloadHex,
  });
  const replayThrough = async (lastHeight) =>
    replayMarketBlocksForTesting({
      blocks: blocks.filter((block) => block.height <= lastHeight),
      config,
      initialLedger: await openedMarketLedger(),
      initialMintedAtomic: 10n ** 18n,
      initialCirculatingAtomic: 10n ** 18n,
      verifyListing: async () => ({ valid: true }),
      verifyMultiBuy: async () => ({ valid: true, buyerPaidSats: 1 }),
    });
  const atHeight36 = await replayThrough(36);
  const result = await replayThrough(72);
  // The buy at height 35 resets the timer, so the price has not stepped down by height 36.
  assert.equal(atHeight36.state.marketPrice.currentPrice, 120);
  assert.equal(
    result.stateRoots.find((point) => point.height === 36).stateRoot,
    "d33e37bb4a1bad1ec2d888651936a3c97d3101916719d297b77ef9391b0a4b81",
  );
  assert.equal(result.state.marketPrice.resetHeight, 72);
  assert.equal(result.state.marketPrice.currentPrice, 110);
  assert.equal(result.state.marketPrice.priceEvents.at(-1).trigger, "36_block_no_buyer_timeout");
  assert.deepEqual(result.ledger.priceDownshifts, [{ height: 72, ticks: 1 }]);
  const rolledBack = await rollbackMarketBlocksForTesting({
    blocks,
    rollbackToHeight: 34,
    config,
    initialLedger: result.ledger,
    initialNodeLedger: result.nodeLedger,
  });
  assert.deepEqual(rolledBack.ledger.priceDownshifts, []);
  assert.equal(rolledBack.stateRoot, result.stateRoots.find((point) => point.height === 34).stateRoot);
  const forkBlocks = blocks.map((block) => ({ ...block, transactions: [...block.transactions] }));
  forkBlocks[34].transactions = [];
  const forkTail = forkBlocks.filter((block) => block.height > 34);
  const forkReplay = await replayMarketBlocksForTesting({
    blocks: forkTail,
    config,
    initialLedger: rolledBack.ledger,
    initialNodeLedger: rolledBack.nodeLedger,
    initialMintedAtomic: 10n ** 18n,
    initialCirculatingAtomic: 10n ** 18n,
    verifyListing: async () => ({ valid: true }),
    verifyMultiBuy: async () => ({ valid: true, buyerPaidSats: 1 }),
  });
  const freshForkReplay = await replayMarketBlocksForTesting({
    blocks: forkBlocks,
    config,
    initialLedger: await openedMarketLedger(),
    initialMintedAtomic: 10n ** 18n,
    initialCirculatingAtomic: 10n ** 18n,
    verifyListing: async () => ({ valid: true }),
    verifyMultiBuy: async () => ({ valid: true, buyerPaidSats: 1 }),
  });
  assert.equal(forkReplay.state.marketPrice.currentPrice, 110);
  assert.deepEqual(forkReplay.ledger.priceDownshifts, [{ height: 42, ticks: 1 }]);
  assert.equal(forkReplay.stateRoot, freshForkReplay.stateRoot);
  assert.equal(forkReplay.state.marketPrice.currentPrice, freshForkReplay.state.marketPrice.currentPrice);
  assert.deepEqual(forkReplay.ledger.priceDownshifts, freshForkReplay.ledger.priceDownshifts);
  assert.notEqual(forkReplay.stateRoot, result.stateRoot);
});

test("a replay of no blocks builds its views at the restored height, above an earlier price downshift", async () => {
  // Regression: rollback, checkpoint construction, chain-state rollback and failed-block restore replay no block, and
  // used to build the price view at height 0, which rejects the downshift record at 42 ("record above height 0").
  const seller = await createRefundRecognition({ spendSecret: "444", seedHex: "44".repeat(32), viewKeyIndex: 1 });
  const listingTxid = "66".repeat(32);
  const outputs = [out(330), out(330)];
  const listingPayload = createListingPayload({
    shareTableAtomic: ["100000000000000", "100000000000000"],
    sharePricesSats: [120, 120],
    currentPrice: 120,
    refHeight: 0,
    outputs,
    sellerRefundPk: seller.sellerRefundPk,
    sellerRefundViewPkHex: seller.sellerRefundViewPkHex,
    sellerRecognitionCiphertextHex: seller.ciphertextHex,
    noteRoot: await computeNoteTreeRoot([]),
  });
  const blocks = Array.from({ length: 80 }, (_, i) => ({ height: i + 1, transactions: [] }));
  blocks[0].transactions.push({ txid: listingTxid, inputs: [], outputs, marketPayloadHex: listingPayload.payloadHex });
  const replayOptions = {
    config,
    initialMintedAtomic: 10n ** 18n,
    initialCirculatingAtomic: 10n ** 18n,
    verifyListing: async () => ({ valid: true }),
    verifyMultiBuy: async () => ({ valid: true, buyerPaidSats: 1 }),
  };
  const full = await replayMarketBlocksForTesting({
    ...replayOptions,
    blocks,
    initialLedger: await openedMarketLedger(),
  });
  assert.deepEqual(full.ledger.priceDownshifts, [{ height: 42, ticks: 1 }]);
  const rootAt = (height) => full.stateRoots.find((point) => point.height === height).stateRoot;

  // 1. Checkpoint rollback to 75, above the downshift at 42.
  const rolledBack = await rollbackMarketBlocksForTesting({
    ...replayOptions,
    blocks,
    rollbackToHeight: 75,
    initialLedger: full.ledger,
    initialNodeLedger: full.nodeLedger,
  });
  assert.equal(rolledBack.stateRoot, rootAt(75));
  assert.equal(rolledBack.marketPriceView.priceDownTicksRemaining, 5);

  // 2. Chain state built from the height-80 checkpoint.
  const chainState = await createMarketChainStateForTesting({
    ...replayOptions,
    initialLedger: full.ledger,
    initialNodeLedger: full.nodeLedger,
  });
  assert.equal(chainState.stateRoot, rootAt(80));

  // 3. Chain-state rollback to 75.
  await chainState.rollbackTo(75);
  assert.equal(chainState.stateRoot, rootAt(75));

  // 4. A block that fails partway (a LIST without a header hash) is undone back to the height-75 root.
  const [failingBlock] = withSyntheticPayloadCarriers([
    {
      height: 76,
      blockHash: undefined,
      block_hash: null,
      transactions: [{ txid: "88".repeat(32), inputs: [], outputs, marketPayloadHex: listingPayload.payloadHex }],
    },
  ]);
  await assert.rejects(chainState.apply(failingBlock), /CHAIN_SYNC_ERROR/);
  assert.equal(chainState.unusableReason, undefined);
  assert.equal(chainState.stateRoot, rootAt(75));
  await chainState.apply(blocks[75]);
  assert.equal(chainState.stateRoot, rootAt(76));
});

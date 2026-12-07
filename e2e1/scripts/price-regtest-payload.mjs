import { readFile, writeFile } from "node:fs/promises";
import { createListingPayload, createBuyPayload } from "../src/market-payload.mjs";
import { computeNoteTreeRoot } from "../src/note-tree.mjs";
import { quoteMarketBuy } from "../src/market-policy.mjs";

const [requestPath, outputPath] = process.argv.slice(2);
if (!requestPath || !outputPath) throw new Error("usage: price-regtest-payload.mjs <request.json> <output.json>");
const request = JSON.parse(await readFile(requestPath, "utf8"));
const config = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));
const p2a = config.mint.p2a_marker_script;
const opTrue = p2a;
let payload, outputs;
if (request.kind === "LIST") {
  const salt = Number(request.salt ?? 0);
  const viewByte = ((salt % 250) + 1).toString(16).padStart(2, "0");
  outputs = [
    { sats: config.market.anchor_refund_sats_per_share, scriptHex: p2a },
    { sats: config.mint.p2a_marker_sats, scriptHex: p2a },
    { sats: 499_998_430, scriptHex: opTrue },
  ];
  payload = createListingPayload({
    shareTableAtomic: ["100000000000000"],
    sharePricesSats: [request.unitPriceSats],
    anchorOutputIndexes: [0],
    outputs,
    sellerRefundPk: String(salt + 1),
    sellerRefundViewPkHex: viewByte.repeat(32),
    sellerRecognitionCiphertextHex: viewByte.repeat(176),
    refHeight: request.refHeight,
    currentPrice: request.currentPrice,
    minLotPriceSats: config.market.min_lot_price_sats,
    noteRoot: request.noteRoot ?? (await computeNoteTreeRoot([])),
    rulesVersion: 1,
  });
} else if (request.kind === "BUY") {
  const grossSats = request.unitPriceSats * 1_000;
  const quote = quoteMarketBuy({
    grossSats,
    k: 1,
    hasReferrer: false,
    rules: {
      sellerPayoutBps: config.market.seller_payout_bps,
      referrerFeeBps: config.market.referrer_fee_bps,
      nodeFeeBps: config.market.node_fee_bps,
      fixedNodeFeeSats: config.market.buyer_fixed_fee_sats,
      anchorRefundSats: config.market.anchor_refund_sats_per_share,
      dustThresholdSats: config.market.dust_threshold_sats,
      version: 1,
    },
  });
  outputs = [
    { sats: quote.sellerSats, scriptHex: p2a },
    { sats: config.market.anchor_refund_sats_per_share, scriptHex: p2a },
    { sats: quote.nodeSats + quote.fixedNodeFeeSats, scriptHex: config.market.node_fee_script_hex ?? opTrue },
    { sats: config.mint.p2a_marker_sats, scriptHex: p2a },
    { sats: 499_896_260 + (100 - request.unitPriceSats) * 1_000, scriptHex: opTrue },
  ];
  payload = createBuyPayload({
    anchors: [
      {
        listingTxid: request.listingTxid,
        lotIndex: 0,
        sellerOutputIndex: 0,
        nodeFeeOutputIndex: 2,
        anchorRefundOutputIndex: 1,
      },
    ],
    outputs,
    buyerPk: "123",
    buyerKeyIndex: "0",
    referrerPk: "0",
    rulesVersion: 1,
    buyerPaidOutputIndexes: [0, 2],
    nodeFeeOutputIndexes: [2],
    referrerOutputIndex: null,
    fixedNodeFeeOutputIndex: 2,
  });
} else throw new TypeError("kind must be LIST or BUY");
await writeFile(outputPath, JSON.stringify({ payloadHex: payload.payloadHex, outputs, payload }, null, 2) + "\n");

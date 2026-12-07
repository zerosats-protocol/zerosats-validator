import { readFile } from "node:fs/promises";
import { scanBuyerNoteFromSeed, scanRefundNote } from "../src/market-settlement.mjs";
import config from "../config.json" with { type: "json" };

const [kind, listingPath, listingKeysPath, spendingTxid, lotIndexText, commitment, buyerPayloadPath] =
  process.argv.slice(2);
if (
  !["BUY", "REFUND"].includes(kind) ||
  !listingPath ||
  !listingKeysPath ||
  !spendingTxid ||
  lotIndexText === undefined ||
  !commitment
) {
  throw new Error(
    "usage: scan-stage-e7-market-note.mjs <BUY|REFUND> <listing.json> <listing.keys.json> <spending-txid> <lot-index> <commitment> [buyer-payload.json]",
  );
}
const [listing, listingKeys] = await Promise.all(
  [listingPath, listingKeysPath].map(async (path) => JSON.parse(await readFile(path, "utf8"))),
);
const lotIndex = Number(lotIndexText);
let result;
if (kind === "REFUND") {
  result = await scanRefundNote({
    listing: {
      sellerRefundPk: listing.sellerRefundPk,
      sellerRefundViewPkHex: listing.sellerRefundViewPkHex,
      sellerRecognitionCiphertextHex: listing.sellerRecognitionCiphertextHex,
      lots: listing.shareTableAtomic.map((valueAtomic) => ({ valueAtomic })),
    },
    terms: listingKeys.sellerRefundTerms,
    lotIndex,
    spendingTxid,
    commitment,
    config,
  });
} else {
  if (!buyerPayloadPath) throw new Error("BUY scanning requires buyer payload metadata");
  const buyer = JSON.parse(await readFile(buyerPayloadPath, "utf8"));
  if (!buyer.buyerKeys.seedHex || buyer.buyerKeyIndex === undefined)
    throw new TypeError("canonical BUY recovery requires the wallet seed and buyerKeyIndex");
  result = await scanBuyerNoteFromSeed({
    seedHex: buyer.buyerKeys.seedHex,
    buyerKeyIndex: buyer.buyerKeyIndex,
    buyerPk: buyer.buyerPk,
    listingTxid: buyer.anchors?.[0]?.listingTxid,
    lotIndex,
    spendingTxid,
    valueAtomic: listing.shareTableAtomic[lotIndex],
    commitment,
    config,
  });
}
process.stdout.write(JSON.stringify(result));
if (!result.ok) process.exitCode = 1;

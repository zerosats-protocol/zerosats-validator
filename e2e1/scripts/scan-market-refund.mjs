import { readFile } from "node:fs/promises";
import { scanRefundNote } from "../src/market-settlement.mjs";

const [metadataPath, spendingTxid, lotIndexText, commitment] = process.argv.slice(2);
if (!metadataPath || !spendingTxid || lotIndexText === undefined || !commitment)
  throw new Error("usage: scan-market-refund.mjs <list-metadata.json> <spending-txid> <lot-index> <commitment>");
const metadata = JSON.parse(await readFile(metadataPath, "utf8"));
const config = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));
const listing = {
  sellerRefundPk: metadata.sellerRefundPk,
  sellerRefundViewPkHex: metadata.sellerRefundViewPkHex,
  sellerRecognitionCiphertextHex: metadata.sellerRecognitionCiphertextHex,
  lots: metadata.shareTableAtomic.map((valueAtomic) => ({ valueAtomic })),
};
const result = await scanRefundNote({
  listing,
  terms: metadata.sellerRefundTerms,
  lotIndex: Number(lotIndexText),
  spendingTxid,
  commitment,
  config,
});
process.stdout.write(JSON.stringify(result));
if (!result.ok) process.exitCode = 1;

import { readFile, writeFile } from "node:fs/promises";
import { createRefundRecognition } from "../src/market-settlement.mjs";
import { createListingPayload } from "../src/market-payload.mjs";
import { ATOMIC_PER_SHARE } from "../../packages/zsat-core/src/params/consensus.mjs";

const [requestPath, outputPath] = process.argv.slice(2);
if (!requestPath || !outputPath)
  throw new Error("usage: create-unproved-list-payload.mjs <request.json> <output.json>");
const request = JSON.parse(await readFile(requestPath, "utf8"));
const seller = await createRefundRecognition({ seedHex: "08e2c1".padEnd(64, "0"), viewKeyIndex: 2 });
const payload = createListingPayload({
  shareTableAtomic: [ATOMIC_PER_SHARE.toString()],
  sharePricesSats: [125000],
  currentPrice: request.currentPrice,
  anchorOutputIndexes: [0],
  outputs: request.outputs,
  sellerRefundPk: seller.sellerRefundPk,
  sellerRefundViewPkHex: seller.sellerRefundViewPkHex,
  sellerRecognitionCiphertextHex: seller.ciphertextHex,
  rulesVersion: 1,
  listingHeight: request.listingHeight,
  noteRoot: request.noteRoot,
});
await writeFile(outputPath, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
process.stdout.write(
  JSON.stringify({ payloadBytes: Buffer.from(payload.payloadHex, "hex").length, hbody: payload.hbody }),
);
process.exit(0);

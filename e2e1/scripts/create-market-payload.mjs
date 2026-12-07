import { readFile, writeFile } from "node:fs/promises";
import { deriveBuyerOneTimeKey, createRefundRecognition } from "../src/market-settlement.mjs";
import {
  createListingPayload,
  createBuyPayload,
  createCancelPayload,
  createRandomBuyerKeyIndex,
} from "../src/market-payload.mjs";

const [inputPath, outputPath] = process.argv.slice(2);
if (!inputPath || !outputPath) throw new Error("usage: create-market-payload.mjs <input.json> <output.json>");
const input = JSON.parse(await readFile(inputPath, "utf8"));
const config = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));
let result;
if (input.type === "LIST") {
  const terms = await createRefundRecognition({
    seedHex: input.seedHex ?? "08e2c1".padEnd(64, "0"),
    viewKeyIndex: input.refundViewKeyIndex ?? 2,
  });
  const payload = createListingPayload({
    ...input,
    sharePricesSats: input.sharePricesSats,
    currentPrice: input.currentPrice,
    minLotPriceSats: input.minLotPriceSats ?? config.market.min_lot_price_sats,
    sellerRefundPk: terms.sellerRefundPk,
    sellerRefundViewPkHex: terms.sellerRefundViewPkHex,
    sellerRecognitionCiphertextHex: terms.ciphertextHex,
  });
  result = { ...payload, sellerRefundTerms: terms };
} else if (input.type === "BUY") {
  const buyerKeyIndex = input.buyerKeyIndex ?? createRandomBuyerKeyIndex();
  const seedHex = process.env.ZSAT_BUY_SEED_HEX ?? "";
  const keys = {
    ...(await deriveBuyerOneTimeKey({ seedHex, keyIndex: buyerKeyIndex })),
    seedHex,
  };
  const payload = createBuyPayload({
    ...input,
    buyerPk: keys.buyerPk,
    buyerKeyIndex,
  });
  result = { ...payload, buyerKeys: keys };
} else if (input.type === "CANCEL") {
  result = createCancelPayload(input);
} else {
  throw new TypeError("payload type must be LIST or BUY");
}
await writeFile(outputPath, JSON.stringify(result, null, 2) + "\n", { mode: 0o600 });
process.stdout.write(
  JSON.stringify({
    type: result.type,
    hbody: result.hbody,
    payloadBytes: Buffer.from(result.payloadHex, "hex").length,
  }),
);

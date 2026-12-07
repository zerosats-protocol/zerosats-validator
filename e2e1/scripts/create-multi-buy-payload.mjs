import { readFile, writeFile } from "node:fs/promises";
import { deriveBuyerOneTimeKey } from "../src/market-settlement.mjs";
import { createMultiListingBuyPayload, createRandomBuyerKeyIndex } from "../src/market-payload.mjs";

const [requestPath, outputPath] = process.argv.slice(2);
if (!requestPath || !outputPath) throw new Error("usage: create-multi-buy-payload.mjs <request.json> <output.json>");
const request = JSON.parse(await readFile(requestPath, "utf8"));
const buyerKeyIndex = request.buyerKeyIndex ?? createRandomBuyerKeyIndex();
const seedHex = process.env.ZSAT_BUY_SEED_HEX ?? "";
const buyer = { ...(await deriveBuyerOneTimeKey({ seedHex, keyIndex: buyerKeyIndex })), seedHex };
const payload = createMultiListingBuyPayload({
  ...request,
  buyerPk: buyer.buyerPk,
  buyerKeyIndex,
});
await writeFile(outputPath, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
await writeFile(`${outputPath}.keys.json`, JSON.stringify(buyer, null, 2) + "\n", { mode: 0o600 });
process.stdout.write(
  JSON.stringify({ payloadBytes: Buffer.from(payload.payloadHex, "hex").length, hbody: payload.hbody }),
);
process.exit(0);

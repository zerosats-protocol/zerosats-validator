import { readFile } from "node:fs/promises";
import { scanBuyerNoteFromSeed } from "../src/market-settlement.mjs";
import config from "../config.json" with { type: "json" };

const [payloadPath, keysPath, eventsPath] = process.argv.slice(2);
if (!payloadPath || !keysPath || !eventsPath)
  throw new Error("usage: scan-multi-buy-notes.mjs <payload.json> <keys.json> <events.json>");
const [payload, keys, events] = await Promise.all(
  [payloadPath, keysPath, eventsPath].map(async (path) => JSON.parse(await readFile(path, "utf8"))),
);
const scans = [];
for (const event of events) {
  if (!keys.seedHex || payload.buyerKeyIndex === undefined)
    throw new TypeError("canonical BUY recovery requires the wallet seed and buyerKeyIndex");
  const scan = await scanBuyerNoteFromSeed({
    seedHex: keys.seedHex,
    buyerKeyIndex: payload.buyerKeyIndex,
    buyerPk: payload.buyerPk,
    listingTxid: event.listingId,
    lotIndex: event.lotIndex,
    spendingTxid: event.txid,
    valueAtomic: event.valueAtomic,
    commitment: event.noteCommitment,
    config,
  });
  scans.push({ ...scan, listingId: event.listingId, lotIndex: event.lotIndex, commitment: event.noteCommitment });
}
process.stdout.write(
  JSON.stringify({ scans, allMatched: scans.length === events.length && scans.every((scan) => scan.ok) }),
);
process.exit(0);

import { readFile } from "node:fs/promises";
import { replayVoucherBlocks } from "../src/voucher-chain-replay.mjs";

const [path, poolScriptHex, voucherValueSats = "5000", settlementThreshold = "3"] = process.argv.slice(2);
if (!path || !poolScriptHex)
  throw new Error("usage: replay-voucher-chain.mjs <decoded-blocks.json> <pool-script-hex> [voucher-sats] [threshold]");
const blocks = JSON.parse(await readFile(path, "utf8"));
const result = replayVoucherBlocks({
  blocks,
  poolScriptHex,
  config: {
    voucherValueSats: Number(voucherValueSats),
    settlementThreshold: Number(settlementThreshold),
  },
});
process.stdout.write(JSON.stringify(result, null, 2) + "\n");

import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createMintPayloadV4 } from "../src/mint-builder.mjs";

const [sharesArg, outputsPath, resultPath, ...options] = process.argv.slice(2);
if (!sharesArg || !outputsPath || !resultPath)
  throw new Error(
    "usage: create-mint-payload.mjs <shares> <outputs.json> <result.json> [--referral <spend-secret> <view-secret-hex>]",
  );
const config = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));
const outputs = JSON.parse(await readFile(resolve(outputsPath), "utf8"));
let referrerSpendSecret = null,
  referrerViewSecret = null,
  buyerSpendSecret = null;
for (let i = 0; i < options.length; i++) {
  if (options[i] === "--referral") {
    referrerSpendSecret = options[++i];
    referrerViewSecret = options[++i];
  } else if (options[i] === "--unreferred") {
    i++; /* legacy fixture option; v3 uses configured UNREFERRED view key */
  } else if (options[i] === "--buyer-owner-secret") buyerSpendSecret = options[++i];
  else if (options[i] === "--buyer-view-secret") throw new Error("buyer viewing secret is generated per mint in v3");
  else throw new Error(`unknown option ${options[i]}`);
}
const result = await createMintPayloadV4({
  requestedShares: Number(sharesArg),
  outputs,
  config,
  referrerSpendSecret,
  referrerViewSecret,
  buyerSpendSecret,
});
const { payload, ...metadata } = result;
await writeFile(
  resolve(resultPath),
  JSON.stringify({ ...metadata, payloadHex: payload.toString("hex") }, null, 2) + "\n",
  { mode: 0o600 },
);
await writeFile(resolve(resultPath) + ".keys.json", JSON.stringify(result.keys, null, 2) + "\n", { mode: 0o600 });

import { readFile, writeFile } from "node:fs/promises";
import { createReferralSpendProof } from "../src/transfer-proof.mjs";

const args = process.argv.slice(2);
const [mintMetadataPath, keysPath, outputPath, credits = "0", txid, allocated, chainReportPath, extraOutputsPath] =
  args;
if (!outputPath || !txid || allocated === undefined || !chainReportPath)
  throw new Error(
    "usage: create-transfer-proof.mjs <C1-mint-metadata.json> <C1-keys.json> <output.json> <creditsSpent> " +
      "<txid> <allocatedShares> <chain-report.json> [extra-outputs.json]",
  );
const extraOutputs = extraOutputsPath
  ? JSON.parse(await (await import("node:fs/promises")).readFile(extraOutputsPath, "utf8"))
  : [];
const mintKeys = JSON.parse(await readFile(keysPath, "utf8"));
const seedHex = mintKeys.seedHex ?? "08e2c1".padEnd(64, "0");
const result = await createReferralSpendProof({
  mintMetadataPath,
  keysPath,
  configPath: new URL("../config.json", import.meta.url).pathname,
  wasmPath: new URL("../build/transfer2x2-referral/transfer2x2-referral_js/transfer2x2-referral.wasm", import.meta.url)
    .pathname,
  zkeyPath: new URL("../build/transfer2x2-referral/transfer2x2-referral-local-test.zkey", import.meta.url).pathname,
  creditsSpent: Number(credits),
  txid,
  allocatedShares: Number(allocated),
  chainReportPath,
  fixtureDir: new URL("../fixtures/stage-c-regtest/", import.meta.url).pathname,
  extraOutputs,
  seedHex,
  changeViewKeyIndex: 1,
});
await writeFile(outputPath, JSON.stringify(result, null, 2) + "\n", { mode: 0o600 });
await writeFile(
  outputPath + ".keys.json",
  JSON.stringify({ recipientViewSecretHex: mintKeys.buyerViewSecretKeyHex, seedHex }, null, 2) + "\n",
  { mode: 0o600 },
);
console.log(
  JSON.stringify({
    proofVerified: result.proofVerified,
    root: result.root,
    creditsSpent: result.creditsSpent,
    nullifiers: result.nullifiers,
    outputCommitments: result.outputCommitments,
    payloadBytes: result.payloadHex.length / 2,
  }),
);
process.exit(0);

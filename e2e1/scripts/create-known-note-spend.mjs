import { readFile, writeFile } from "node:fs/promises";
import { createKnownNoteSpendProof } from "../src/transfer-proof.mjs";

const [requestPath, outputPath] = process.argv.slice(2);
if (!requestPath || !outputPath) throw new Error("usage: create-known-note-spend.mjs <request.json> <proof.json>");
const request = JSON.parse(await readFile(requestPath, "utf8"));
const result = await createKnownNoteSpendProof({
  note: request.note,
  spendSecret: request.spendSecret,
  leafCommitments: request.leafCommitments,
  configPath: new URL("../config.json", import.meta.url).pathname,
  wasmPath: new URL("../build/transfer2x2-referral/transfer2x2-referral_js/transfer2x2-referral.wasm", import.meta.url)
    .pathname,
  zkeyPath: new URL("../build/transfer2x2-referral/transfer2x2-referral-local-test.zkey", import.meta.url).pathname,
  extraOutputs: request.extraOutputs ?? [],
  seedHex: request.seedHex ?? "08e2c1".padEnd(64, "0"),
  changeViewKeyIndex: request.changeViewKeyIndex ?? 1,
});
await writeFile(outputPath, JSON.stringify(result, null, 2) + "\n", { mode: 0o600 });
process.stdout.write(
  JSON.stringify({
    proofVerified: result.proofVerified,
    root: result.root,
    nullifiers: result.nullifiers,
    outputCommitments: result.outputCommitments,
  }),
);
process.exit(0);

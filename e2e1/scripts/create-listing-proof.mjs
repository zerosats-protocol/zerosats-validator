import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createListingSpendProof } from "../src/listing-proof.mjs";

const [requestPath, outputPath] = process.argv.slice(2);
if (!requestPath || !outputPath) throw new Error("usage: create-listing-proof.mjs <request.json> <output.json>");
const request = JSON.parse(await readFile(requestPath, "utf8"));
const root = resolve(new URL("..", import.meta.url).pathname);
const proof = await createListingSpendProof({
  request: {
    ...request.listing,
    seedHex: request.listing.seedHex ?? "08e2c8".padEnd(64, "0"),
    changeViewKeyIndex: request.listing.changeViewKeyIndex ?? 1,
    refundViewKeyIndex: request.listing.refundViewKeyIndex ?? 2,
    spendNoteOverride: request.spendNoteOverride,
    spendOwnerPkOverride: request.spendOwnerPkOverride,
    spendSecretOverride: request.spendSecretOverride,
    spendAdditionalIndex: request.spendAdditionalIndex,
  },
  configPath: resolve(request.configPath ?? resolve(root, "config.json")),
  chainReportPath: request.chainReportPath,
  fixtureDir: request.fixtureDir,
  sourceMintKeysPath: request.sourceMintKeysPath,
  priorTransferPaths: request.priorTransferPaths,
  spendTransferPath: request.spendTransferPath,
  additionalPriorCommitments: request.additionalPriorCommitments ?? [],
  wasmPath: resolve(root, "build/transfer2x2-referral/transfer2x2-referral_js/transfer2x2-referral.wasm"),
  zkeyPath: resolve(root, "build/transfer2x2-referral/transfer2x2-referral-local-test.zkey"),
  verificationKeyPath: resolve(root, "build/transfer2x2-referral/verification_key.json"),
});
await writeFile(outputPath, JSON.stringify(proof.payload, null, 2) + "\n", { mode: 0o600 });
await writeFile(
  `${outputPath}.keys.json`,
  JSON.stringify(
    {
      sellerRefundTerms: proof.sellerRefundTerms,
      changeViewSecretHex: proof.changeViewSecretHex,
      changeNote: proof.changeNote,
    },
    null,
    2,
  ) + "\n",
  { mode: 0o600 },
);
process.stdout.write(
  JSON.stringify({
    proofVerified: true,
    proofTimeMs: proof.proofTimeMs ?? null,
    root: proof.root,
    vPubOutAtomic: proof.vPubOutAtomic,
    inputValueAtomic: proof.inputValueAtomic,
    changeValueAtomic: proof.changeValueAtomic,
    nullifiers: proof.nullifiers,
    outputCommitments: proof.outputCommitments,
    payloadBytes: Buffer.from(proof.payload.payloadHex, "hex").length,
  }),
);
process.exit(0);

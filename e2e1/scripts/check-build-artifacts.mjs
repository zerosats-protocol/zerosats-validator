import { access } from "node:fs/promises";
import { resolve } from "node:path";

// Tests and checks read compiled circuits from build/. A missing artifact must stop the run with the command that
// produces it, instead of surfacing as unrelated ENOENT test failures. Runs as the pretest hook.
const CIRCUIT_ARTIFACTS = [
  {
    buildScript: "build:claim-owner",
    files: [
      "claim-owner/claim_owner_js/claim_owner.wasm",
      "claim-owner/claim_owner-local-test.zkey",
      "claim-owner/verification_key.json",
    ],
  },
  {
    buildScript: "build:referral-transfer",
    files: [
      "transfer2x2-referral/transfer2x2-referral_js/transfer2x2-referral.wasm",
      "transfer2x2-referral/transfer2x2-referral-local-test.zkey",
      "transfer2x2-referral/verification_key.json",
    ],
  },
  {
    buildScript: "build:hold",
    files: ["hold/hold_js/hold.wasm", "hold/hold-local-test.zkey", "hold/verification_key.json"],
  },
];

const buildDir = resolve(import.meta.dirname, "../build");
const missing = [];
for (const { buildScript, files } of CIRCUIT_ARTIFACTS) {
  for (const file of files) {
    try {
      await access(resolve(buildDir, file));
    } catch {
      missing.push({ buildScript, file });
    }
  }
}
if (missing.length > 0) {
  const lines = missing.map(({ buildScript, file }) => `  build/${file}  (run: npm run ${buildScript})`);
  const scripts = [...new Set(missing.map(({ buildScript }) => `npm run ${buildScript}`))].join(" && ");
  process.stderr.write(`Missing compiled circuit artifacts:\n${lines.join("\n")}\nRun first: ${scripts}\n`);
  process.exit(1);
}
process.stdout.write("compiled circuit artifacts are present\n");

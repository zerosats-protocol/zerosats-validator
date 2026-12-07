import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { createHash, randomBytes } from "node:crypto";
const here = dirname(fileURLToPath(import.meta.url)),
  root = resolve(here, "..");
const { zKey } = createRequire(import.meta.url)("snarkjs");
const build = resolve(root, "build/transfer2x2-referral");
const ptau = process.env.ZSAT_PTAU ?? "/tmp/zsat-pse-hez-final-18.ptau";
const r1cs = resolve(build, "transfer2x2-referral.r1cs");
const initial = resolve(build, "transfer_0000.zkey");
const contributed = resolve(build, "transfer_0001.zkey");
const final = resolve(build, "transfer2x2-referral-local-test.zkey");
await mkdir(build, { recursive: true });
const logger = {
  info: (message) => console.log(message),
  debug() {},
  warn: (message) => console.warn(message),
  error: (message) => console.error(message),
};
await zKey.newZKey(r1cs, ptau, initial, logger);
await zKey.contribute(
  initial,
  contributed,
  "E2E-1 referral transfer local test contribution",
  randomBytes(64).toString("hex"),
  logger,
);
await zKey.beacon(
  contributed,
  final,
  "E2E-1 referral transfer simulated test beacon",
  randomBytes(32).toString("hex"),
  10,
  logger,
);
// Verify the final key against the circuit and phase-1 parameters, then export the verification key.
if (!(await zKey.verifyFromR1cs(r1cs, ptau, final, logger))) throw new Error("final zkey does not verify");
const verificationKey = await zKey.exportVerificationKey(final, logger);
await writeFile(resolve(build, "verification_key.json"), JSON.stringify(verificationKey, null, 1) + "\n");
const ptauSha256 = createHash("sha256")
  .update(await readFile(ptau))
  .digest("hex");
await writeFile(
  resolve(build, "local-ceremony.json"),
  JSON.stringify({ test_only: true, ptau, ptauSha256, single_machine: true, production_ready: false }, null, 2) + "\n",
);

process.exit(0);

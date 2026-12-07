import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomBytes } from "node:crypto";
import { createRequire } from "node:module";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const snarkjs = require("snarkjs");
const buildDir = resolve(root, "build/hold");
// hold.circom (depth-32 trees) has about 80.1k constraints, so it needs a 2^17 (or larger) phase-1 file. The
// default is a local test ptau in /tmp (set ZSAT_PTAU for another file); transfer and claim-owner keep their own
// phase-1 files.
const ptau = process.env.ZSAT_PTAU ?? "/tmp/zsat-local-test-pot17.ptau";
const r1cs = resolve(buildDir, "hold.r1cs");
const initial = resolve(buildDir, "hold_0000.zkey");
const contributed = resolve(buildDir, "hold_0001.zkey");
const final = resolve(buildDir, "hold-local-test.zkey");
await mkdir(buildDir, { recursive: true });
const logger = {
  info() {},
  debug() {},
  warn: (message) => console.warn(message),
  error: (message) => console.error(message),
};
await snarkjs.zKey.newZKey(r1cs, ptau, initial, logger);
await snarkjs.zKey.contribute(
  initial,
  contributed,
  "chat-01 hold local test contribution",
  randomBytes(64).toString("hex"),
  logger,
);
await snarkjs.zKey.beacon(
  contributed,
  final,
  "chat-01 hold simulated test beacon",
  randomBytes(32).toString("hex"),
  10,
  logger,
);
if (!(await snarkjs.zKey.verifyFromR1cs(r1cs, ptau, final, logger))) throw new Error("hold zkey verification failed");
const verificationKey = await snarkjs.zKey.exportVerificationKey(final, logger);
await writeFile(resolve(buildDir, "verification_key.json"), JSON.stringify(verificationKey, null, 1) + "\n");
const info = await snarkjs.r1cs.info(r1cs, logger);
await writeFile(
  resolve(buildDir, "constraint-info.txt"),
  `constraints: ${info.nConstraints}\npublic inputs: ${info.nPubInputs}\nprivate inputs: ${info.nPrvInputs}\n`,
);
const ptauSha256 = createHash("sha256")
  .update(await readFile(ptau))
  .digest("hex");
await writeFile(
  resolve(buildDir, "local-ceremony.json"),
  JSON.stringify({ test_only: true, ptau, ptauSha256, single_machine: true, production_ready: false }, null, 2) + "\n",
);
process.stdout.write(`hold setup done: ${info.nConstraints} constraints\n`);

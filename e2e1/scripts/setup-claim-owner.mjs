import { mkdir, writeFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const { zKey } = require("snarkjs");
const buildDir = resolve(root, "build/claim-owner");
const ptau = process.env.ZSAT_PTAU ?? "/tmp/zsat-pse-hez-final-18.ptau";
const r1cs = resolve(buildDir, "claim_owner.r1cs");
const initial = resolve(buildDir, "claim_owner_0000.zkey");
const contributed = resolve(buildDir, "claim_owner_0001.zkey");
const final = resolve(buildDir, "claim_owner-local-test.zkey");
await mkdir(buildDir, { recursive: true });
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
  "E2E-1 claim owner local test contribution",
  randomBytes(64).toString("hex"),
  logger,
);
await zKey.beacon(
  contributed,
  final,
  "E2E-1 claim owner simulated test beacon",
  randomBytes(32).toString("hex"),
  10,
  logger,
);
for (const args of [
  ["zkey", "verify", r1cs, ptau, final],
  ["zkey", "export", "verificationkey", final, resolve(buildDir, "verification_key.json")],
]) {
  const result = spawnSync(resolve(root, "node_modules/.bin/snarkjs"), args, { cwd: root, encoding: "utf8" });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.status !== 0) throw new Error(`snarkjs ${args.join(" ")} failed`);
}
const info = spawnSync(resolve(root, "node_modules/.bin/snarkjs"), ["r1cs", "info", r1cs], {
  cwd: root,
  encoding: "utf8",
});
if (info.status !== 0) throw new Error(`snarkjs r1cs info failed: ${info.stderr.trim()}`);
await writeFile(resolve(buildDir, "constraint-info.txt"), info.stdout + info.stderr);
await writeFile(
  resolve(buildDir, "local-ceremony.json"),
  JSON.stringify(
    { test_only: true, ptau: "public phase1 parameters final-18", single_machine: true, production_ready: false },
    null,
    2,
  ) + "\n",
);

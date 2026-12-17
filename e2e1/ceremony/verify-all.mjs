// Public audit (anyone, any time after the ceremony): rebuild the circuits from source, check the R1CS hashes,
// verify every final key against R1CS + phase-1 from scratch, and check the verification keys that consensus pins.
// Check the beacon block hash yourself on any block explorer: transcript.beacon.blockHeight -> blockHash.
// Usage: node ceremony/verify-all.mjs --ceremony=<dir> --ptau=<file> [--build=<dir>] [--participant-hash=<hex>]
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { CIRCUITS, E2E1_ROOT, parseArgs, readJson, sha256File } from "./lib.mjs";
import { VERIFICATION_KEY_SHA256 } from "../../packages/zsat-core/src/params/verification-key-files.mjs";
import { verifyFinalKey } from "./audit.mjs";

const args = parseArgs(process.argv.slice(2), ["ceremony", "ptau"]);
const ceremonyDir = resolve(args.ceremony);
const transcript = await readJson(resolve(ceremonyDir, "transcript.json"));
if (!transcript.beacon || !transcript.final) throw new Error("ceremony is not sealed");
if ((await sha256File(resolve(args.ptau))) !== transcript.phase1.sha256) throw new Error("phase-1 file differs");

let buildDir = typeof args.build === "string" ? resolve(args.build) : null;
if (!buildDir) {
  buildDir = await mkdtemp(join(tmpdir(), "zsat-ceremony-build-"));
  const run = spawnSync(process.execPath, [resolve(E2E1_ROOT, "ceremony/build.mjs"), `--out=${buildDir}`], {
    cwd: E2E1_ROOT,
    stdio: "inherit",
  });
  if (run.status !== 0) throw new Error("circuit build failed");
}
const rebuilt = await readJson(resolve(buildDir, "build-manifest.json"));

let found = typeof args["participant-hash"] !== "string";
for (const circuit of CIRCUITS) {
  const published = transcript.build.circuits.find((row) => row.id === circuit.id);
  const local = rebuilt.circuits.find((row) => row.id === circuit.id);
  if (!published || !local || published.r1csSha256 !== local.r1csSha256)
    throw new Error(`${circuit.id}: R1CS rebuilt from source differs from the ceremony's`);
  const result = await verifyFinalKey({
    circuit,
    ceremonyDir,
    buildDir,
    ptauPath: resolve(args.ptau),
    transcript,
    pinnedHash: VERIFICATION_KEY_SHA256[circuit.consensusKey],
  });
  if (!found) found = result.contributions.some((entry) => entry.hash === args["participant-hash"].toLowerCase());
  console.log(`${circuit.id}: OK (${result.contributions.length - 1} contributions + beacon)`);
}
if (!found) throw new Error("your contribution hash is not in any final key");
console.log(
  `All keys verified. Beacon: Bitcoin block ${transcript.beacon.blockHeight} = ${transcript.beacon.blockHash}`,
);
// snarkjs keeps curve worker threads alive; exit explicitly once the work is done.
process.exit(0);

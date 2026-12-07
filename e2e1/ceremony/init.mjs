// Step 3 (coordinator): create round 0000 for every circuit from the R1CS and the public phase-1 file, after
// checking that the phase-1 file is the published one and is large enough for every circuit.
// Usage: node ceremony/init.mjs --build=<dir> --ptau=<file> --ptau-sha256=<hex> --out=<ceremony dir>
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { CIRCUITS, capturingLogger, parseArgs, readJson, sha256File, writeJson, zKey, zkeyName } from "./lib.mjs";

const args = parseArgs(process.argv.slice(2), ["build", "ptau", "ptau-sha256", "out"]);
const buildDir = resolve(args.build);
const ptau = resolve(args.ptau);
const outDir = resolve(args.out);

const ptauSha256 = await sha256File(ptau);
if (ptauSha256 !== args["ptau-sha256"].toLowerCase())
  throw new Error(`phase-1 file hash ${ptauSha256} does not match the announced hash`);

const buildManifest = await readJson(resolve(buildDir, "build-manifest.json"));
const roundDir = resolve(outDir, "rounds/0000");
await mkdir(roundDir, { recursive: true });
for (const circuit of CIRCUITS) {
  const logger = capturingLogger();
  // newZKey refuses a phase-1 file whose power is too small for the circuit.
  const csHash = await zKey.newZKey(
    resolve(buildDir, circuit.id, circuit.r1cs),
    ptau,
    resolve(roundDir, zkeyName(circuit.id)),
    logger,
  );
  if (!csHash) throw new Error(`newZKey failed for ${circuit.id}: ${logger.errors.join("; ")}`);
}

await writeJson(resolve(outDir, "transcript.json"), {
  format: "ZSAT-CEREMONY-v1",
  build: buildManifest,
  phase1: { file: args.ptau.split("/").pop(), sha256: ptauSha256 },
  rounds: [{ round: "0000", kind: "init" }],
});
console.log(`Round 0000 written to ${roundDir}. Publish it, then hand it to the first participant.`);
// snarkjs keeps curve worker threads alive; exit explicitly once the work is done.
process.exit(0);

// Step 3 (coordinator): create round 0000 for every circuit from the R1CS and the phase-1 file, and start the record
// with what this ceremony is for. A launch ceremony (mainnet, signet) takes only the phase-1 file fixed in lib.mjs: no
// argument names another. A dry run or rehearsal-only keys may use any file, and are marked as such for good.
// Usage: node ceremony/init.mjs --purpose=<mainnet|signet|dry-run|rehearsal-only> --build=<dir> --ptau=<file>
//          --out=<new ceremony dir>
import { access, mkdir } from "node:fs/promises";
import { basename, resolve } from "node:path";
import {
  CIRCUITS,
  DRY_RUN,
  PURPOSES,
  REHEARSAL_ONLY,
  capturingLogger,
  fileDigests,
  isLaunchPurpose,
  parseArgs,
  readJson,
  requireFrozenR1cs,
  requireLaunchPhase1,
  zKey,
  zkeyName,
} from "./lib.mjs";
import { appendToRecord, launchBinding } from "./record.mjs";

const NOTES = {
  [REHEARSAL_ONLY]:
    "Made by the project alone, so the project could forge proofs on the rehearsal network. Its tokens are worth " +
    "nothing. The beacon is not a block hash. Never use these keys on mainnet.",
  [DRY_RUN]:
    "A dry run of the procedure on one machine. Its participants are stand-ins and its beacon is not a block hash. " +
    "Never use these keys on any network.",
};

const args = parseArgs(process.argv.slice(2), ["purpose", "build", "ptau", "out"]);
const { purpose } = args;
if (!PURPOSES.includes(purpose)) throw new TypeError(`--purpose must be one of ${PURPOSES.join(", ")}`);
for (const removed of ["ptau-sha256", "rehearsal-only"]) {
  if (args[removed] !== undefined) {
    throw new TypeError(`--${removed} is no longer an argument: the launch phase-1 file is fixed in lib.mjs`);
  }
}
const buildDir = resolve(args.build);
const ptau = resolve(args.ptau);
const outDir = resolve(args.out);

const hasRecord = await access(resolve(outDir, "transcript.json")).then(
  () => true,
  () => false,
);
if (hasRecord) throw new Error(`${outDir} has a record already: a ceremony starts in a new directory`);

const phase1 = { file: basename(ptau), ...(await fileDigests(ptau)) };
if (isLaunchPurpose(purpose)) requireLaunchPhase1(phase1);
// The files this step reads, not what the manifest says about them.
await requireFrozenR1cs(buildDir);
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

const start = {
  type: "start",
  purpose,
  ...(isLaunchPurpose(purpose) ? { binding: launchBinding(purpose) } : { note: NOTES[purpose] }),
  build: buildManifest,
  phase1,
};
await appendToRecord(outDir, [], [start]);
console.log(`Phase-1 file: ${phase1.file}, ${phase1.bytes} bytes`);
console.log(`  SHA-256 ${phase1.sha256}`);
console.log(`  BLAKE2b ${phase1.blake2b}`);
console.log(
  `Round 0000 of a ${purpose} record written to ${roundDir}. Publish it, then hand it to the first participant.`,
);
// snarkjs keeps curve worker threads alive; exit explicitly once the work is done.
process.exit(0);

// Step 5 (coordinator, after each contribution; anyone can rerun it): verify a new round against the circuit and
// the phase-1 file, check that it extends the previous round by exactly one contribution, then publish a manifest
// for it and append it to the transcript. Round 0000 is verified the same way with --prev omitted.
// Usage: node ceremony/verify-round.mjs --ceremony=<dir> --build=<dir> --ptau=<file> --round=<NNNN> [--prev=<NNNN>]
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { CIRCUITS, parseArgs, readJson, sha256File, verifyChain, writeJson, zkeyName } from "./lib.mjs";

const args = parseArgs(process.argv.slice(2), ["ceremony", "build", "ptau", "round"]);
const ceremonyDir = resolve(args.ceremony);
const roundDir = resolve(ceremonyDir, "rounds", args.round);
const transcriptPath = resolve(ceremonyDir, "transcript.json");
const transcript = await readJson(transcriptPath);
if ((await sha256File(resolve(args.ptau))) !== transcript.phase1.sha256)
  throw new Error("phase-1 file differs from the one recorded in the transcript");

const previous =
  typeof args.prev === "string" ? await readJson(resolve(ceremonyDir, "rounds", args.prev, "manifest.json")) : null;
const zkeys = {};
const contributions = {};
for (const circuit of CIRCUITS) {
  const zkeyPath = resolve(roundDir, zkeyName(circuit.id));
  const result = await verifyChain({
    r1csPath: resolve(args.build, circuit.id, circuit.r1cs),
    ptauPath: resolve(args.ptau),
    zkeyPath,
  });
  const before = previous ? previous.contributions[circuit.id] : [];
  const expectedCount = before.length + (previous ? 1 : 0);
  if (result.contributions.length !== expectedCount)
    throw new Error(`${circuit.id}: expected ${expectedCount} contributions, found ${result.contributions.length}`);
  // A dropped or replaced earlier contribution changes this prefix, so it cannot go unnoticed.
  before.forEach((entry, index) => {
    if (result.contributions[index].hash !== entry.hash)
      throw new Error(`${circuit.id}: contribution #${index + 1} differs from the previous round`);
  });
  zkeys[circuit.id] = await sha256File(zkeyPath);
  contributions[circuit.id] = result.contributions;
  console.log(`${circuit.id}: OK, ${result.contributions.length} contribution(s)`);
}

const newest = previous ? contributions[CIRCUITS[0].id].at(-1) : null;
if (newest && CIRCUITS.some((circuit) => contributions[circuit.id].at(-1).name !== newest.name))
  throw new Error("the new contribution must use the same participant name on every circuit");

let attestation = null;
try {
  attestation = await readFile(resolve(roundDir, "attestation.txt"), "utf8");
} catch {
  attestation = null;
}
await writeJson(resolve(roundDir, "manifest.json"), { round: args.round, zkeys, contributions });
if (!transcript.rounds.some((row) => row.round === args.round)) {
  transcript.rounds.push({ round: args.round, kind: "contribution", participant: newest?.name ?? null, zkeys });
} else {
  Object.assign(
    transcript.rounds.find((row) => row.round === args.round),
    { zkeys },
  );
}
await writeJson(transcriptPath, transcript);
if (previous && attestation === null) console.warn("warning: no attestation.txt in this round");
console.log(`Round ${args.round} verified. Publish rounds/${args.round}/ and transcript.json.`);
// snarkjs keeps curve worker threads alive; exit explicitly once the work is done.
process.exit(0);

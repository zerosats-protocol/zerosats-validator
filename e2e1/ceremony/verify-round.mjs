// Step 5 (coordinator, after each contribution; anyone can rerun it): verify a new round against the circuit and
// the phase-1 file, check that it extends the previous round by exactly one contribution, then publish a manifest
// for it and append it to the transcript. Round 0000 is verified the same way with --prev omitted.
// --external says whether the contribution is from outside the project, which the files cannot show. A new contribution
// needs it; verifying a recorded one again does not, and must find what is on record. Round 0001 is the project's own.
// Usage: node ceremony/verify-round.mjs --ceremony=<dir> --build=<dir> --ptau=<file> --round=<NNNN>
//          [--prev=<NNNN> --external=<yes|no>]
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  CIRCUITS,
  PARTICIPANT_NAME_RULE,
  isParticipantName,
  parseArgs,
  readJson,
  requireFrozenR1cs,
  sha256File,
  verifyChain,
  writeJson,
  zkeyName,
} from "./lib.mjs";
import { requireNoBeacon } from "./audit.mjs";
import { appendToRecord, readRecord } from "./record.mjs";

const args = parseArgs(process.argv.slice(2), ["ceremony", "build", "ptau", "round"]);
const ceremonyDir = resolve(args.ceremony);
const roundDir = resolve(ceremonyDir, "rounds", args.round);
const { entries, state } = await readRecord(ceremonyDir);
const recorded = state.rounds.find((row) => row.round === args.round);
// Before the verification, which takes minutes.
const isFirst = args.round === "0000";
if (isFirst !== (typeof args.prev !== "string")) throw new TypeError("--prev is needed, except for round 0000");
if (!isFirst && Number(args.prev) !== Number(args.round) - 1) throw new TypeError("--prev must be the round before");
if (!recorded && Number(args.round) !== state.rounds.length)
  throw new Error(`${state.rounds.length} rounds are recorded`);
if (!isFirst && !(recorded && args.external === undefined)) {
  if (args.external !== "yes" && args.external !== "no") {
    throw new TypeError("--external=yes or --external=no is required: is this contribution from outside the project?");
  }
  const external = args.external === "yes";
  if (external && Number(args.round) === 1) throw new Error("round 0001 is the project's own contribution");
  if (recorded && external !== recorded.external) {
    throw new Error(`round ${args.round} is already recorded with --external=${recorded.external ? "yes" : "no"}`);
  }
}
if ((await sha256File(resolve(args.ptau))) !== state.phase1.sha256)
  throw new Error("phase-1 file differs from the one recorded in the transcript");
// A wrong R1CS would show only in the public audit, after everybody has contributed.
await requireFrozenR1cs(resolve(args.build));

const previous = isFirst ? null : await readJson(resolve(ceremonyDir, "rounds", args.prev, "manifest.json"));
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
  // Only beacon.mjs adds a beacon, once, after the last round. One handed back as a contribution is refused here, while
  // the participant can still do it again: later it would leave a ceremony that cannot be sealed.
  requireNoBeacon(result.contributions);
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
// The rule of contribute.mjs, for a contribution made without it. The record has the same rule.
if (newest && !isParticipantName(newest.name)) {
  throw new Error(`CEREMONY_NAME: the participant's name must be ${PARTICIPANT_NAME_RULE}`);
}
if (newest && CIRCUITS.some((circuit) => contributions[circuit.id].at(-1).name !== newest.name))
  throw new Error("the new contribution must use the same participant name on every circuit");

let attestation = null;
try {
  attestation = await readFile(resolve(roundDir, "attestation.txt"), "utf8");
} catch {
  attestation = null;
}
const row = {
  round: args.round,
  ...(newest && {
    participant: newest.name,
    external: recorded?.external ?? args.external === "yes",
    contributionHashes: Object.fromEntries(CIRCUITS.map(({ id }) => [id, contributions[id].at(-1).hash])),
  }),
  zkeys,
};
if (recorded) {
  if (!isDeepStrictEqual(recorded, row)) throw new Error(`round ${args.round} differs from what is on record`);
} else {
  await appendToRecord(ceremonyDir, entries, [{ type: "round", ...row }]);
}
await writeJson(resolve(roundDir, "manifest.json"), { round: args.round, zkeys, contributions });
if (previous && attestation === null) console.warn("warning: no attestation.txt in this round");
console.log(`Round ${args.round} verified. Publish rounds/${args.round}/ and transcript.json.`);
// snarkjs keeps curve worker threads alive; exit explicitly once the work is done.
process.exit(0);

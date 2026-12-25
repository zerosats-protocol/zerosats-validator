// Step 6 (coordinator, after the last contribution): seal every chain with a public random beacon, the hash of a
// Bitcoin block whose height was announced before that block existed. Then verify the final keys and export the
// verification keys with their SHA-256 (the values pinned in consensus).
// Usage: node ceremony/beacon.mjs --ceremony=<dir> --build=<dir> --ptau=<file> --last=<NNNN>
//          --block-height=<n> --block-hash=<64 hex, as shown by block explorers>
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import {
  BEACON_ITERATIONS_EXP,
  CIRCUITS,
  capturingLogger,
  parseArgs,
  readJson,
  requireFrozenR1cs,
  requireLaunchBlockHash,
  sha256File,
  verifyChain,
  zKey,
  zkeyName,
} from "./lib.mjs";
import { appendToRecord, readRecord, requireExternalContributions, requireRoundsInKeys } from "./record.mjs";
import { verifyStatements } from "./statements.mjs";
import {
  exportVerificationKeyBytes,
  requireContributionPrefix,
  requireNoBeacon,
  requireSecretContributions,
  verifySealedContributions,
} from "./audit.mjs";

const args = parseArgs(process.argv.slice(2), ["ceremony", "build", "ptau", "last", "block-height", "block-hash"]);
const ceremonyDir = resolve(args.ceremony);
const blockHash = args["block-hash"].toLowerCase();
if (!/^[0-9a-f]{64}$/.test(blockHash)) throw new TypeError("--block-hash must be 64 hex characters");
const blockHeight = Number(args["block-height"]);
if (!Number.isSafeInteger(blockHeight) || blockHeight < 1) throw new TypeError("--block-height is invalid");

const { entries, state: transcript } = await readRecord(ceremonyDir);
if (transcript.beacon) throw new Error("this ceremony is already sealed");
requireLaunchBlockHash(transcript.purpose, blockHash);
if (transcript.announcedBeaconHeight !== blockHeight)
  throw new Error("the beacon height must equal transcript.announcedBeaconHeight, set before the last contribution");
requireExternalContributions(transcript);
verifyStatements(transcript);
const last = await readJson(resolve(ceremonyDir, "rounds", args.last, "manifest.json"));
// Verify all input chains before creating any final output; round labels/manifests alone are not evidence.
if ((await sha256File(resolve(args.ptau))) !== transcript.phase1.sha256) throw new Error("phase-1 file differs");
await requireFrozenR1cs(resolve(args.build));
for (const circuit of CIRCUITS) {
  const input = resolve(ceremonyDir, "rounds", args.last, zkeyName(circuit.id));
  if ((await sha256File(input)) !== last.zkeys[circuit.id]) throw new Error(`${circuit.id}: last round file changed`);
  const result = await verifyChain({
    r1csPath: resolve(args.build, circuit.id, circuit.r1cs),
    ptauPath: resolve(args.ptau),
    zkeyPath: input,
  });
  requireSecretContributions(result.contributions);
  requireNoBeacon(result.contributions);
  requireContributionPrefix(result.contributions, last.contributions[circuit.id]);
}
requireRoundsInKeys(transcript, last.contributions);
const finalDir = resolve(ceremonyDir, "final");
await mkdir(finalDir, { recursive: true });

const keys = {};
for (const circuit of CIRCUITS) {
  const input = resolve(ceremonyDir, "rounds", args.last, zkeyName(circuit.id));
  if ((await sha256File(input)) !== last.zkeys[circuit.id]) throw new Error(`${circuit.id}: last round file changed`);
  const output = resolve(finalDir, zkeyName(circuit.id));
  const logger = capturingLogger({ echo: false });
  const name = `Bitcoin block ${blockHeight}`;
  if (!(await zKey.beacon(input, output, name, blockHash, BEACON_ITERATIONS_EXP, logger)))
    throw new Error(`beacon failed for ${circuit.id}: ${logger.errors.join("; ")}`);
  const result = await verifyChain({
    r1csPath: resolve(args.build, circuit.id, circuit.r1cs),
    ptauPath: resolve(args.ptau),
    zkeyPath: output,
  });
  verifySealedContributions(result.contributions, blockHash, last.contributions[circuit.id]);
  const vkBytes = await exportVerificationKeyBytes(output);
  const vkPath = resolve(finalDir, `${circuit.id}.verification_key.json`);
  await writeFile(vkPath, vkBytes);
  keys[circuit.id] = {
    consensusKey: circuit.consensusKey,
    zkeySha256: await sha256File(output),
    verificationKeySha256: createHash("sha256").update(vkBytes).digest("hex"),
    contributions: result.contributions,
  };
  console.log(`${circuit.id}: sealed, vk sha256 ${keys[circuit.id].verificationKeySha256}`);
}

const beacon = { blockHeight, blockHash, iterationsExp: BEACON_ITERATIONS_EXP };
await appendToRecord(ceremonyDir, entries, [{ type: "seal", beacon, final: keys }]);
console.log("Done. Publish final/ and transcript.json, then run ceremony/pin.mjs in the validator repository.");
// snarkjs keeps curve worker threads alive; exit explicitly once the work is done.
process.exit(0);

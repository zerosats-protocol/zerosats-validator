// Public audit (anyone, any time after the ceremony): rebuild the circuits from source, check the R1CS hashes,
// verify every final key against R1CS + phase-1 from scratch, and check the verification keys and proving files that
// mainnet pins, or the rehearsal for keys whose transcript says rehearsal-only. A launch ceremony's record must be the
// one this release names (sealed-record.mjs), made with the one phase-1 file of lib.mjs.
// Check the beacon block hash yourself on any block explorer: transcript.beacon.blockHeight -> blockHash.
// --published: a text file with the record hashes that the coordinator published, oldest first, one on each line; what
// follows the hash on its line is ignored. Collect them yourself. Without them nothing shows that the record was not
// rewritten, so leaving them out needs --no-published. Compare the participants printed at the end with what each of
// them said in public.
// Usage: node ceremony/verify-all.mjs --ceremony=<dir> --ptau=<file> (--published=<file> | --no-published)
//          [--build=<dir>] [--participant-hash=<hex>]
import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import {
  CIRCUITS,
  E2E1_ROOT,
  LAUNCH_PHASE1,
  fileDigests,
  keySetOf,
  parseArgs,
  readJson,
  requireLaunchPhase1,
  sha256File,
  zkeyName,
} from "./lib.mjs";
import { SEALED_RECORD_HASH } from "./sealed-record.mjs";
import { verificationKeyCanonicalSha256For } from "../../packages/zsat-core/src/params/consensus.mjs";
import { verificationKeySha256For } from "../../packages/zsat-core/src/params/verification-key-files.mjs";
import { proofArtifactsFor } from "../../packages/zsat-core/src/params/proof-artifacts.mjs";
import { canonicalVerificationKeySha256 } from "../../packages/zsat-core/src/rules/protocol-destinations.mjs";
import { verifyFinalKey } from "./audit.mjs";
import { contributionRounds, countedExternalRounds, readRecord, requirePublishedHashes } from "./record.mjs";
import { siteOf, verifyStatements } from "./statements.mjs";
import { assertClaimOwnerKeyInDocuments, networksWithKeySet } from "./parameter-documents.mjs";

const args = parseArgs(process.argv.slice(2), ["ceremony", "ptau"]);
const isCompared = typeof args.published === "string";
if (isCompared === (args["no-published"] === true)) {
  throw new TypeError(
    "give the record hashes that the coordinator published with --published=<file>, or say --no-published: then " +
      "nothing shows whether the record was rewritten",
  );
}
const ceremonyDir = resolve(args.ceremony);
// Reading the record checks its chain of hashes and its rules.
const { entries, state: transcript, hash: recordHash } = await readRecord(ceremonyDir);
if (!transcript.beacon || !transcript.final) throw new Error("ceremony is not sealed");
verifyStatements(transcript);
let unpublished = [];
if (isCompared) {
  const lines = (await readFile(resolve(args.published), "utf8")).split("\n");
  const published = lines.map((line) => /^\s*([0-9a-fA-F]{64})(?![0-9a-zA-Z])/.exec(line)?.[1].toLowerCase());
  unpublished = requirePublishedHashes(entries, published.filter(Boolean));
}
const keySet = keySetOf(transcript);
const [network] = networksWithKeySet(keySet.name);
if (!network) throw new Error(`no network of this release uses the ${keySet.name} keys`);
const phase1 = await fileDigests(resolve(args.ptau));
console.log(`Phase-1 file given: ${phase1.bytes} bytes\n  SHA-256 ${phase1.sha256}\n  BLAKE2b ${phase1.blake2b}`);
console.log(
  `A launch ceremony's: ${LAUNCH_PHASE1.file}, ${LAUNCH_PHASE1.bytes} bytes\n  SHA-256 ${LAUNCH_PHASE1.sha256}\n` +
    `  BLAKE2b ${LAUNCH_PHASE1.blake2b}\n  Compare the BLAKE2b with the table of prepared files in the snarkjs README.`,
);
if (keySet.isLaunch) requireLaunchPhase1(phase1);
if (phase1.sha256 !== transcript.phase1.sha256) throw new Error("phase-1 file differs");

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
    pinnedHash: verificationKeySha256For(network)[circuit.consensusKey],
  });
  // The other values pin.mjs writes: the key's canonical digest and the proving files a mainnet prover may load.
  const canonical = canonicalVerificationKeySha256(JSON.parse(Buffer.from(result.vkBytes).toString("utf8")));
  if (verificationKeyCanonicalSha256For(network)[circuit.consensusKey] !== canonical) {
    throw new Error(`${circuit.id}: consensus pins a different canonical verification key digest`);
  }
  if (circuit.consensusKey === "claimOwner") {
    await assertClaimOwnerKeyInDocuments(resolve(E2E1_ROOT, ".."), canonical, keySet.name);
  }
  const pinnedFiles = proofArtifactsFor(network)[circuit.consensusKey];
  for (const [kind, path] of [
    ["wasm", resolve(buildDir, circuit.id, circuit.wasm)],
    ["zkey", resolve(ceremonyDir, "final", zkeyName(circuit.id))],
  ]) {
    if (pinnedFiles[kind].sha256 !== (await sha256File(path)) || pinnedFiles[kind].bytes !== (await stat(path)).size) {
      throw new Error(`${circuit.id}: ${network} pins a different ${kind}`);
    }
  }
  if (!found) found = result.contributions.some((entry) => entry.hash === args["participant-hash"].toLowerCase());
  console.log(`${circuit.id}: OK (${result.contributions.length - 1} contributions + beacon)`);
}
if (!found) throw new Error("your contribution hash is not in any final key");
// The keys fit the record given; this release must also name that record and no other.
if (keySet.isLaunch && SEALED_RECORD_HASH[transcript.purpose] !== recordHash) {
  throw new Error(
    `CEREMONY_SEAL_HASH: this release pins the keys of the ${transcript.purpose} record ` +
      `"${SEALED_RECORD_HASH[transcript.purpose]}", and the record given ends with ${recordHash}`,
  );
}

console.log("\nContributions, in the order of the keys:");
const counted = new Set(countedExternalRounds(transcript));
for (const row of contributionRounds(transcript)) {
  const origin = row.external ? "outside the project" : "the project";
  console.log(
    `  round ${row.round}: ${row.participant}, ${origin}${counted.has(row) ? ", counts" : ", does not count"}`,
  );
  for (const { id } of CIRCUITS) console.log(`    ${id}: ${row.contributionHashes[id]}`);
  const statement = transcript.statements.get(row.round);
  if (statement?.kind === "ssh-signature") {
    console.log(`    signature valid for ${statement.publicKey}`);
    console.log(`    check that the participant publishes this key: ${statement.publicKeyUrl}`);
  } else if (statement) {
    console.log(`    check that the participant's own post has both hashes: ${statement.url}`);
  }
}
const postsBySite = Map.groupBy(
  [...transcript.statements].filter(([, { kind }]) => kind === "public-post"),
  ([, { url }]) => siteOf(url),
);
for (const [site, posts] of postsBySite) {
  if (posts.length < 2) continue;
  const rounds = posts.map(([round]) => round).join(", ");
  console.log(`  Rounds ${rounds} all have a post on ${site}: check that the posts are from different accounts.`);
}
if (keySet.name === "mainnet") {
  console.log("  Who is outside the project is the coordinator's word. Compare each with that person's own statement.");
}
for (const { type, previous, hash, reason, ...details } of transcript.deviations) {
  console.log(`Deviation: ${type} ${JSON.stringify(details)}: ${reason}`);
}
console.log(`\nRecord: ${transcript.purpose}, ${entries.length} entries, newest hash ${recordHash}`);
const verdict = isCompared
  ? "All keys verified."
  : "The keys fit this record. THE RECORD WAS NOT COMPARED WITH THE PUBLISHED HASHES.";
console.log(
  keySet.name === "rehearsal"
    ? `${verdict} They are rehearsal-only. ${transcript.note}`
    : `${verdict} Beacon: Bitcoin block ${transcript.beacon.blockHeight} = ${transcript.beacon.blockHash}`,
);
const lastRound = entries.findLast(({ type }) => type === "round");
console.log(
  `Look at the times yourself, where the hashes were published. The last round, ${lastRound.round}, with record hash ` +
    `${lastRound.hash}, and the announcement of the height must both be older than Bitcoin block ` +
    `${transcript.beacon.blockHeight}: whoever adds or repeats a round after seeing that block chooses among keys.`,
);
if (isCompared) {
  console.log("Every published hash is in the record, in order.");
  for (const { type, hash } of unpublished) console.log(`  not in your list of published hashes: ${type} ${hash}`);
} else {
  console.log(`
NOT VERIFIED: the record was not compared with the published hashes (--no-published).
Whoever keeps the record could have rewritten it: other participants, a removed deviation, another announced height.
Do not call this ceremony verified. Collect the published hashes and run this again with --published=<file>.`);
}
// snarkjs keeps curve worker threads alive; exit explicitly once the work is done. 2: not compared with the
// published hashes, so that no script takes it for a pass.
process.exit(isCompared ? 0 : 2);

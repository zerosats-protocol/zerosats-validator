// Step 7 (developer, in the validator repository): install the sealed verification keys and pin their SHA-256 in
// consensus, in mainnet's columns, together with the proving files (wasm, final zkey) a mainnet prover may load. After
// this every mainnet node rejects any other key, and the launch guard's proof-key check has every value it asks for.
// Keys whose transcript says rehearsal-only go into the rehearsal's columns instead; a dry run's go nowhere: its record
// goes through every check of a launch ceremony's pin, so that the step can be practised, and is refused before
// anything is written.
// Usage: node ceremony/pin.mjs --ceremony=<dir> --build=<rebuilt dir> --ptau=<file> --seal-hash=<64 hex>
//          [--target=<repository root>]
// --seal-hash is the record hash that the coordinator published when the ceremony was sealed, copied from the public
// place and not from the ceremony directory. A launch ceremony needs it: the directory given must hold that record and
// no other, however complete another one looks. It is written into ceremony/sealed-record.mjs for the public audit.
// --target is the checkout to write into; it defaults to the one this script is in.
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import {
  CIRCUITS,
  DRY_RUN,
  E2E1_ROOT,
  fileDigests,
  keySetOf,
  parseArgs,
  replacePinnedProofArtifacts,
  addRefusedRehearsalKeys,
  replacePinnedVerificationKeyHashes,
  replaceSealedRecordHash,
  requireLaunchPhase1,
  zkeyName,
} from "./lib.mjs";
import { countedExternalRounds, readRecord } from "./record.mjs";
import { verifyStatements } from "./statements.mjs";
import { verifyFinalKey } from "./audit.mjs";
import {
  CLAIM_OWNER_KEY_PARAMETER,
  parameterDocumentPath,
  replaceParameter,
  networksWithKeySet,
} from "./parameter-documents.mjs";
import { canonicalVerificationKeySha256 } from "../../packages/zsat-core/src/rules/protocol-destinations.mjs";

const args = parseArgs(process.argv.slice(2), ["ceremony", "build", "ptau"]);
const ceremonyDir = resolve(args.ceremony);
// Reading the record checks its rules, and that its rounds are the contributions it has for the final keys. Those lists
// are compared with the keys themselves by verifyFinalKey.
const { state: transcript, hash: recordHash } = await readRecord(ceremonyDir);
if (!transcript.beacon || !transcript.final) throw new Error("ceremony is not sealed yet");
verifyStatements(transcript);
// A dry run has no columns. It is checked as a launch ceremony is, without the launch phase-1 file, and stops below.
const isDryRun = transcript.purpose === DRY_RUN;
const keySet = isDryRun ? null : keySetOf(transcript);
// Whoever runs this sees whose ceremony it is before anything is written.
console.log(`This record is for ${transcript.purpose}. The outside contributions that count:`);
for (const row of countedExternalRounds(transcript)) {
  const statement = transcript.statements.get(row.round);
  console.log(`  round ${row.round}: ${row.participant}, ${statement.url ?? statement.publicKeyUrl}`);
}
if (isDryRun || keySet.isLaunch) {
  if (typeof args["seal-hash"] !== "string") {
    throw new TypeError(
      "--seal-hash=<the published record hash of the seal> is required: copy it from where it was published",
    );
  }
  if (args["seal-hash"].toLowerCase() !== recordHash) {
    throw new Error(`CEREMONY_SEAL_HASH: the record in ${ceremonyDir} ends with ${recordHash}, not with --seal-hash`);
  }
  if (!isDryRun) requireLaunchPhase1(await fileDigests(resolve(args.ptau)));
}

const targetRoot = typeof args.target === "string" ? resolve(args.target) : resolve(E2E1_ROOT, "..");
const consensusPath = resolve(targetRoot, "packages/zsat-core/src/params/consensus.mjs");
const keyFilesPath = resolve(targetRoot, "packages/zsat-core/src/params/verification-key-files.mjs");
const artifactsPath = resolve(targetRoot, "packages/zsat-core/src/params/proof-artifacts.mjs");
const source = await readFile(consensusPath, "utf8");
const keyFilesSource = await readFile(keyFilesPath, "utf8");
const artifactsSource = await readFile(artifactsPath, "utf8");
const sealedRecordPath = resolve(targetRoot, "e2e1/ceremony/sealed-record.mjs");
const updatedSealedRecord = keySet?.isLaunch
  ? replaceSealedRecordHash(await readFile(sealedRecordPath, "utf8"), transcript.purpose, recordHash)
  : null;
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

// Verify every chain and retain the checked bytes before changing any installed key or consensus source.
const verified = [];
for (const circuit of CIRCUITS) {
  verified.push(
    await verifyFinalKey({
      circuit,
      ceremonyDir,
      buildDir: resolve(args.build),
      ptauPath: resolve(args.ptau),
      transcript,
    }),
  );
}
// The proving files: the witness generator compiled next to the R1CS that verifyFinalKey checked, and the final zkey.
const provingFiles = [];
for (const [index, circuit] of CIRCUITS.entries()) {
  const wasm = await readFile(resolve(args.build, circuit.id, circuit.wasm));
  // The witness generator of the frozen circuit and no other file that happens to be in --build: a wallet computes
  // its notes with it.
  if (sha256(wasm) !== circuit.wasmSha256) {
    throw new Error(`CEREMONY_WASM: ${circuit.id}: the wasm in --build is not the frozen circuit's witness generator`);
  }
  const zkey = await readFile(resolve(ceremonyDir, "final", zkeyName(circuit.id)));
  // The same bytes whose chain was verified above, not a file swapped in since.
  if (sha256(zkey) !== transcript.final[circuit.id].zkeySha256)
    throw new Error(`${circuit.id}: final zkey file differs`);
  provingFiles.push({ wasm, zkey, vk: verified[index].vkBytes });
}
if (isDryRun) {
  throw new Error(
    "CEREMONY_DRY_RUN: every check of a launch ceremony's pin passed for this record, and nothing is written: it is " +
      "a dry run's, and its keys are never pinned, for any network",
  );
}
// Only this ceremony's entries change; entries of circuits outside it (hold) stay as they are.
const pinned = CIRCUITS.map((circuit, index) => ({ key: circuit.consensusKey, sha256: verified[index].vkHash }));
const pinnedCanonical = CIRCUITS.map((circuit, index) => ({
  key: circuit.consensusKey,
  sha256: canonicalVerificationKeySha256(JSON.parse(Buffer.from(verified[index].vkBytes).toString("utf8"))),
}));
const updatedSource = replacePinnedVerificationKeyHashes(source, pinnedCanonical, keySet.canonicalHashes);
const updatedKeyFilesSource = replacePinnedVerificationKeyHashes(keyFilesSource, pinned, keySet.fileHashes);
const pinnedArtifacts = CIRCUITS.map((circuit, index) => ({
  key: circuit.consensusKey,
  wasm: { file: circuit.wasmFile, bytes: provingFiles[index].wasm.length, sha256: sha256(provingFiles[index].wasm) },
  zkey: {
    file: keySet.zkeyFile(circuit),
    bytes: provingFiles[index].zkey.length,
    sha256: sha256(provingFiles[index].zkey),
  },
}));
const updatedArtifactsSource = replacePinnedProofArtifacts(artifactsSource, pinnedArtifacts, keySet.artifacts);
// Rehearsal keys also join the list of those that mainnet refuses for good.
const refusedPath = resolve(targetRoot, "packages/zsat-core/src/params/refused-proof-keys.mjs");
const refusedSource = await readFile(refusedPath, "utf8");
const newDigests = [pinned, pinnedCanonical, pinnedArtifacts.map(({ zkey }) => zkey)].flat().map((pin) => pin.sha256);
const updatedRefusedSource =
  keySet.name === "rehearsal" ? addRefusedRehearsalKeys(refusedSource, newDigests) : refusedSource;
// The claim-owner key is also a value of each parameter document; its hash waits for fix-parameters.mjs.
const claimOwnerKey = pinnedCanonical.find(({ key }) => key === "claimOwner").sha256;
const networks = networksWithKeySet(keySet.name);
const updatedDocuments = await Promise.all(
  networks.map(async (network) => {
    const path = parameterDocumentPath(targetRoot, network);
    return [path, replaceParameter(await readFile(path, "utf8"), CLAIM_OWNER_KEY_PARAMETER, `\`${claimOwnerKey}\``)];
  }),
);
// Every check has passed and every new source text exists; only now is anything written.
for (const [index, circuit] of CIRCUITS.entries()) {
  const dir = resolve(targetRoot, "e2e1/build", keySet.name, circuit.id);
  await mkdir(dir, { recursive: true });
  await writeFile(resolve(dir, "verification_key.json"), provingFiles[index].vk);
  await writeFile(resolve(dir, circuit.wasmFile), provingFiles[index].wasm);
  await writeFile(resolve(dir, keySet.zkeyFile(circuit)), provingFiles[index].zkey);
}
await writeFile(consensusPath, updatedSource);
await writeFile(keyFilesPath, updatedKeyFilesSource);
await writeFile(artifactsPath, updatedArtifactsSource);
await writeFile(refusedPath, updatedRefusedSource);
if (updatedSealedRecord !== null) await writeFile(sealedRecordPath, updatedSealedRecord);
for (const [path, text] of updatedDocuments) await writeFile(path, text);
console.log(
  "Pinned verification key file hashes:\n" + pinned.map(({ key, sha256 }) => `  ${key}: "${sha256}",`).join("\n"),
);
console.log(
  "Pinned verification key canonical hashes:\n" +
    pinnedCanonical.map(({ key, sha256 }) => `  ${key}: "${sha256}",`).join("\n"),
);
console.log(
  "Pinned proving files:\n" +
    pinnedArtifacts
      .flatMap(({ key, wasm, zkey }) =>
        [wasm, zkey].map((pin) => `  ${key}: ${pin.file} ${pin.bytes} bytes ${pin.sha256}`),
      )
      .join("\n"),
);
console.log(
  `Each circuit's verification key, wasm and final zkey are in build/${keySet.name}/<circuit>/ under their pinned ` +
    "names. " +
    "The development keys in build/<circuit>/ are unchanged, so regtest and signet nodes still start.",
);
console.log(
  `The claim-owner key is in the parameter documents of ${networks.join(" and ") || "no network"}. Their hashes ` +
    "are not set yet: run ceremony/fix-parameters.mjs for each network once its other values are in the code.",
);
console.log("Serve those wasm and zkey files to the wallet, rebuild the browser bundles and run npm run check.");
// snarkjs keeps curve worker threads alive; exit explicitly once the work is done.
process.exit(0);

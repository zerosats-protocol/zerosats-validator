// Step 4 (each participant, on their own machine): add one contribution to every circuit's zkey chain.
// The secret is 64 bytes from the operating system RNG, optionally mixed with text the participant types. It
// exists only in memory for the duration of this process and is never written to disk or printed.
// Usage: node ceremony/contribute.mjs --in=<round dir> --out=<new round dir> --name=<public alias> [--extra]
import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import {
  CIRCUITS,
  PARTICIPANT_NAME_RULE,
  capturingLogger,
  isParticipantName,
  parseArgs,
  sha256File,
  zKey,
  zkeyName,
} from "./lib.mjs";
import { attestationText } from "./statements.mjs";

const args = parseArgs(process.argv.slice(2), ["in", "out", "name"]);
const inDir = resolve(args.in);
const outDir = resolve(args.out);
const name = args.name.trim();
if (!isParticipantName(name)) throw new TypeError(`--name must be ${PARTICIPANT_NAME_RULE}`);

// The coordinator publishes manifest.json beside each round; a participant only builds on the published files.
const manifest = JSON.parse(await readFile(resolve(inDir, "manifest.json"), "utf8"));
for (const circuit of CIRCUITS) {
  const actual = await sha256File(resolve(inDir, zkeyName(circuit.id)));
  if (manifest.zkeys?.[circuit.id] !== actual)
    throw new Error(`${circuit.id} input zkey does not match the published round manifest`);
}

let extra = "";
if (args.extra) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  extra = await rl.question("Type any random text (not saved), then Enter: ");
  rl.close();
}

await mkdir(outDir, { recursive: true });
const contributionHashes = {};
const zkeys = {};
for (const circuit of CIRCUITS) {
  // A fresh secret per circuit: snarkjs hashes the entropy string with BLAKE2b before deriving the scalar.
  const entropy = randomBytes(64).toString("hex") + extra;
  const logger = capturingLogger({ echo: false });
  const hash = await zKey.contribute(
    resolve(inDir, zkeyName(circuit.id)),
    resolve(outDir, zkeyName(circuit.id)),
    name,
    entropy,
    logger,
  );
  if (!hash) throw new Error(`contribution to ${circuit.id} failed: ${logger.errors.join("; ")}`);
  contributionHashes[circuit.id] = Buffer.from(hash).toString("hex");
  zkeys[circuit.id] = await sha256File(resolve(outDir, zkeyName(circuit.id)));
}
extra = "";

// The coordinator's step takes only this text back, byte for byte (record-statement.mjs).
const text = attestationText({ participant: name, previousRound: manifest.round, contributionHashes, zkeys });
await writeFile(resolve(outDir, "attestation.txt"), text);
console.log(text);
console.log(
  "Say in public that this contribution is yours: without that the ceremony cannot show who took part. Either",
);
console.log("sign attestation.txt with an SSH key that you have published:");
console.log("  ssh-keygen -Y sign -f <your private key> -n zsat-ceremony attestation.txt");
console.log("or post both contribution hashes in a place that is known to be yours.");
console.log("Send the output folder to the coordinator, with attestation.txt.sig and the address of your key, or the");
console.log(
  "address of your post. Never send the private key. After the ceremony check the final record for your hashes.",
);
// snarkjs keeps curve worker threads alive; exit explicitly once the work is done.
process.exit(0);

// Step 4 (each participant, on their own machine): add one contribution to every circuit's zkey chain.
// The secret is 64 bytes from the operating system RNG, optionally mixed with text the participant types. It
// exists only in memory for the duration of this process and is never written to disk or printed.
// Usage: node ceremony/contribute.mjs --in=<round dir> --out=<new round dir> --name=<public alias> [--extra]
import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { CIRCUITS, capturingLogger, parseArgs, sha256File, zKey, zkeyName } from "./lib.mjs";

const args = parseArgs(process.argv.slice(2), ["in", "out", "name"]);
const inDir = resolve(args.in);
const outDir = resolve(args.out);
const name = args.name.trim();
if (!/^[\x20-\x7e]{1,64}$/.test(name)) throw new TypeError("--name must be 1-64 printable ASCII characters");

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
const attestation = [`ZSAT ceremony contribution`, `participant: ${name}`, `previous round: ${manifest.round}`, ""];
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
  const hex = Buffer.from(hash).toString("hex");
  attestation.push(`${circuit.id} contribution hash: ${hex}`);
  attestation.push(`${circuit.id} output zkey sha256: ${await sha256File(resolve(outDir, zkeyName(circuit.id)))}`);
}
extra = "";

const text = attestation.join("\n") + "\n";
await writeFile(resolve(outDir, "attestation.txt"), text);
console.log(text);
console.log("Send the whole output folder to the coordinator. Publish attestation.txt yourself (signed if you can),");
console.log("and after the ceremony check that your contribution hashes appear in the final transcript.");
// snarkjs keeps curve worker threads alive; exit explicitly once the work is done.
process.exit(0);

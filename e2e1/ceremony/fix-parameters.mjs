// Step 7b (developer, in the validator repository, after pin.mjs): bring one network's parameter document and its hash
// to the values that are in the code. Fill in the launch values in packages/zsat-core/src/params/consensus.mjs first;
// this reads them from there, so a value is typed once. While one is open the document keeps its TBD note and the
// hash stays empty, and the network refuses to start.
// Usage: node ceremony/fix-parameters.mjs --network=<name> [--write] [--target=<repository root>]
// Without --write it only prints what it would write.
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { E2E1_ROOT, parseArgs } from "./lib.mjs";
import { parameterDocumentPath, parameterDocumentWith, replaceParameterHash } from "./parameter-documents.mjs";

const args = parseArgs(process.argv.slice(2), ["network"]);
const root = typeof args.target === "string" ? resolve(args.target) : resolve(E2E1_ROOT, "..");
const core = (file) => resolve(root, "packages/zsat-core/src", file);
const { parameterDocumentRows } = await import(pathToFileURL(core("rules/rule-documents.mjs")).href);

const documentPath = parameterDocumentPath(root, args.network);
const hashesPath = core("params/upgrade-rule-hashes.mjs");
const [text, hashesSource] = await Promise.all([documentPath, hashesPath].map((path) => readFile(path, "utf8")));
const document = parameterDocumentWith(text, parameterDocumentRows(args.network));
const updatedHashesSource = replaceParameterHash(hashesSource, args.network, document.hash);

if (args.write === true) {
  await writeFile(documentPath, document.text);
  await writeFile(hashesPath, updatedHashesSource);
}
console.log(document.text);
if (document.open.length > 0)
  console.log(`Still open, so no hash:\n${document.open.map((name) => `  ${name}`).join("\n")}`);
else console.log(`SHA-256 ${document.hash}`);
console.log(args.write === true ? "Written." : "Nothing written; add --write.");
// snarkjs keeps curve worker threads alive; exit explicitly once the work is done.
process.exit(0);

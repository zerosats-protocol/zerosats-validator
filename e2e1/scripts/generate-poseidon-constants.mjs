// Writes the BN254 Poseidon constants (circomlib's, widths t = 2..7, i.e. 1 to 6 inputs) into zsat-core, so the
// browser and Node hash with @noble/curves instead of circomlibjs. Run: node scripts/generate-poseidon-constants.mjs
// [--check]. --check fails if the committed file differs from what circomlibjs's constants produce.
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import {
  POSEIDON_FULL_ROUNDS,
  POSEIDON_PARTIAL_ROUNDS_BY_INPUT_COUNT,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";

const require = createRequire(import.meta.url);
// circomlibjs does not export its package.json; its root is the nearest directory above its entry that has one.
let circomlibRoot = dirname(require.resolve("circomlibjs"));
while (!existsSync(resolve(circomlibRoot, "package.json"))) {
  const parent = dirname(circomlibRoot);
  if (parent === circomlibRoot) throw new Error("circomlibjs package root not found");
  circomlibRoot = parent;
}
const target = resolve(import.meta.dirname, "../../packages/zsat-core/src/params/poseidon-constants.mjs");

const { C, M } = JSON.parse(await readFile(resolve(circomlibRoot, "src/poseidon_constants.json"), "utf8"));
const decimal = (value) => BigInt(value).toString();
const widths = [];
POSEIDON_PARTIAL_ROUNDS_BY_INPUT_COUNT.forEach((roundsPartial, inputCountIndex) => {
  const width = inputCountIndex + 2;
  const roundConstants = C[inputCountIndex].map(decimal);
  if (roundConstants.length !== (POSEIDON_FULL_ROUNDS + roundsPartial) * width) {
    throw new Error(`unexpected constant count for t=${width}`);
  }
  const mds = M[inputCountIndex].map((row) => row.map(decimal));
  widths.push(`  Object.freeze({
    roundConstants: ${JSON.stringify(roundConstants)},
    mds: ${JSON.stringify(mds)},
  }),`);
});
const rawSource = `// Generated from circomlibjs/src/poseidon_constants.json by the e2e1 package's
// scripts/generate-poseidon-constants.mjs; do not edit. Entry i is for i + 1 inputs (width t = i + 2): round constants
// flattened round by round, t per round, and the t x t MDS matrix. Round counts and the S-box are in consensus.mjs.
export const POSEIDON_CONSTANTS_BY_INPUT_COUNT = Object.freeze([
${widths.join("\n")}
]);
`;
// Formatted like the rest of zsat-core, so format:check and the sha256 pin cover the same bytes.
const prettier = await import("prettier");
const formatted = await prettier.format(rawSource, { parser: "babel", printWidth: 120 });
if (process.argv.includes("--check")) {
  const committed = await readFile(target, "utf8");
  if (committed !== formatted) throw new Error("poseidon-constants.mjs differs from circomlibjs's constants");
  process.stdout.write("poseidon constants match circomlibjs\n");
} else {
  await writeFile(target, formatted);
  process.stdout.write(`wrote ${target}\n`);
}

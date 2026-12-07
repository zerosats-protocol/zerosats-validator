import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const packagePath = resolve(import.meta.dirname, "../../packages/zsat-core/package.json");
const corePackage = JSON.parse(await readFile(packagePath, "utf8"));
const approved = new Map([
  ["@noble/curves", { version: "2.4.0", reason: "BN254 point validation and secp256k1 Schnorr signatures." }],
  ["@noble/hashes", { version: "2.4.0", reason: "Browser-safe SHA-256 for consensus hashes and state roots." }],
  [
    "circomlibjs",
    {
      version: "0.1.7",
      reason: "Reference Poseidon: its constants are generated into params and its hashes check the @noble one.",
    },
  ],
  ["snarkjs", { version: "0.7.6", reason: "Groth16 proof verification for consensus proof statements." }],
]);
const transitiveRationales = [
  "wasmbuilder and wasmcurves remain locked transitively under ffjavascript used by snarkjs (and the reference",
  "circomlibjs); Poseidon itself runs on @noble/curves.",
  "snarkjs needs BN254 curve arithmetic for Groth16 verification. Core does not import either package directly.",
];

const dependencies = corePackage.dependencies ?? {};
const violations = [];
for (const [name, version] of Object.entries(dependencies)) {
  const entry = approved.get(name);
  if (!entry || entry.version !== version) {
    violations.push(`${name}@${version} is not in the pinned core dependency allowlist`);
  }
}
for (const name of approved.keys()) {
  if (!(name in dependencies)) violations.push(`${name} is approved but missing from core dependencies`);
}

if (violations.length) {
  process.stderr.write(`${violations.join("\n")}\n`);
  process.exitCode = 1;
} else {
  for (const [name, entry] of approved) {
    process.stdout.write(`${name}@${entry.version}: ${entry.reason}\n`);
  }
  process.stdout.write(`${transitiveRationales.join(" ")}\n`);
}

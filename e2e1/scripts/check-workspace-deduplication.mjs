import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "../..");
const lock = JSON.parse(await readFile(resolve(root, "package-lock.json"), "utf8"));
const singletonPackages = ["snarkjs", "@noble/curves"];
const violations = [];

for (const name of singletonPackages) {
  const suffix = `/node_modules/${name}`;
  const paths = Object.keys(lock.packages ?? {}).filter(
    (path) => path === `node_modules/${name}` || path.endsWith(suffix),
  );
  if (paths.length !== 1) {
    violations.push(`${name} has ${paths.length} installed instances: ${paths.join(", ") || "none"}`);
    continue;
  }
  const version = lock.packages[paths[0]].version;
  process.stdout.write(`${name}@${version}: one workspace installation (${paths[0]})\n`);
}

for (const [name, specifier] of [
  ["snarkjs", "snarkjs"],
  ["@noble/curves", "@noble/curves/bn254.js"],
]) {
  const rootRequire = createRequire(resolve(root, "package.json"));
  const e2eRequire = createRequire(resolve(root, "e2e1/package.json"));
  const coreRequire = createRequire(resolve(root, "packages/zsat-core/package.json"));
  const resolved = [rootRequire.resolve(specifier), e2eRequire.resolve(specifier), coreRequire.resolve(specifier)];
  if (new Set(resolved).size !== 1) {
    violations.push(`${name} resolves to multiple physical files: ${resolved.join(", ")}`);
  }
}

if (violations.length) {
  process.stderr.write(`${violations.join("\n")}\n`);
  process.exitCode = 1;
}

// Step 1 (coordinator, and anyone auditing): compile every ceremony circuit with the pinned compiler and record the
// SHA-256 of each R1CS, which must be the frozen circuit's (lib.mjs). The ceremony is only meaningful if anyone can
// rebuild byte-identical R1CS files.
// Usage: node ceremony/build.mjs --out=<dir> [--expect=<manifest.json>]
import { spawnSync } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { CIRCUITS, E2E1_ROOT, parseArgs, readJson, sha256File, writeJson } from "./lib.mjs";

const args = parseArgs(process.argv.slice(2), ["out"]);
const outDir = resolve(args.out);
const circom = resolve(E2E1_ROOT, "node_modules/.bin/circom2");
const circomVersion = JSON.parse(
  await readFile(resolve(E2E1_ROOT, "node_modules/circom2/package.json"), "utf8"),
).version;
const circomlibVersion = JSON.parse(
  await readFile(resolve(E2E1_ROOT, "node_modules/circomlib/package.json"), "utf8"),
).version;

const circuits = [];
for (const circuit of CIRCUITS) {
  const dir = resolve(outDir, circuit.id);
  await mkdir(dir, { recursive: true });
  const result = spawnSync(
    circom,
    [circuit.source, "--O2", "--r1cs", "--wasm", "--sym", "-l", "node_modules", "-o", dir],
    { cwd: E2E1_ROOT, encoding: "utf8" },
  );
  if (result.status !== 0) throw new Error(`circom failed for ${circuit.id}:\n${result.stderr}`);
  circuits.push({
    id: circuit.id,
    source: circuit.source,
    sourceSha256: await sha256File(resolve(E2E1_ROOT, circuit.source)),
    r1csSha256: await sha256File(resolve(dir, circuit.r1cs)),
  });
}

for (const [index, circuit] of CIRCUITS.entries()) {
  if (circuits[index].r1csSha256 !== circuit.r1csSha256) {
    throw new Error(
      `${circuit.id}: compiles to ${circuits[index].r1csSha256}, not to the frozen ${circuit.r1csSha256}`,
    );
  }
}

const manifest = { compiler: { circom2: circomVersion, circomlib: circomlibVersion, flags: "--O2" }, circuits };
await writeJson(resolve(outDir, "build-manifest.json"), manifest);
console.log(JSON.stringify(manifest, null, 2));

if (typeof args.expect === "string") {
  const expected = await readJson(resolve(args.expect));
  for (const row of circuits) {
    const want = expected.circuits.find((item) => item.id === row.id);
    if (!want || want.r1csSha256 !== row.r1csSha256)
      throw new Error(`R1CS for ${row.id} does not match the published manifest`);
  }
  console.log("R1CS files match the published manifest.");
}
// snarkjs keeps curve worker threads alive; exit explicitly once the work is done.
process.exit(0);

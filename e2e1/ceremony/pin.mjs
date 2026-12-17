// Step 7 (developer, in the validator repository): install the sealed verification keys and pin their SHA-256 in
// consensus. After this, `npm run check:verification-keys` must pass and every node rejects any other key.
// Usage: node ceremony/pin.mjs --ceremony=<dir> --build=<rebuilt dir> --ptau=<file>
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { CIRCUITS, E2E1_ROOT, parseArgs, readJson, replacePinnedVerificationKeyHashes } from "./lib.mjs";
import { verifyFinalKey } from "./audit.mjs";

const args = parseArgs(process.argv.slice(2), ["ceremony", "build", "ptau"]);
const ceremonyDir = resolve(args.ceremony);
const transcript = await readJson(resolve(ceremonyDir, "transcript.json"));
if (!transcript.beacon || !transcript.final) throw new Error("ceremony is not sealed yet");

const consensusPath = resolve(E2E1_ROOT, "../packages/zsat-core/src/params/verification-key-files.mjs");
const source = await readFile(consensusPath, "utf8");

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
// Only this ceremony's entries change; entries of circuits outside it (hold) stay as they are.
const pinned = CIRCUITS.map((circuit, index) => ({ key: circuit.consensusKey, sha256: verified[index].vkHash }));
const updatedSource = replacePinnedVerificationKeyHashes(source, pinned);
for (const [index, circuit] of CIRCUITS.entries()) {
  const target = resolve(E2E1_ROOT, "build", circuit.id, "verification_key.json");
  await mkdir(resolve(target, ".."), { recursive: true });
  await writeFile(target, verified[index].vkBytes);
}
await writeFile(consensusPath, updatedSource);
console.log("Pinned:\n" + pinned.map(({ key, sha256 }) => `  ${key}: "${sha256}",`).join("\n"));
console.log("Also copy each final/<circuit>.zkey to the prover build directories and rebuild the browser bundles.");
// snarkjs keeps curve worker threads alive; exit explicitly once the work is done.
process.exit(0);

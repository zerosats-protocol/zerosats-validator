// Each circuit source compiles to its own pinned result: the circuits behind the rehearsal's proof keys, and the
// TRANSFER circuit regtest and signet keep, which their development key belongs to. docs/REHEARSAL-NODE.md ("Check the
// keys against the circuits") goes on from the R1CS files to the zkeys and the verification keys.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { proofArtifactsFor } from "../../packages/zsat-core/src/params/proof-artifacts.mjs";

const run = promisify(execFile);
const E2E1_ROOT = resolve(import.meta.dirname, "..");
const CIRCUITS = [
  {
    name: "claim-owner (every network)",
    source: "circuits/claim_owner.circom",
    r1csSha256: "e59975dfc448ba0d66fe8e021213a20dd5d3866eb868473abc0ff4a0698e9995",
    networks: ["rehearsal", "signet", "regtest"],
    artifact: "claimOwner",
  },
  {
    name: "TRANSFER of the rehearsal",
    source: "circuits/transfer2x2-referral.circom",
    r1csSha256: "90988f78c85a1231fb2fd2a9634ddd77a9a3325002a2d6ba1ff3b8c6f4f53d80",
    networks: ["rehearsal"],
    artifact: "transfer2x2Referral",
  },
  {
    name: "TRANSFER of signet and regtest",
    source: "circuits/development/transfer2x2-referral.circom",
    r1csSha256: "f46f5b2621e590a8cad2b0c6d7f42d3f244d84305a4425c1002471a30126846e",
    networks: ["signet", "regtest"],
    artifact: "transfer2x2Referral",
  },
];
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function compile(t, source) {
  const out = await mkdtemp(join(tmpdir(), "zsat-circuit-freeze-"));
  t.after(() => rm(out, { recursive: true, force: true }));
  await run(
    resolve(E2E1_ROOT, "node_modules/.bin/circom2"),
    [source, "--O2", "--r1cs", "--wasm", "-l", "node_modules", "-l", "circuits", "-o", out],
    { cwd: E2E1_ROOT },
  );
  const name = source.split("/").at(-1).replace(".circom", "");
  return {
    r1cs: await readFile(join(out, `${name}.r1cs`)),
    wasm: await readFile(join(out, `${name}_js/${name}.wasm`)),
  };
}

for (const { name, source, r1csSha256, networks, artifact } of CIRCUITS) {
  test(`${name}: the source compiles to the pinned R1CS and to the wasm its networks pin`, async (t) => {
    const { r1cs, wasm } = await compile(t, source);
    assert.equal(sha256(r1cs), r1csSha256);
    for (const network of networks) {
      const pinned = proofArtifactsFor(network)[artifact].wasm;
      assert.deepEqual([wasm.length, sha256(wasm)], [pinned.bytes, pinned.sha256], network);
    }
  });
}

test("build:referral-transfer, which makes development keys, compiles the development circuit", async () => {
  const { scripts } = JSON.parse(await readFile(resolve(E2E1_ROOT, "package.json"), "utf8"));
  assert.ok(scripts["build:referral-transfer"].includes(" circuits/development/transfer2x2-referral.circom "));
});

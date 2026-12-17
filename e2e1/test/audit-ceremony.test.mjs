import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { CIRCUITS, E2E1_ROOT } from "../ceremony/lib.mjs";
import { VERIFICATION_KEY_SHA256 } from "../../packages/zsat-core/src/params/verification-key-files.mjs";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const blockHash = "ab".repeat(32);
const participant = { index: 1, name: "test participant", hash: "12".repeat(64) };
const beacon = { index: 2, name: "test beacon", hash: "34".repeat(64), beaconHash: blockHash };
const vkBytes = JSON.stringify({ protocol: "test fixture" }, null, 1) + "\n";

async function fixture(contributions = [participant, beacon]) {
  contributions = structuredClone(contributions);
  const dir = await mkdtemp(join(tmpdir(), "zsat-ceremony-test-"));
  const transcript = {
    phase1: { sha256: hash("phase1 fixture") },
    build: { circuits: [] },
    announcedBeaconHeight: 200,
    beacon: { blockHeight: 200, blockHash },
    final: {},
  };
  await mkdir(resolve(dir, "final"));
  await writeFile(resolve(dir, "phase1.ptau"), "phase1 fixture");
  for (const circuit of CIRCUITS) {
    await mkdir(resolve(dir, circuit.id));
    await writeFile(resolve(dir, circuit.id, circuit.r1cs), "r1cs fixture");
    transcript.build.circuits.push({ id: circuit.id, r1csSha256: hash("r1cs fixture") });
    await writeFile(resolve(dir, "final", `${circuit.id}.zkey`), "zkey fixture");
    await writeFile(resolve(dir, "final", `${circuit.id}.verification_key.json`), vkBytes);
    transcript.final[circuit.id] = {
      zkeySha256: hash("zkey fixture"),
      verificationKeySha256: VERIFICATION_KEY_SHA256[circuit.consensusKey],
      contributions,
    };
  }
  await writeFile(resolve(dir, "build-manifest.json"), JSON.stringify(transcript.build));
  await writeFile(resolve(dir, "transcript.json"), JSON.stringify(transcript));
  const libUrl = pathToFileURL(resolve(E2E1_ROOT, "ceremony/lib.mjs")).href;
  // Stub only cryptographic operations: exercise the actual CLI checks with deterministic public fixtures.
  await writeFile(
    resolve(dir, "mock.mjs"),
    `
    import { createRequire } from 'node:module';
    const require = createRequire(${JSON.stringify(libUrl)});
    const snarkjs = require('snarkjs');
    const zKey = { ...snarkjs.zKey };
    require.cache[require.resolve('snarkjs')].exports = { ...snarkjs, zKey };
    zKey.verifyFromR1cs = async (r, p, z, logger) => {
      for (const entry of ${JSON.stringify(contributions)}) {
        logger.info('contribution #' + entry.index + ' ' + entry.name + ': ' + entry.hash);
        if (entry.beaconHash) logger.info('Beacon generator: ' + entry.beaconHash);
      }
      return true;
    };
    zKey.exportVerificationKey = async () => ({ protocol: 'test fixture' });
    zKey.beacon = async () => { throw new Error('TEST_BEACON_REACHED'); };
  `,
  );
  return { dir, transcript };
}

function run(script, dir, extra = []) {
  return spawnSync(
    process.execPath,
    [
      "--import",
      resolve(dir, "mock.mjs"),
      resolve(E2E1_ROOT, "ceremony", script),
      `--ceremony=${dir}`,
      `--build=${dir}`,
      `--ptau=${resolve(dir, "phase1.ptau")}`,
      ...extra,
    ],
    { encoding: "utf8" },
  );
}

test("verify-all rejects transcript/pins unrelated to the verified zkey VK", async () => {
  const { dir } = await fixture();
  const result = run("verify-all.mjs", dir);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /verification key.*(transcript|zkey)/);
});

test("verify-all rejects a beacon-only chain", async () => {
  const { dir } = await fixture([{ ...beacon, index: 1 }]);
  const result = run("verify-all.mjs", dir);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /secret contribution/);
});

test("beacon refuses zero contributions before invoking the beacon operation", async () => {
  const { dir, transcript } = await fixture([]);
  delete transcript.beacon;
  delete transcript.final;
  await writeFile(resolve(dir, "transcript.json"), JSON.stringify(transcript));
  await mkdir(resolve(dir, "rounds/0000"), { recursive: true });
  const manifest = { zkeys: {}, contributions: {} };
  for (const circuit of CIRCUITS) {
    manifest.zkeys[circuit.id] = hash("zkey fixture");
    manifest.contributions[circuit.id] = [];
    await writeFile(resolve(dir, "rounds/0000", `${circuit.id}.zkey`), "zkey fixture");
  }
  await writeFile(resolve(dir, "rounds/0000/manifest.json"), JSON.stringify(manifest));
  const result = run("beacon.mjs", dir, ["--last=0000", "--block-height=200", `--block-hash=${blockHash}`]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /secret contribution/);
  assert.doesNotMatch(result.stderr, /TEST_BEACON_REACHED/);
});

async function runFinalCheck(dir, transcript, pinnedHash = hash(vkBytes)) {
  const auditUrl = pathToFileURL(resolve(E2E1_ROOT, "ceremony/audit.mjs")).href;
  await writeFile(
    resolve(dir, "check.mjs"),
    `
    import { verifyFinalKey } from ${JSON.stringify(auditUrl)};
    const result = await verifyFinalKey(${JSON.stringify({
      circuit: CIRCUITS[0],
      ceremonyDir: dir,
      buildDir: dir,
      ptauPath: resolve(dir, "phase1.ptau"),
      transcript,
      pinnedHash,
    })});
    console.log(JSON.stringify(result));
    process.exit(0);
  `,
  );
  return spawnSync(process.execPath, ["--import", resolve(dir, "mock.mjs"), resolve(dir, "check.mjs")], {
    encoding: "utf8",
  });
}

test("verified final key accepts one secret contribution and exact exported VK bytes", async () => {
  const { dir, transcript } = await fixture();
  transcript.final[CIRCUITS[0].id].verificationKeySha256 = hash(vkBytes);
  const result = await runFinalCheck(dir, transcript);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    contributions: [participant, beacon],
    vkBytes,
    vkHash: hash(vkBytes),
  });
});

for (const [name, change, expected] of [
  [
    "published VK replacement",
    async (dir) => {
      await writeFile(resolve(dir, "final", `${CIRCUITS[0].id}.verification_key.json`), "{}\n");
    },
    /verification key file differs from verified zkey/,
  ],
  [
    "zkey replacement",
    async (dir) => {
      await writeFile(resolve(dir, "final", `${CIRCUITS[0].id}.zkey`), "replaced");
    },
    /final zkey file differs/,
  ],
  [
    "R1CS replacement",
    async (dir) => {
      await writeFile(resolve(dir, CIRCUITS[0].id, CIRCUITS[0].r1cs), "replaced");
    },
    /R1CS differs/,
  ],
  [
    "phase-1 replacement",
    async (dir) => {
      await writeFile(resolve(dir, "phase1.ptau"), "replaced");
    },
    /phase-1 file differs/,
  ],
  [
    "participant hash replacement",
    async (dir, transcript) => {
      transcript.final[CIRCUITS[0].id].contributions[0].hash = "ff".repeat(64);
    },
    /CEREMONY_CONTRIBUTIONS/,
  ],
  [
    "beacon mismatch",
    async (dir, transcript) => {
      transcript.beacon.blockHash = "ff".repeat(32);
    },
    /CEREMONY_BEACON/,
  ],
]) {
  test(`final verification rejects ${name}`, async () => {
    const { dir, transcript } = await fixture();
    transcript.final[CIRCUITS[0].id].verificationKeySha256 = hash(vkBytes);
    await change(dir, transcript);
    const result = await runFinalCheck(dir, transcript);
    assert.equal(result.status, 1);
    assert.match(result.stderr, expected);
  });
}

test("final verification rejects mismatched consensus pin", async () => {
  const { dir, transcript } = await fixture();
  transcript.final[CIRCUITS[0].id].verificationKeySha256 = hash(vkBytes);
  const result = await runFinalCheck(dir, transcript, "00".repeat(32));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /consensus pins a different verification key/);
});

test("pin rejects an unrelated VK on the last circuit before any installed files change", async () => {
  const { dir, transcript } = await fixture();
  for (const circuit of CIRCUITS.slice(0, -1)) {
    transcript.final[circuit.id].verificationKeySha256 = hash(vkBytes);
  }
  await writeFile(resolve(dir, "transcript.json"), JSON.stringify(transcript));
  const paths = [
    resolve(E2E1_ROOT, "../packages/zsat-core/src/params/verification-key-files.mjs"),
    ...CIRCUITS.map((circuit) => resolve(E2E1_ROOT, "build", circuit.id, "verification_key.json")),
  ];
  // A future regression must never let this CLI test write to the real installation.
  await appendFile(
    resolve(dir, "mock.mjs"),
    `
    import fsPromises from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    fsPromises.writeFile = async () => { throw new Error('TEST_INSTALL_WRITE'); };
    fsPromises.mkdir = async () => { throw new Error('TEST_INSTALL_WRITE'); };
    syncBuiltinESMExports();
  `,
  );
  const before = await Promise.all(paths.map((path) => readFile(path)));
  const result = run("pin.mjs", dir);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /transfer2x2-referral: verification key exported from zkey differs from transcript/);
  assert.deepEqual(await Promise.all(paths.map((path) => readFile(path))), before);
});

// Boundary checks share the exact functions used before sealing and during final verification.
const { requireSecretContributions, verifySealedContributions } = await import("../ceremony/audit.mjs");

test("sealing rejects invalid blockHash even when the final beaconHash matches", () => {
  for (const invalidHash of [undefined, null, "", "a".repeat(63), "a".repeat(65), "g".repeat(64), 123]) {
    assert.throws(() => verifySealedContributions([participant, { ...beacon, beaconHash: invalidHash }], invalidHash), {
      message: "CEREMONY_BLOCK_HASH: beacon blockHash must be 64 hex characters",
    });
  }
});

test("sealing rejects missing, undefined or empty final beaconHash", () => {
  for (const finalContribution of [participant, { ...beacon, beaconHash: undefined }, { ...beacon, beaconHash: "" }]) {
    assert.throws(() => verifySealedContributions([participant, finalContribution], blockHash), {
      message: "CEREMONY_BEACON: final key is not sealed by the announced beacon",
    });
  }
});

test("sealing rejects a final beaconHash unequal to the beacon record", () => {
  assert.throws(() => verifySealedContributions([participant, beacon], "ff".repeat(32)), {
    message: "CEREMONY_BEACON: final key is not sealed by the announced beacon",
  });
});

test("final verification rejects beacon height different from the announced height", async () => {
  const { dir, transcript } = await fixture();
  transcript.final[CIRCUITS[0].id].verificationKeySha256 = hash(vkBytes);
  transcript.beacon.blockHeight = 201;
  const result = await runFinalCheck(dir, transcript);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /CEREMONY_BEACON_HEIGHT: beacon blockHeight must equal announcedBeaconHeight/);
});

test("sealing rejects an empty chain and a chain containing only public beacons", () => {
  assert.throws(() => requireSecretContributions([]), /CEREMONY_SECRET_REQUIRED/);
  assert.throws(() => requireSecretContributions([beacon]), /CEREMONY_SECRET_REQUIRED/);
  assert.throws(() => verifySealedContributions([], blockHash), /CEREMONY_SECRET_REQUIRED/);
  assert.throws(
    () => verifySealedContributions([beacon, { ...beacon, index: 2 }], blockHash),
    /CEREMONY_SECRET_REQUIRED/,
  );
});

test("sealing rejects replacement or omission of a previous participant", () => {
  assert.throws(
    () => verifySealedContributions([participant, beacon], blockHash, [{ ...participant, hash: "ff".repeat(64) }]),
    /CEREMONY_CONTRIBUTIONS/,
  );
  assert.throws(
    () => verifySealedContributions([participant, beacon], blockHash, [participant, { ...participant, index: 2 }]),
    /CEREMONY_CONTRIBUTIONS/,
  );
});

// Project decision: the mainnet launch ceremony covers claim-owner and transfer2x2-referral only; hold waits for its
// own ceremony, so pinning the launch keys must leave the hold entry untouched.
const { replacePinnedVerificationKeyHashes } = await import("../ceremony/lib.mjs");
const consensusSourcePath = resolve(E2E1_ROOT, "../packages/zsat-core/src/params/verification-key-files.mjs");

test("the launch ceremony covers claim-owner and transfer2x2-referral, not hold", () => {
  assert.deepEqual(
    CIRCUITS.map((circuit) => circuit.id),
    ["claim-owner", "transfer2x2-referral"],
  );
  assert.equal(typeof VERIFICATION_KEY_SHA256.hold, "string");
});

test("pinning the launch keys rewrites only their entries and keeps hold and its comment", async () => {
  const source = await readFile(consensusSourcePath, "utf8");
  const updated = replacePinnedVerificationKeyHashes(source, [
    { key: "claimOwner", sha256: "11".repeat(32) },
    { key: "transfer2x2Referral", sha256: "22".repeat(32) },
  ]);
  assert.match(updated, new RegExp(`  claimOwner: "${"11".repeat(32)}",\n`));
  assert.match(updated, new RegExp(`  transfer2x2Referral: "${"22".repeat(32)}",\n`));
  assert.ok(updated.includes(`  hold: "${VERIFICATION_KEY_SHA256.hold}",\n`));
  assert.ok(updated.includes("// chat-01 hold.circom"));
  // Nothing outside the two entries changes, including the same-named entries of VERIFICATION_KEY_CANONICAL_SHA256.
  const pinnedLine = (key, sha256) => `  ${key}: "${sha256}",`;
  const expected = source
    .replace(pinnedLine("claimOwner", VERIFICATION_KEY_SHA256.claimOwner), pinnedLine("claimOwner", "11".repeat(32)))
    .replace(
      pinnedLine("transfer2x2Referral", VERIFICATION_KEY_SHA256.transfer2x2Referral),
      pinnedLine("transfer2x2Referral", "22".repeat(32)),
    );
  assert.notEqual(expected, source);
  assert.equal(updated, expected);
});

test("pinning refuses a missing or duplicated entry and a malformed hash", async () => {
  const source = await readFile(consensusSourcePath, "utf8");
  assert.throws(() => replacePinnedVerificationKeyHashes(source, [{ key: "noSuchCircuit", sha256: "33".repeat(32) }]), {
    message: "noSuchCircuit: expected one pinned entry in VERIFICATION_KEY_SHA256, found 0",
  });
  const duplicated = source.replace(
    `  hold: "${VERIFICATION_KEY_SHA256.hold}",`,
    `  hold: "${VERIFICATION_KEY_SHA256.hold}",\n  hold: "${VERIFICATION_KEY_SHA256.hold}",`,
  );
  assert.throws(() => replacePinnedVerificationKeyHashes(duplicated, [{ key: "hold", sha256: "33".repeat(32) }]), {
    message: "hold: expected one pinned entry in VERIFICATION_KEY_SHA256, found 2",
  });
  assert.throws(() => replacePinnedVerificationKeyHashes(source, [{ key: "claimOwner", sha256: "XYZ" }]), {
    name: "TypeError",
  });
  assert.throws(() => replacePinnedVerificationKeyHashes("no block here", []), {
    message: "VERIFICATION_KEY_SHA256 block not found in consensus.mjs",
  });
});

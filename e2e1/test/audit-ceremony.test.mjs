import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readdir, readFile, appendFile, cp, rm, symlink } from "node:fs/promises";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join, dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { CIRCUITS, E2E1_ROOT, isLaunchPurpose, jsonText, keySetOf, LAUNCH_PHASE1 } from "../ceremony/lib.mjs";
import {
  assertClaimOwnerKeyInDocuments,
  CLAIM_OWNER_KEY_PARAMETER,
  parameterDocumentPath,
  replaceParameter,
  networksWithKeySet,
} from "../ceremony/parameter-documents.mjs";
import {
  countedExternalRounds,
  entryHash,
  FORMAT,
  launchBinding,
  readRecord,
  requirePublishedHashes,
} from "../ceremony/record.mjs";
import { attestationText, statementIdentity } from "../ceremony/statements.mjs";
import { encodeSegwitAddress } from "../../packages/zsat-core/src/encoding/bech32.mjs";
import { proofFilesDir } from "../src/proof-key-files.mjs";
import { pinTarget, standInDigests, standInPreload } from "./helpers/ceremony-stand-ins.mjs";
import { setLaunchValues } from "./helpers/filled-mainnet-loader.mjs";
import {
  MAINNET_VERIFICATION_KEY_SHA256,
  REHEARSAL_VERIFICATION_KEY_SHA256,
  VERIFICATION_KEY_SHA256,
} from "../../packages/zsat-core/src/params/verification-key-files.mjs";
import { REFUSED_REHEARSAL_KEY_DIGESTS } from "../../packages/zsat-core/src/params/refused-proof-keys.mjs";
import { REHEARSAL_PROOF_ARTIFACTS } from "../../packages/zsat-core/src/params/proof-artifacts.mjs";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
// As a mainnet block hash looks: a launch ceremony's record takes no other.
const blockHash = `${"0".repeat(20)}${"ab".repeat(22)}`;
const participant = { index: 1, name: "test participant", hash: "12".repeat(64) };
const outside = [2, 3, 4].map((index) => ({ index, name: `outside ${index}`, hash: `${index}a`.repeat(64) }));
const beacon = { index: 2, name: "test beacon", hash: "34".repeat(64), beaconHash: blockHash };
const vkBytes = JSON.stringify({ protocol: "test fixture" }, null, 1) + "\n";

// The project's contribution, three from outside and the beacon: the fewest that a ceremony may be sealed with.
const complete = [participant, ...outside, { ...beacon, index: 5 }];
const bothHashes = (contributionHash) => Object.fromEntries(CIRCUITS.map(({ id }) => [id, contributionHash]));
// The hash of each round's zkeys, which attestation.txt names too.
const zkeysOf = (index) => bothHashes(`c${index}`.repeat(32));
const roundsOf = (contributions) => [
  { round: "0000", zkeys: {} },
  ...contributions
    .filter((entry) => !entry.beaconHash)
    .map(({ index, name, hash: contributionHash }) => ({
      round: String(index).padStart(4, "0"),
      participant: name,
      external: index > 1,
      contributionHashes: bothHashes(contributionHash),
      zkeys: zkeysOf(index),
    })),
];

// A participant's signing key, and their signature on an attestation.txt.
const signingDir = mkdtempSync(join(tmpdir(), "zsat-ceremony-signing-"));
test.after(() => rmSync(signingDir, { recursive: true }));
const signers = new Map();
function sign(text, signer = "outside 2", namespace = "zsat-ceremony") {
  const key = resolve(signingDir, signer.replace(" ", "-"));
  if (!signers.has(signer)) {
    const made = spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", signer, "-f", key]);
    assert.equal(made.status, 0);
    signers.set(signer, readFileSync(`${key}.pub`, "utf8"));
  }
  const path = resolve(signingDir, "attestation.txt");
  writeFileSync(path, text);
  rmSync(`${path}.sig`, { force: true });
  assert.equal(spawnSync("ssh-keygen", ["-Y", "sign", "-f", key, "-n", namespace, path]).status, 0);
  return { signature: readFileSync(`${path}.sig`, "utf8"), publicKey: signers.get(signer) };
}
const attestationOf = ({ index, name, hash: contributionHash }) =>
  attestationText({
    participant: name,
    previousRound: String(index - 1).padStart(4, "0"),
    contributionHashes: bothHashes(contributionHash),
    zkeys: zkeysOf(index),
  });
const signedStatement = (entry, signer = entry.name) => {
  const message = attestationOf(entry);
  const { signature, publicKey } = sign(message, signer);
  const key = publicKey.split(" ").slice(0, 2).join(" ");
  return { kind: "ssh-signature", message, signature, publicKey: key, publicKeyUrl: "https://example.com/keys" };
};
const postOf = (number) => ({ kind: "public-post", url: `https://example.com/person-${number}/post` });
const statementsOf = (contributions) =>
  contributions
    .filter((entry) => !entry.beaconHash && entry.index > 1)
    .map((entry) => ({
      round: String(entry.index).padStart(4, "0"),
      statement: entry.index === 2 ? signedStatement(entry) : postOf(entry.index),
    }));

// The record of a coordinator who writes what they like with an editor: the hashes fit, the rules may not.
const writeEntries = (dir, entries) => {
  const chained = [];
  for (const { hash: oldHash, previous, type, ...fields } of entries) {
    const entry = { type, previous: chained.at(-1)?.hash ?? "0".repeat(64), ...JSON.parse(JSON.stringify(fields)) };
    chained.push({ ...entry, hash: entryHash(entry) });
  }
  return writeFile(resolve(dir, "transcript.json"), jsonText({ format: FORMAT, entries: chained }));
};
const entriesOf = async (dir) => JSON.parse(await readFile(resolve(dir, "transcript.json"), "utf8")).entries;
const writeTranscript = (dir, transcript) => {
  const { purpose, phase1, build, rounds, statements = [], deviations = [], beacon: sealedBy, final } = transcript;
  const { announcedBeaconHeight: height, announcedAtTip: atTip } = transcript;
  // A launch ceremony's record has its binding, unless a test writes another one or none.
  const binding = Object.hasOwn(transcript, "binding")
    ? transcript.binding
    : isLaunchPurpose(purpose)
      ? launchBinding(purpose)
      : undefined;
  return writeEntries(dir, [
    { type: "start", purpose, binding, phase1, build },
    ...rounds.map((row) => ({ type: "round", ...row })),
    ...statements.map((row) => ({ type: "statement", ...row })),
    ...(height === undefined ? [] : [{ type: "beacon-height", height, atTip }]),
    ...deviations,
    ...(sealedBy ? [{ type: "seal", beacon: sealedBy, final }] : []),
  ]);
};
const readState = async (dir) => (await readRecord(dir)).state;

async function fixture(contributions = complete) {
  contributions = structuredClone(contributions);
  const dir = await mkdtemp(join(tmpdir(), "zsat-ceremony-test-"));
  // Small files stand for the phase-1 file and for each circuit's R1CS and wasm (helpers/ceremony-stand-ins.mjs).
  const r1csOf = ({ id }) => `r1cs fixture ${id}`;
  const wasmOf = ({ id }) => `wasm fixture ${id}`;
  const byCircuit = (contentOf) => Object.fromEntries(CIRCUITS.map((circuit) => [circuit.id, contentOf(circuit)]));
  const standIns = standInDigests({ phase1: "phase1 fixture", r1cs: byCircuit(r1csOf), wasm: byCircuit(wasmOf) });
  const transcript = {
    purpose: "mainnet",
    phase1: { file: "phase1.ptau", sha256: LAUNCH_PHASE1.sha256, blake2b: LAUNCH_PHASE1.blake2b },
    build: { circuits: [] },
    rounds: roundsOf(contributions),
    statements: statementsOf(contributions),
    announcedBeaconHeight: 901_000,
    announcedAtTip: 900_500,
    beacon: { blockHeight: 901_000, blockHash, iterationsExp: 10 },
    final: {},
  };
  await mkdir(resolve(dir, "final"));
  await writeFile(resolve(dir, "phase1.ptau"), "phase1 fixture");
  for (const circuit of CIRCUITS) {
    await mkdir(resolve(dir, circuit.id));
    await writeFile(resolve(dir, circuit.id, circuit.r1cs), r1csOf(circuit));
    await mkdir(dirname(resolve(dir, circuit.id, circuit.wasm)));
    await writeFile(resolve(dir, circuit.id, circuit.wasm), wasmOf(circuit));
    transcript.build.circuits.push({ id: circuit.id, r1csSha256: circuit.r1csSha256 });
    await writeFile(resolve(dir, "final", `${circuit.id}.zkey`), "zkey fixture");
    await writeFile(resolve(dir, "final", `${circuit.id}.verification_key.json`), vkBytes);
    transcript.final[circuit.id] = {
      zkeySha256: hash("zkey fixture"),
      verificationKeySha256: VERIFICATION_KEY_SHA256[circuit.consensusKey],
      contributions,
    };
  }
  await writeFile(resolve(dir, "build-manifest.json"), JSON.stringify(transcript.build));
  await writeTranscript(dir, transcript);
  const libUrl = pathToFileURL(resolve(E2E1_ROOT, "ceremony/lib.mjs")).href;
  // Stub only cryptographic operations: exercise the actual CLI checks with deterministic public fixtures.
  await writeFile(
    resolve(dir, "mock.mjs"),
    `${standInPreload(standIns)}
    import { createRequire } from 'node:module';
    const require = createRequire(${JSON.stringify(libUrl)});
    const snarkjs = require('snarkjs');
    const zKey = { ...snarkjs.zKey };
    require.cache[require.resolve('snarkjs')].exports = { ...snarkjs, zKey };
    zKey.verifyFromR1cs = async (r, p, z, logger) => {
      // Only a final key has the beacon; a round's key has what came before it.
      const inKey = (entry) => !entry.beaconHash || z.includes('/final/');
      for (const entry of ${JSON.stringify(contributions)}.filter(inKey)) {
        logger.info('contribution #' + entry.index + ' ' + entry.name + ': ' + entry.hash);
        if (entry.beaconHash) logger.info('Beacon generator: ' + entry.beaconHash);
        if (entry.beaconHash) logger.info('Beacon iterations Exp: ' + (entry.iterationsExp ?? 10));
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
  // What the coordinator published when the ceremony was sealed, as pin.mjs asks for a launch ceremony.
  if (script === "pin.mjs" && !extra.some((argument) => argument.startsWith("--seal-hash"))) {
    const { entries } = JSON.parse(readFileSync(resolve(dir, "transcript.json"), "utf8"));
    extra = [...extra, `--seal-hash=${entries.at(-1).hash}`];
  }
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
  const result = run("verify-all.mjs", dir, ["--no-published"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /verification key.*(transcript|zkey)/);
});

test("verify-all rejects a beacon-only chain", async () => {
  const { dir, transcript } = await fixture([{ ...beacon, index: 1 }]);
  const { stderr } = run("verify-all.mjs", dir, ["--no-published"]);
  assert.match(stderr, /0 outside participants with a statement count/);
  const result = await runFinalCheck(dir, transcript);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /secret contribution/);
});

test("beacon refuses zero contributions before invoking the beacon operation", async () => {
  const { dir, transcript } = await fixture([]);
  delete transcript.beacon;
  delete transcript.final;
  // The record refuses a launch ceremony without outside contributions before this check is reached.
  await writeTranscript(dir, { ...transcript, purpose: "rehearsal-only" });
  await mkdir(resolve(dir, "rounds/0000"), { recursive: true });
  const manifest = { zkeys: {}, contributions: {} };
  for (const circuit of CIRCUITS) {
    manifest.zkeys[circuit.id] = hash("zkey fixture");
    manifest.contributions[circuit.id] = [];
    await writeFile(resolve(dir, "rounds/0000", `${circuit.id}.zkey`), "zkey fixture");
  }
  await writeFile(resolve(dir, "rounds/0000/manifest.json"), JSON.stringify(manifest));
  const result = run("beacon.mjs", dir, ["--last=0000", "--block-height=901000", `--block-hash=${blockHash}`]);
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
    contributions: complete,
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
  await writeTranscript(dir, transcript);
  const paths = [
    resolve(E2E1_ROOT, "../packages/zsat-core/src/params/consensus.mjs"),
    resolve(E2E1_ROOT, "../packages/zsat-core/src/params/proof-artifacts.mjs"),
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
  transcript.beacon.blockHeight = 1_001;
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
const keyFilesSourcePath = resolve(E2E1_ROOT, "../packages/zsat-core/src/params/verification-key-files.mjs");
const consensusSourcePath = resolve(E2E1_ROOT, "../packages/zsat-core/src/params/consensus.mjs");

// A ceremony that is still open: no height, no beacon, no final keys.
async function openFixture(contributions) {
  const { dir, transcript } = await fixture(contributions);
  for (const key of ["announcedBeaconHeight", "announcedAtTip", "beacon", "final"]) delete transcript[key];
  await writeTranscript(dir, transcript);
  return { dir, transcript };
}
const coordinator = (script, dir, ...args) =>
  spawnSync(process.execPath, [resolve(E2E1_ROOT, "ceremony", script), `--ceremony=${dir}`, ...args], {
    encoding: "utf8",
  });
const announceAt = (dir, height, tip) =>
  coordinator("announce-beacon.mjs", dir, `--height=${height}`, `--current-tip=${tip}`);
const REASON = "--reason=outside 4 says that the randomness leaked";
const deviate = (dir, tip, ...args) =>
  coordinator("record-deviation.mjs", dir, `--current-tip=${tip}`, REASON, ...args);

test("a beacon height is announced only once 3 different outside participants count", async () => {
  for (const change of [
    (rows, statements) => rows.pop() && statements.pop(),
    (rows, statements) => (rows[4].external = false) || statements.pop(),
    (rows) => (rows[4].participant = rows[3].participant),
    // Without its statement the ceremony could not be sealed, and the height could not be voided either.
    (rows, statements) => statements.pop(),
  ]) {
    const { dir, transcript } = await openFixture();
    change(transcript.rounds, transcript.statements);
    await writeTranscript(dir, transcript);
    assert.match(
      announceAt(dir, 900_432, 900_000).stderr,
      /EXTERNAL_CONTRIBUTIONS: 2 outside participants with a statement count/,
    );
    assert.equal((await readState(dir)).announcedBeaconHeight, undefined);
  }
  const { dir } = await openFixture();
  assert.match(announceAt(dir, 900_431, 900_000).stderr, /beacon height must be at least 432 blocks ahead/);
  assert.equal((await readState(dir)).announcedBeaconHeight, undefined);
  assert.equal(announceAt(dir, 900_432, 900_000).status, 0);
  assert.equal((await readState(dir)).announcedBeaconHeight, 900_432);
  assert.match(announceAt(dir, 900_500, 900_000).stderr, /already announced/);
});

test("an announced height is voided only with fewer than 3 outside contributions, and on the record", async () => {
  const { dir } = await openFixture();
  assert.equal(announceAt(dir, 900_432, 900_000).status, 0);
  const announced = await entriesOf(dir);
  for (const [args, reason] of [
    [["--void-height=900432"], /3 outside participants still count, so the announced height stands/],
    [["--void-height=900433", "--discount=0004"], /the announced beacon height is 900432/],
    [["--discount=0001"], /round 0001 is not an outside contribution/],
    [["--discount=0009"], /round 0009 is not an outside contribution/],
    [["--discount=0004,0004"], /already discounted/],
    [[], /--discount or --void-height is required/],
  ]) {
    assert.match(deviate(dir, 900_010, ...args).stderr, reason);
    assert.deepEqual(await entriesOf(dir), announced);
  }
  assert.match(deviate(dir, 899_999, "--discount=0004").stderr, /at least 900000/);
  assert.match(
    coordinator("record-deviation.mjs", dir, "--current-tip=900010", "--reason=x", "--discount=0004").stderr,
    /must say what happened/,
  );

  const voided = deviate(dir, 900_500, "--discount=0004", "--void-height=900432");
  assert.equal(voided.status, 0, voided.stderr);
  const state = await readState(dir);
  assert.deepEqual([state.announcedBeaconHeight, state.announcedAtTip], [undefined, undefined]);
  const reason = REASON.slice("--reason=".length);
  assert.deepEqual(
    state.deviations.map(({ hash: entry, previous, ...fields }) => fields),
    [
      { type: "contributions-discounted", discountedRounds: ["0004"], atTip: 900_500, reason },
      {
        type: "beacon-height-voided",
        voidedHeight: 900_432,
        blockAlreadyKnown: true,
        atTip: 900_500,
        reason,
      },
    ],
  );
  // Everything recorded before is still there, unchanged.
  assert.deepEqual((await entriesOf(dir)).slice(0, announced.length), announced);

  // Not again before a third outside contribution is in, and not from an older tip.
  assert.match(announceAt(dir, 901_000, 900_500).stderr, /2 outside participants with a statement count/);
  const fifth = { ...state.rounds[4], round: "0005", participant: "outside 5" };
  await writeEntries(dir, [...(await entriesOf(dir)), { type: "round", ...fifth }]);
  assert.match(announceAt(dir, 901_000, 900_500).stderr, /2 outside participants with a statement count/);
  await writeEntries(dir, [...(await entriesOf(dir)), { type: "statement", round: "0005", statement: postOf(5) }]);
  assert.match(announceAt(dir, 901_000, 900_499).stderr, /at least 900500, the last recorded one/);
  assert.equal(announceAt(dir, 901_000, 900_500).status, 0);
  assert.deepEqual((await readState(dir)).deviations, state.deviations);
});

test("a contribution can be discounted before any height is announced, and a sealed ceremony is closed", async () => {
  const { dir } = await openFixture();
  assert.equal(deviate(dir, 900_000, "--discount=0003").status, 0);
  assert.match(announceAt(dir, 900_432, 900_000).stderr, /2 outside participants with a statement count/);
  const sealed = await fixture();
  assert.match(deviate(sealed.dir, 900_000, "--discount=0003").stderr, /already sealed/);
});

async function putRound(dir, round, entries) {
  await mkdir(resolve(dir, "rounds", round), { recursive: true });
  const manifest = { zkeys: {}, contributions: {} };
  for (const { id } of CIRCUITS) {
    manifest.zkeys[id] = hash("zkey fixture");
    manifest.contributions[id] = entries;
    await writeFile(resolve(dir, "rounds", round, `${id}.zkey`), "zkey fixture");
  }
  await writeFile(resolve(dir, "rounds", round, "manifest.json"), JSON.stringify(manifest));
}

// Whatever an editor did to the record, sealing, pinning and the public audit apply its rules again, and compare its
// rounds with the contributions that are in the keys.
test("a record that breaks the rules is not sealed, pinned or passed by the audit", async () => {
  const two = /2 outside participants with a statement count/;
  const discount = {
    type: "contributions-discounted",
    discountedRounds: ["0004"],
    atTip: 900_600,
    reason: "a long reason",
  };
  const changes = [
    ["marked as the project's", (t) => (t.rounds[4].external = false), /round 0004 is not an outside contribution/],
    ["no mark", (t) => delete t.rounds[4].external, /round 0004 does not say whether it is from outside/],
    ["a mark that is no boolean", (t) => (t.rounds[4].external = "yes"), /round 0004 does not say whether/],
    ["the project's as outside", (t) => (t.rounds[1].external = true), /round 0001 is the project's own/],
    ["without a statement", (t) => t.statements.pop(), /2 outside participants with a statement count/],
    ["discounted", (t) => (t.deviations = [discount]), two],
    ["one person twice", (t) => (t.statements[2].statement = postOf(3)), /one person counts once/],
    ["another hash than in the key", (t) => (t.rounds[4].contributionHashes = bothHashes("ff".repeat(64))), /ROUNDS/],
    ["another name than in the key", (t) => (t.rounds[4].participant = "somebody else"), /CEREMONY_ROUNDS/],
    [
      "a signed text about something else",
      (t) => (t.statements[0].statement = signedStatement({ ...outside[0], hash: "ee".repeat(64) })),
      /CEREMONY_STATEMENT: round 0002: the signed text is not this contribution's attestation\.txt\. Line 5 must be/,
    ],
    [
      "another key than the one that signed",
      (t) => (t.statements[0].statement.publicKey = signedStatement(outside[1]).publicKey),
      /CEREMONY_STATEMENT: round 0002: the signature is not valid/,
    ],
  ];
  for (const [name, change, reason] of changes) {
    const { dir, transcript } = await fixture();
    for (const { id } of CIRCUITS) transcript.final[id].verificationKeySha256 = hash(vkBytes);
    const right = structuredClone(transcript);
    change(transcript);
    await writeTranscript(dir, transcript);
    const target = await pinTarget();
    const before = await pinnedSources(target);
    assert.match(run("pin.mjs", dir, [`--target=${target}`]).stderr, reason, name);
    assert.deepEqual(await pinnedSources(target), before);
    assert.match(run("verify-all.mjs", dir, ["--no-published"]).stderr, reason, name);

    await writeTranscript(dir, { ...transcript, beacon: undefined });
    await putRound(dir, "0004", complete.slice(0, -1));
    const seal = () => run("beacon.mjs", dir, ["--last=0004", "--block-height=901000", `--block-hash=${blockHash}`]);
    assert.match(seal().stderr, reason, name);
    // The same files with the right record go on to the beacon.
    await writeTranscript(dir, { ...right, beacon: undefined });
    assert.match(seal().stderr, /TEST_BEACON_REACHED/);
  }
});

test("the first contribution never counts, whatever its mark says", () => {
  const rounds = roundsOf(complete).map((row) => ({ ...row, external: true }));
  const statements = new Map(rounds.map(({ round }) => [round, postOf(round)]));
  const counted = countedExternalRounds({ rounds, statements, deviations: [] });
  assert.deepEqual(
    counted.map((row) => row.round),
    ["0002", "0003", "0004"],
  );
});

test("a changed or removed entry breaks the chain of hashes", async () => {
  const { dir } = await fixture();
  const entries = await entriesOf(dir);
  const write = (changed) => writeFile(resolve(dir, "transcript.json"), jsonText({ format: FORMAT, entries: changed }));
  for (let index = 0; index < entries.length; index += 1) {
    const changed = structuredClone(entries);
    changed[index].note = "added later";
    await write(changed);
    await assert.rejects(readRecord(dir), /CEREMONY_RECORD: entry/);
    // With a fitting hash of its own it is refused for the field, which no rule reads.
    changed[index].hash = entryHash(changed[index]);
    await write(changed);
    await assert.rejects(
      readRecord(dir),
      /CEREMONY_RECORD: (?:a launch ceremony has no note|the [a-z-]+ entry has a f)/,
    );
    // A value changed instead, again with a fitting hash: the next entry no longer follows.
    delete changed[index].note;
    changed[index].previous = "ab".repeat(32);
    changed[index].hash = entryHash(changed[index]);
    await write(changed);
    await assert.rejects(readRecord(dir), /CEREMONY_RECORD: entry/);
    await write(entries.toSpliced(index, 1));
    if (index < entries.length - 1) await assert.rejects(readRecord(dir), /CEREMONY_RECORD: entry/);
  }
  await writeFile(resolve(dir, "transcript.json"), JSON.stringify({ format: "ZSAT-CEREMONY-v1", rounds: [] }));
  await assert.rejects(readRecord(dir), /not a ZSAT-CEREMONY-v3 record/);
});

test("each step prints the record hash, and the audit finds a record rewritten after it was published", async () => {
  // A contribution was discounted before the height was announced, and a later one took its place.
  const fifth = { index: 5, name: "outside 5", hash: "5a".repeat(64) };
  const contributions = [...complete.slice(0, 4), fifth, { ...beacon, index: 6 }];
  const { dir, transcript } = await fixture(contributions);
  for (const { id } of CIRCUITS) transcript.final[id].verificationKeySha256 = hash(vkBytes);
  await writeTranscript(dir, { ...transcript, announcedBeaconHeight: undefined, beacon: undefined });
  const beforeSeal = (await entriesOf(dir)).map((entry) => entry.hash);
  const steps = [deviate(dir, 900_500, "--discount=0004"), announceAt(dir, 901_000, 900_500)];
  for (const { status, stdout, stderr } of steps) {
    assert.equal(status, 0, stderr);
    beforeSeal.push(/Current record hash \(entry \d+, [a-z-]+\): ([0-9a-f]{64})\n/.exec(stdout)[1]);
  }
  const seal = { type: "seal", beacon: transcript.beacon, final: transcript.final };
  const honest = [...(await entriesOf(dir)), seal];
  await writeEntries(dir, honest);
  const published = (await entriesOf(dir)).map((entry) => entry.hash);
  assert.deepEqual(published.slice(0, -1), beforeSeal);

  const list = resolve(dir, "published.txt");
  const audit = async (hashes) => {
    await writeFile(list, hashes.map((value, index) => `${value}  step ${index}, posted`).join("\n"));
    return run("verify-all.mjs", dir, [`--published=${list}`]);
  };
  // The keys here are not this release's, which is the next check after the record's.
  const passesRecord = /consensus pins a different verification key/;
  assert.match((await audit(published)).stderr, passesRecord);
  assert.match((await audit([])).stderr, /the list has no record hash/);
  // The seal must be among them: entries cut off the end and replaced change no older hash.
  for (const tooFew of [beforeSeal, beforeSeal.slice(0, 3)]) {
    assert.match(
      (await audit(tooFew)).stderr,
      /CEREMONY_PUBLISHED: your list .* lacks the (?:seal|last round's) entry [0-9a-f]{64}/,
    );
  }
  // The last round must be among them too: only the time of that post shows that the contributions ended before the
  // beacon block was known.
  const lastRound = honest.findLastIndex((entry) => entry.type === "round");
  assert.equal(honest[lastRound].round, "0005");
  assert.match(
    (await audit(published.toSpliced(lastRound, 1))).stderr,
    new RegExp(
      `CEREMONY_PUBLISHED: your list of published hashes lacks the last round's entry ${published[lastRound]}`,
    ),
  );
  const withoutHeight = published.toSpliced(published.length - 2, 1);
  assert.match((await audit(withoutHeight)).stderr, /your list .* lacks the beacon-height entry/);
  await writeEntries(dir, [...honest.slice(0, -2), { type: "beacon-height", height: 901_000, atTip: 900_501 }, seal]);
  assert.match((await audit(beforeSeal.slice(0, -1))).stderr, /your list .* lacks the beacon-height entry/);
  await writeEntries(dir, honest);
  assert.match((await audit(published.toReversed())).stderr, /CEREMONY_PUBLISHED: [0-9a-f]{64} is out of order/);

  // The deviation taken out with an editor, all hashes made to fit: only what was published shows it.
  await writeEntries(
    dir,
    honest.filter((entry) => entry.type !== "contributions-discounted"),
  );
  assert.match(run("verify-all.mjs", dir, ["--no-published"]).stderr, passesRecord);
  assert.match((await audit(published)).stderr, /CEREMONY_PUBLISHED: [0-9a-f]{64} is not in this record/);
});

test("after a height was voided, the list of published hashes needs the height that the seal uses", () => {
  const types = ["start", "round", "round", "beacon-height", "beacon-height-voided", "beacon-height", "seal"];
  const entries = types.map((type, index) => ({ type, hash: hash(String(index)) }));
  const listOf = (...indexes) => indexes.map((index) => entries[index].hash);
  assert.deepEqual(
    requirePublishedHashes(entries, listOf(2, 5, 6)),
    [0, 1, 3, 4].map((index) => entries[index]),
  );
  assert.throws(() => requirePublishedHashes(entries, listOf(0, 1, 2, 3, 4, 6)), /lacks the beacon-height entry/);
  assert.throws(() => requirePublishedHashes(entries, listOf(0, 1, 3, 4, 5, 6)), /lacks the last round's entry/);
});

test("the audit prints each participant with both hashes, what to check, and every deviation", async () => {
  const fifth = { index: 5, name: "outside 5", hash: "5a".repeat(64) };
  const { dir, transcript } = await fixture([...complete.slice(0, 4), fifth, { ...beacon, index: 6 }]);
  for (const { id } of CIRCUITS) transcript.final[id].verificationKeySha256 = hash(vkBytes);
  const reason = "outside 4 says that the randomness leaked";
  transcript.deviations = [{ type: "contributions-discounted", discountedRounds: ["0004"], atTip: 900_600, reason }];
  // Other spellings of one site are still that site.
  transcript.statements[2].statement.url = "https://www.Example.com./person-4/post";
  await writeTranscript(dir, transcript);
  const target = await pinTarget();
  // The audit belongs to the release that pins the keys, so it runs from the pinned copy.
  await cp(resolve(E2E1_ROOT, "ceremony"), resolve(target, "e2e1/ceremony"), { recursive: true });
  assert.equal(run("pin.mjs", dir, [`--target=${target}`]).status, 0);
  await symlink(resolve(E2E1_ROOT, "node_modules"), resolve(target, "e2e1/node_modules"));
  const audit = (...extra) => run(resolve(target, "e2e1/ceremony/verify-all.mjs"), dir, extra);
  for (const neitherOrBoth of [[], ["--published=x", "--no-published"], ["--published"], ["--no-published=x"]]) {
    const refused = audit(...neitherOrBoth);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /give the record hashes .* or say --no-published/);
    assert.equal(refused.stdout, "");
  }
  const { status, stdout, stderr } = audit("--no-published");
  assert.equal(status, 2, stderr);
  const hashLines = (value) => CIRCUITS.map(({ id }) => `    ${id}: ${value}\n`).join("");
  const key = transcript.statements[0].statement.publicKey;
  assert.ok(
    stdout.includes(`round 0001: ${participant.name}, the project, does not count\n${hashLines(participant.hash)}`),
  );
  assert.ok(
    stdout.includes(
      `round 0002: outside 2, outside the project, counts\n${hashLines(outside[0].hash)}` +
        `    signature valid for ${key}\n    check that the participant publishes this key: https://example.com/keys\n`,
    ),
  );
  assert.ok(
    stdout.includes(
      `round 0003: outside 3, outside the project, counts\n${hashLines(outside[1].hash)}` +
        "    check that the participant's own post has both hashes: https://example.com/person-3/post\n",
    ),
  );
  assert.match(stdout, /round 0004: outside 4, outside the project, does not count\n/);
  assert.match(stdout, /Compare each with that person's own statement/);
  assert.ok(
    stdout.includes(`Deviation: contributions-discounted {"discountedRounds":["0004"],"atTip":900600}: ${reason}\n`),
  );
  assert.match(
    stdout,
    /  Rounds 0003, 0004, 0005 all have a post on example\.com: check that the posts are from different/,
  );
  assert.match(
    stdout,
    /THE RECORD WAS NOT COMPARED[^]*\nNOT VERIFIED: the record was not compared[^]*Do not call this/,
  );
  assert.doesNotMatch(stdout, /All keys verified/);

  const entries = await entriesOf(dir);
  await writeFile(
    resolve(dir, "published.txt"),
    entries
      .slice(1)
      .map((entry) => entry.hash)
      .join("\n"),
  );
  const { status: comparedStatus, stdout: compared } = audit(`--published=${resolve(dir, "published.txt")}`);
  assert.equal(comparedStatus, 0);
  assert.match(compared, /Every published hash is in the record, in order\./);
  assert.ok(compared.includes(`not in your list of published hashes: start ${entries[0].hash}\n`));
  assert.match(compared, /All keys verified\. Beacon/);
  assert.doesNotMatch(compared, /NOT COMPARED|NOT VERIFIED/);
});

test("two posts of one account are one person's, however the address is written", () => {
  const identity = (url) => statementIdentity({ kind: "public-post", url });
  const account = identity("https://x.com/somebody/status/123");
  for (const same of [
    "https://X.com/somebody/status/123?s=20&t=abc#x",
    "https://x.com/somebody/status/123/",
    "https://x.com/somebody/status/456",
    "https://x.com//Somebody",
    "https://x.com/some%62ody/status/123",
    "https://mobile.twitter.com/somebody/status/123",
    "https://www.x.com/somebody/status/123",
    "https://x.com./somebody/status/123",
    "https://www.twitter.com.:443/@somebody",
  ]) {
    assert.equal(identity(same), account, same);
  }
  for (const other of ["https://x.com/somebody2/status/123", "https://example.com/somebody", "https://x.com"]) {
    assert.notEqual(identity(other), account, other);
  }
  assert.throws(() => identity("https://x.com/%zz/status/1"), /CEREMONY_STATEMENT: .* is not a well-formed address/);
});

test("a statement is recorded once, for an outside round, after its signature is checked", async () => {
  const { dir, transcript } = await openFixture();
  transcript.statements = [];
  await writeTranscript(dir, transcript);
  const before = await entriesOf(dir);
  const directory = resolve(dir, "rounds/0002");
  await mkdir(directory, { recursive: true });
  const record = (round, ...args) => coordinator("record-statement.mjs", dir, `--round=${round}`, ...args);
  const recordSigned = async (text, { signature, publicKey }) => {
    await writeFile(resolve(directory, "attestation.txt"), text);
    await writeFile(resolve(dir, "signature"), signature);
    await writeFile(resolve(dir, "key.pub"), publicKey);
    const files = [`--signature=${resolve(dir, "signature")}`, `--public-key=${resolve(dir, "key.pub")}`];
    return record("0002", ...files, "--public-key-url=https://example.com/keys");
  };
  const text = attestationOf(outside[0]);
  const otherText = attestationOf({ ...outside[0], hash: "ee".repeat(64) });
  const good = sign(text);
  const notOneSignature =
    /CEREMONY_STATEMENT: round 0002: the signature file is not one SSH signature and nothing else/;
  const signedOtherwise = async (cases) => {
    const results = [];
    for (const [changed, reason] of cases) {
      assert.notEqual(changed, text);
      const { stderr } = await recordSigned(changed, sign(changed));
      assert.ok(stderr.includes("round 0002: the signed text is not this contribution's attestation.txt. Line "));
      results.push([{ stderr }, new RegExp(reason.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&"))]);
    }
    return results;
  };
  for (const [result, reason] of [
    [record("0001", "--url=https://example.com/1"), /round 0001 is not an outside contribution/],
    [record("0007", "--url=https://example.com/1"), /round 0007 is not an outside contribution/],
    [record("0002", "--url=http://example.com/1"), /not an https address/],
    [record("0002"), /give either --url, or/],
    // Signed or not, only the text that contribute.mjs wrote goes on record.
    ...(await signedOtherwise([
      [`${text}more\n`, 'Line 9 must be "", and is "more"'],
      [`a letter\n${text}`, 'Line 1 must be "ZSAT ceremony contribution", and is "a letter"'],
      [text.slice(0, -1), 'Line 9 must be "", and is no line'],
      [text.replaceAll("\n", "\r\n"), 'and is "ZSAT ceremony contribution?"'],
      [text.replace("previous round: 0001", "previous round: 0000"), 'Line 3 must be "previous round: 0001"'],
      [text.replaceAll("c2".repeat(32), "c3".repeat(32)), 'Line 6 must be "claim-owner output zkey sha256: c2c2'],
      [`${text}\u001b[2J${"x".repeat(2_000_000)}`, `Line 9 must be "", and is "?[2J${"x".repeat(196)}"`],
      [otherText, 'Line 5 must be "claim-owner contribution hash: 2a2a'],
    ])),
    [await recordSigned(text, { ...good, signature: `${good.signature}a letter\n` }), notOneSignature],
    [await recordSigned(text, { ...good, signature: `a letter\n${good.signature}` }), notOneSignature],
    [await recordSigned(text, { ...good, publicKey: sign(text, "outside 3").publicKey }), /signature is not valid/],
    [await recordSigned(text, sign(text, "outside 2", "file")), /the signature is not valid/],
    [await recordSigned(text, { ...good, publicKey: "outside 2" }), /not an SSH public key/],
  ]) {
    assert.match(result.stderr, reason);
    assert.deepEqual(await entriesOf(dir), before);
  }
  assert.equal((await recordSigned(text, good)).status, 0);
  assert.match((await recordSigned(text, good)).stderr, /round 0002 has a statement already/);
  const posted = record("0003", "--url=https://example.com/3");
  assert.equal(posted.status, 0, posted.stderr);
  assert.ok(posted.stdout.includes(outside[1].hash));
  for (const url of ["https://example.com/3", "https://Example.com/3/other?s=20#again"]) {
    assert.match(record("0004", `--url=${url}`).stderr, /round 0003 has the same public key or account/);
  }
  assert.deepEqual([...(await readState(dir)).statements.keys()], ["0002", "0003"]);
});

test("verify-round records whether a contribution is from outside, and does not let it change", async () => {
  const chain = [participant, outside[0]];
  const { dir, transcript } = await openFixture(chain);
  transcript.statements = [];
  transcript.rounds.length = 2;
  await writeTranscript(dir, transcript);
  await putRound(dir, "0001", [participant]);
  await putRound(dir, "0002", chain);
  // Without the mark it stops before the verification, which takes minutes.
  const verify = (...args) => run("verify-round.mjs", dir, ["--round=0002", "--prev=0001", ...args]);
  for (const args of [[], ["--external"], ["--external=maybe"]]) {
    const { stdout, stderr } = verify(...args);
    assert.match(stderr, /--external=yes or --external=no is required/);
    assert.equal(stdout, "");
    assert.equal((await readState(dir)).rounds.length, 2);
  }
  assert.match(run("verify-round.mjs", dir, ["--round=0002", "--external=yes"]).stderr, /--prev is needed/);
  assert.match(
    run("verify-round.mjs", dir, ["--round=0002", "--prev=0000", "--external=yes"]).stderr,
    /--prev must be the round before/,
  );
  const added = verify("--external=yes");
  assert.equal(added.status, 0, added.stderr);
  const row = (await readState(dir)).rounds.at(-1);
  assert.deepEqual([row.round, row.participant, row.external], ["0002", outside[0].name, true]);
  assert.deepEqual(row.contributionHashes, bothHashes(outside[0].hash));
  const recorded = await entriesOf(dir);
  assert.equal(verify().status, 0);
  assert.match(verify("--external=no").stderr, /already recorded with --external=yes/);
  await writeFile(resolve(dir, "rounds/0002", `${CIRCUITS[0].id}.zkey`), "another file");
  assert.match(verify().stderr, /round 0002 differs from what is on record/);
  assert.deepEqual(await entriesOf(dir), recorded);

  // The project's own first round can never count.
  const first = await openFixture([participant]);
  first.transcript.rounds.length = 1;
  await writeTranscript(first.dir, first.transcript);
  await putRound(first.dir, "0000", []);
  await putRound(first.dir, "0001", [participant]);
  const verifyFirst = (external) =>
    run("verify-round.mjs", first.dir, ["--round=0001", "--prev=0000", `--external=${external}`]);
  assert.match(verifyFirst("yes").stderr, /round 0001 is the project's own contribution/);
  assert.equal(verifyFirst("no").status, 0);
});

test("the launch ceremony covers claim-owner and transfer2x2-referral, not hold", () => {
  assert.deepEqual(
    CIRCUITS.map((circuit) => circuit.id),
    ["claim-owner", "transfer2x2-referral"],
  );
  assert.equal(typeof VERIFICATION_KEY_SHA256.hold, "string");
});

test("pinning the launch keys rewrites only their entries and keeps hold and its comment", async () => {
  const source = await readFile(keyFilesSourcePath, "utf8");
  const updated = replacePinnedVerificationKeyHashes(source, [
    { key: "claimOwner", sha256: "11".repeat(32) },
    { key: "transfer2x2Referral", sha256: "22".repeat(32) },
  ]);
  assert.match(updated, new RegExp(`  claimOwner: "${"11".repeat(32)}",\n`));
  assert.match(updated, new RegExp(`  transfer2x2Referral: "${"22".repeat(32)}",\n`));
  assert.ok(updated.includes(`  hold: "${MAINNET_VERIFICATION_KEY_SHA256.hold}",\n`));
  // Nothing outside the two entries changes: not the development keys of regtest and signet, nor the other tables.
  const start = source.indexOf("export const MAINNET_VERIFICATION_KEY_SHA256");
  const expected =
    source.slice(0, start) +
    source
      .slice(start)
      .replace('  claimOwner: "",', `  claimOwner: "${"11".repeat(32)}",`)
      .replace('  transfer2x2Referral: "",', `  transfer2x2Referral: "${"22".repeat(32)}",`);
  assert.notEqual(expected, source);
  assert.equal(updated, expected);
  const canonicalSource = await readFile(consensusSourcePath, "utf8");
  const canonical = replacePinnedVerificationKeyHashes(
    canonicalSource,
    [{ key: "claimOwner", sha256: "44".repeat(32) }],
    "MAINNET_VERIFICATION_KEY_CANONICAL_SHA256",
  );
  assert.notEqual(canonical, canonicalSource);
  assert.equal(canonical.replace(`  claimOwner: "${"44".repeat(32)}",`, '  claimOwner: "",'), canonicalSource);
  // A second pin replaces the first one.
  assert.ok(
    replacePinnedVerificationKeyHashes(updated, [{ key: "claimOwner", sha256: "55".repeat(32) }]).includes(
      `  claimOwner: "${"55".repeat(32)}",\n`,
    ),
  );
  assert.throws(() => replacePinnedVerificationKeyHashes(source, [], "VERIFICATION_KEY_SHA256"), {
    message: "VERIFICATION_KEY_SHA256 is not a block the ceremony may rewrite",
  });
});

test("pinning refuses a missing or duplicated entry and a malformed hash", async () => {
  const source = await readFile(keyFilesSourcePath, "utf8");
  assert.throws(() => replacePinnedVerificationKeyHashes(source, [{ key: "noSuchCircuit", sha256: "33".repeat(32) }]), {
    message: "noSuchCircuit: expected one pinned entry in MAINNET_VERIFICATION_KEY_SHA256, found 0",
  });
  const start = source.indexOf("export const MAINNET_VERIFICATION_KEY_SHA256");
  const tail = source.slice(start);
  const duplicated =
    source.slice(0, start) +
    tail.replace(
      `  hold: "${MAINNET_VERIFICATION_KEY_SHA256.hold}",`,
      `  hold: "${MAINNET_VERIFICATION_KEY_SHA256.hold}",\n  hold: "${MAINNET_VERIFICATION_KEY_SHA256.hold}",`,
    );
  assert.throws(() => replacePinnedVerificationKeyHashes(duplicated, [{ key: "hold", sha256: "33".repeat(32) }]), {
    message: "hold: expected one pinned entry in MAINNET_VERIFICATION_KEY_SHA256, found 2",
  });
  assert.throws(() => replacePinnedVerificationKeyHashes(source, [{ key: "claimOwner", sha256: "XYZ" }]), {
    name: "TypeError",
  });
  assert.throws(() => replacePinnedVerificationKeyHashes("no block here", []), {
    message: "MAINNET_VERIFICATION_KEY_SHA256 block not found",
  });
});

// pin.mjs writes into the checkout named by --target. The tests give it a copy of the consensus package, so the real
// installation is never written and the rewritten modules can be loaded and put through the launch guard.
const paramsDir = "packages/zsat-core/src/params";
async function sealedFixture(contributions, purpose) {
  const { dir, transcript } = await fixture(contributions);
  if (purpose) Object.assign(transcript, { purpose });
  for (const circuit of CIRCUITS) transcript.final[circuit.id].verificationKeySha256 = hash(vkBytes);
  await writeTranscript(dir, transcript);
  return dir;
}
const PINNED_SOURCES = ["consensus.mjs", "verification-key-files.mjs", "proof-artifacts.mjs"];
const pinnedSources = (root) =>
  Promise.all(PINNED_SOURCES.map((file) => readFile(resolve(root, paramsDir, file), "utf8")));

test("one pin run fills every mainnet proof value the launch guard asks for, and nothing else", async () => {
  const dir = await sealedFixture();
  const target = await pinTarget();
  const realBefore = await pinnedSources(resolve(E2E1_ROOT, ".."));
  const [consensusBefore, keyFilesBefore, artifactsBefore] = await pinnedSources(target);
  // The development keys and files as a working checkout has them.
  const developmentFiles = CIRCUITS.flatMap((circuit) =>
    ["verification_key.json", circuit.wasmFile, circuit.zkeyFile].map((file) =>
      resolve(target, "e2e1/build", circuit.id, file),
    ),
  );
  for (const path of developmentFiles) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `development ${path}`);
  }
  const result = run("pin.mjs", dir, [`--target=${target}`]);
  assert.equal(result.status, 0, result.stderr);
  for (const path of developmentFiles) assert.equal(await readFile(path, "utf8"), `development ${path}`);
  assert.deepEqual(await pinnedSources(resolve(E2E1_ROOT, "..")), realBefore);

  const load = (file) => import(pathToFileURL(resolve(target, paramsDir, file)).href);
  const consensus = await load("consensus.mjs");
  const keyFiles = await load("verification-key-files.mjs");
  const { proofArtifactsFor, PROOF_ARTIFACTS } = await load("proof-artifacts.mjs");
  const { assertMainnetProofKeys } = await load("mainnet-launch-guard.mjs");
  const { canonicalVerificationKeySha256 } = await import(
    "../../packages/zsat-core/src/rules/protocol-destinations.mjs"
  );
  const real = await import("../../packages/zsat-core/src/params/proof-artifacts.mjs");
  // Before the pin the guard refuses mainnet; after it, with nothing filled in by hand, it accepts.
  assert.equal(assertMainnetProofKeys(), true);
  assert.deepEqual(keyFiles.MAINNET_VERIFICATION_KEY_SHA256, {
    claimOwner: hash(vkBytes),
    transfer2x2Referral: hash(vkBytes),
    hold: "",
  });
  const canonical = canonicalVerificationKeySha256(JSON.parse(vkBytes));
  assert.deepEqual(consensus.MAINNET_VERIFICATION_KEY_CANONICAL_SHA256, {
    claimOwner: canonical,
    transfer2x2Referral: canonical,
  });
  const mainnet = proofArtifactsFor("mainnet");
  for (const circuit of CIRCUITS) {
    const wasm = `wasm fixture ${circuit.id}`;
    assert.deepEqual(mainnet[circuit.consensusKey], {
      wasm: { file: circuit.wasmFile, bytes: wasm.length, sha256: circuit.wasmSha256 },
      zkey: { file: circuit.zkeyFile, bytes: "zkey fixture".length, sha256: hash("zkey fixture") },
    });
    // The installed files carry the pinned names and are the pinned bytes.
    const built = (file) =>
      readFile(resolve(proofFilesDir(circuit.id, "mainnet", resolve(target, "e2e1/build")), file), "utf8");
    assert.equal(await built("verification_key.json"), vkBytes);
    assert.equal(await built(circuit.wasmFile), wasm);
    assert.equal(await built(circuit.zkeyFile), "zkey fixture");
  }
  // The parameter documents name the same key, as the code now has it, and nothing else in them changed.
  await assertClaimOwnerKeyInDocuments(target, canonical);
  await assert.rejects(assertClaimOwnerKeyInDocuments(target, "ab".repeat(32)), /parameter document of mainnet/);
  await assert.rejects(
    assertClaimOwnerKeyInDocuments(resolve(E2E1_ROOT, ".."), canonical),
    /different verification key/,
  );
  for (const network of networksWithKeySet("mainnet")) {
    const [before, after] = await Promise.all(
      [resolve(E2E1_ROOT, ".."), target].map((root) => readFile(parameterDocumentPath(root, network), "utf8")),
    );
    assert.equal(replaceParameter(after, CLAIM_OWNER_KEY_PARAMETER, "**TBD**"), before);
  }
  // hold is outside the launch ceremony; regtest and signet keep the development keys and files.
  assert.deepEqual(mainnet.hold, {
    verificationKeyCanonicalSha256: "",
    wasm: { file: "", bytes: 0, sha256: "" },
    zkey: { file: "", bytes: 0, sha256: "" },
  });
  assert.deepEqual(PROOF_ARTIFACTS, real.PROOF_ARTIFACTS);
  assert.deepEqual(keyFiles.VERIFICATION_KEY_SHA256, VERIFICATION_KEY_SHA256);

  // Outside the mainnet blocks no file changed by a byte.
  const [consensusAfter, keyFilesAfter, artifactsAfter] = await pinnedSources(target);
  const outside = (source, marker) => source.slice(0, source.indexOf(marker));
  assert.equal(
    outside(consensusAfter, "export const MAINNET_VERIFICATION_KEY_CANONICAL_SHA256"),
    outside(consensusBefore, "export const MAINNET_VERIFICATION_KEY_CANONICAL_SHA256"),
  );
  assert.equal(
    outside(keyFilesAfter, "export const MAINNET_VERIFICATION_KEY_SHA256"),
    outside(keyFilesBefore, "export const MAINNET_VERIFICATION_KEY_SHA256"),
  );
  assert.equal(
    outside(artifactsAfter, "export const MAINNET_PROOF_ARTIFACTS"),
    outside(artifactsBefore, "export const MAINNET_PROOF_ARTIFACTS"),
  );
  // The rewritten sources still pass the repository's format check.
  const prettier = spawnSync(
    resolve(E2E1_ROOT, "node_modules/.bin/prettier"),
    ["--check", "--print-width", "120", ...PINNED_SOURCES.map((file) => resolve(target, paramsDir, file))],
    { encoding: "utf8", cwd: E2E1_ROOT },
  );
  assert.equal(prettier.status, 0, prettier.stdout + prettier.stderr);

  // A second run over already pinned sources (a re-pin) rewrites the same entries and leaves the same text.
  const again = run("pin.mjs", dir, [`--target=${target}`]);
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(await pinnedSources(target), [consensusAfter, keyFilesAfter, artifactsAfter]);
});

test("rehearsal-only keys are pinned for the rehearsal, and nothing of mainnet's changes", async () => {
  const marked = [{ ...participant, name: "rehearsal-only (project)" }, beacon];
  const dir = await sealedFixture(marked, "rehearsal-only");
  const target = await pinTarget();
  const result = run("pin.mjs", dir, [`--target=${target}`]);
  assert.equal(result.status, 0, result.stderr);
  const load = (file) => import(pathToFileURL(resolve(target, paramsDir, file)).href);
  const [consensus, keyFiles, { proofArtifactsFor }, { assertMainnetProofKeys }] = await Promise.all(
    [...PINNED_SOURCES, "launch-proof-keys.mjs"].map(load),
  );
  assert.equal(assertMainnetProofKeys(undefined, "rehearsal"), true);
  assert.deepEqual(keyFiles.verificationKeySha256For("rehearsal"), {
    claimOwner: hash(vkBytes),
    transfer2x2Referral: hash(vkBytes),
    hold: "",
  });
  for (const circuit of CIRCUITS) {
    const { zkey } = proofArtifactsFor("rehearsal")[circuit.consensusKey];
    assert.equal(zkey.file, circuit.zkeyFile.replace(".zkey", "-rehearsal-only.zkey"));
    const installed = proofFilesDir(circuit.id, "rehearsal", resolve(target, "e2e1/build"));
    assert.equal(await readFile(resolve(installed, zkey.file), "utf8"), "zkey fixture");
  }
  // The digests of the keys that were there before stay refused: a new set does not clear the old one.
  const { REFUSED_REHEARSAL_KEY_DIGESTS: refused } = await load("refused-proof-keys.mjs");
  assert.deepEqual(refused.slice(0, REFUSED_REHEARSAL_KEY_DIGESTS.length), REFUSED_REHEARSAL_KEY_DIGESTS);
  assert.ok(refused.includes(hash(vkBytes)) && refused.includes(hash("zkey fixture")));
  const replaced = {
    ...keyFiles.verificationKeySha256For("mainnet"),
    claimOwner: REHEARSAL_VERIFICATION_KEY_SHA256.claimOwner,
  };
  assert.throws(
    () =>
      assertMainnetProofKeys({
        verificationKeySha256: replaced,
        verificationKeyCanonicalSha256: consensus.verificationKeyCanonicalSha256For("mainnet"),
        artifacts: proofArtifactsFor("mainnet"),
      }),
    { message: "MAINNET_TEST_PARAMETER_REJECTED: verificationKeySha256.claimOwner" },
  );
  // Pinning the same keys again adds nothing.
  assert.equal(run("pin.mjs", dir, [`--target=${target}`]).status, 0);
  const refusedSource = await readFile(resolve(target, paramsDir, "refused-proof-keys.mjs"), "utf8");
  assert.equal(refusedSource.split(hash(vkBytes)).length, 2);
  // Mainnet's columns and document are as they were, and it has no files.
  assert.deepEqual(keyFiles.verificationKeySha256For("mainnet"), MAINNET_VERIFICATION_KEY_SHA256);
  const unchanged = [
    [consensus.verificationKeyCanonicalSha256For, "consensus.mjs", "verificationKeyCanonicalSha256For"],
    [proofArtifactsFor, "proof-artifacts.mjs", "proofArtifactsFor"],
  ];
  for (const [valuesFor, file, name] of unchanged) {
    const real = await import(pathToFileURL(resolve(E2E1_ROOT, "..", paramsDir, file)).href);
    assert.deepEqual(valuesFor("mainnet"), real[name]("mainnet"));
  }
  await assert.rejects(readdir(resolve(target, "e2e1/build/mainnet")), { code: "ENOENT" });
  const documents = (network) =>
    Promise.all([resolve(E2E1_ROOT, ".."), target].map((r) => readFile(parameterDocumentPath(r, network), "utf8")));
  const [mainnetBefore, mainnetAfter] = await documents("mainnet");
  assert.equal(mainnetAfter, mainnetBefore);
  await assertClaimOwnerKeyInDocuments(
    target,
    consensus.verificationKeyCanonicalSha256For("rehearsal").claimOwner,
    "rehearsal",
  );
});

test("the record of the rehearsal's keys is the source of what the code pins", async () => {
  const path = resolve(E2E1_ROOT, "ceremony/rehearsal-only/transcript.json");
  // Its format is the one before records said what they are for; it says rehearsal-only, so it is still read.
  assert.equal(JSON.parse(await readFile(path, "utf8")).format, "ZSAT-CEREMONY-v2");
  const transcript = await readState(dirname(path));
  assert.deepEqual(keySetOf(transcript), { ...keySetOf(transcript), name: "rehearsal", isLaunch: false });
  assert.equal(transcript.beacon.iterationsExp, 10);
  assert.match(transcript.note, /^Made by the project alone, so the project could forge proofs/);
  for (const circuit of CIRCUITS) {
    const final = transcript.final[circuit.id];
    const built = transcript.build.circuits.find((row) => row.id === circuit.id);
    assert.equal(built.r1csSha256, circuit.r1csSha256);
    assert.equal(REHEARSAL_VERIFICATION_KEY_SHA256[circuit.consensusKey], final.verificationKeySha256);
    assert.equal(REHEARSAL_PROOF_ARTIFACTS[circuit.consensusKey].zkey.sha256, final.zkeySha256);
    // The witness generator pinned for the rehearsal is the frozen circuit's, the only one pin.mjs installs.
    assert.equal(REHEARSAL_PROOF_ARTIFACTS[circuit.consensusKey].wasm.sha256, circuit.wasmSha256);
  }
});

test("rehearsal-only keys cannot be pinned as a ceremony's, nor a ceremony's as the rehearsal's", async () => {
  const marked = [{ ...participant, name: "rehearsal-only (project)" }, ...complete.slice(1)];
  for (const [contributions, purpose, reason] of [
    [marked, undefined, /purpose differs from its contributions/],
    [undefined, "rehearsal-only", /purpose differs from its contributions/],
    [undefined, "something else", /unknown ceremony purpose/],
  ]) {
    const dir = await sealedFixture(contributions, purpose);
    const target = await pinTarget();
    const before = await pinnedSources(target);
    const result = run("pin.mjs", dir, [`--target=${target}`]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, reason);
    assert.deepEqual(await pinnedSources(target), before);
  }
});

test("after the pin, fix-parameters closes a document only when the code has every value", async () => {
  const dir = await sealedFixture();
  const target = await pinTarget();
  assert.equal(run("pin.mjs", dir, [`--target=${target}`]).status, 0);
  const path = parameterDocumentPath(target, "mainnet");
  const hashesPath = resolve(target, paramsDir, "upgrade-rule-hashes.mjs");
  const fix = (...extra) =>
    spawnSync(
      process.execPath,
      [resolve(E2E1_ROOT, "ceremony/fix-parameters.mjs"), "--network=mainnet", `--target=${target}`, ...extra],
      { encoding: "utf8" },
    );
  const files = () => Promise.all([path, hashesPath].map((file) => readFile(file, "utf8")));
  const before = await files();
  assert.match(fix().stdout, /Still open, so no hash:\n  Mint start height `M`\n  Treasury script\n/);
  assert.deepEqual(await files(), before);
  assert.equal(fix("--write").status, 0);
  const [openDocument, openHashes] = await files();
  assert.equal(openDocument, before[0]);
  assert.match(openHashes, /\n  mainnet: "",\n/);

  // The launch values go into consensus.mjs by hand, once.
  const consensusPath = resolve(target, paramsDir, "consensus.mjs");
  const address = (byte) => encodeSegwitAddress("bc", `5120${byte.repeat(32)}`);
  const filled = Object.entries({
    mintStartHeight: 987_654,
    treasuryAddress: address("01"),
    voucherPoolAddress: address("02"),
    voucherHotPayoutAddress: address("04"),
    noReferrerPayoutScriptHex: `5120${"03".repeat(32)}`,
  }).reduce(
    (text, [name, value]) => setLaunchValues(text, name, 4, { 0: value }),
    await readFile(consensusPath, "utf8"),
  );
  await writeFile(consensusPath, filled);
  const dry = fix();
  assert.equal(dry.status, 0, dry.stderr);
  assert.deepEqual(await files(), [openDocument, openHashes]);
  assert.equal(fix("--write").status, 0);
  const [parameters, hashes] = await files();
  assert.doesNotMatch(parameters, /TBD/);
  assert.match(parameters, /\| Mint start height `M` \| 987,654 \|/);
  assert.ok(hashes.includes(`\n  mainnet: "${hash(parameters)}",\n`));
  assert.match(dry.stdout, new RegExp(`SHA-256 ${hash(parameters)}`));
  // What a node of that release checks at its start.
  const released = await import(pathToFileURL(resolve(target, "packages/zsat-core/src/rules/rule-documents.mjs")).href);
  const [rules, encoding] = await Promise.all(
    ["zsat-rules-v4", "zsat-encoding-v4-phase1"].map((name) =>
      readFile(resolve(target, `docs/rules/${name}.md`), "utf8"),
    ),
  );
  assert.doesNotThrow(() => released.assertRuleDocuments("mainnet", { rules, encoding, parameters }));
  // Running it again changes nothing.
  assert.equal(fix("--write").status, 0);
  assert.deepEqual(await files(), [parameters, hashes]);
});

test("pin writes nothing when a proving file is missing", async () => {
  const dir = await sealedFixture();
  const target = await pinTarget();
  const before = await pinnedSources(target);
  const documentBefore = await readFile(parameterDocumentPath(target, "mainnet"), "utf8");
  await rm(resolve(dir, CIRCUITS.at(-1).id, CIRCUITS.at(-1).wasm));
  const result = run("pin.mjs", dir, [`--target=${target}`]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /ENOENT/);
  assert.deepEqual(await pinnedSources(target), before);
  assert.equal(await readFile(parameterDocumentPath(target, "mainnet"), "utf8"), documentBefore);
  await assert.rejects(readdir(resolve(target, "e2e1/build")), { code: "ENOENT" });
});

const { replacePinnedProofArtifacts } = await import("../ceremony/lib.mjs");
const artifactsSourcePath = resolve(E2E1_ROOT, "..", paramsDir, "proof-artifacts.mjs");
const filePin = (name) => ({ file: name, bytes: 1_234_567, sha256: hash(name) });

test("pinning proving files refuses an unknown circuit, a duplicated entry and malformed values", async () => {
  const source = await readFile(artifactsSourcePath, "utf8");
  const entry = { key: "claimOwner", wasm: filePin("a.wasm"), zkey: filePin("a.zkey") };
  const updated = replacePinnedProofArtifacts(source, [entry]);
  assert.ok(updated.includes(`      file: "a.zkey",\n      bytes: 1_234_567,\n      sha256: "${hash("a.zkey")}",\n`));
  // The other circuits' entries are untouched.
  for (const line of source.split("\n").filter((row) => /^  (transfer2x2Referral|hold): /.test(row))) {
    assert.ok(updated.includes(`\n${line}\n`));
  }
  assert.throws(() => replacePinnedProofArtifacts(source, [{ ...entry, key: "noSuchCircuit" }]), {
    message: "noSuchCircuit: expected one entry in MAINNET_PROOF_ARTIFACTS, found 0",
  });
  const line = "  claimOwner: Object.freeze({ wasm: unsetArtifact, zkey: unsetArtifact }),";
  assert.throws(() => replacePinnedProofArtifacts(source.replace(line, `${line}\n${line}`), [entry]), {
    message: "claimOwner: expected one entry in MAINNET_PROOF_ARTIFACTS, found 2",
  });
  for (const broken of [
    { sha256: "XYZ" },
    { sha256: "AB".repeat(32) },
    { bytes: 0 },
    { bytes: 1.5 },
    { bytes: "12" },
    { file: "" },
    { file: 'a".zkey' },
    { file: "../a.zkey" },
  ]) {
    assert.throws(() => replacePinnedProofArtifacts(source, [{ ...entry, zkey: { ...entry.zkey, ...broken } }]), {
      name: "TypeError",
    });
  }
  assert.throws(() => replacePinnedProofArtifacts("no block here", []), {
    message: "MAINNET_PROOF_ARTIFACTS block not found in proof-artifacts.mjs",
  });
});

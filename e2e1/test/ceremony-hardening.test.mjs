// The ceremony scripts against real snarkjs keys, from init to the pinned release, and what each of them refuses
// (reviews of 2026-12-23, CER-1 to CER-7, and of 2026-12-24, N-1 to N-4). The frozen circuits need minutes for every
// step, so two circuits of one constraint and a phase-1 file made here stand for them
// (helpers/ceremony-stand-ins.mjs): the scripts, the keys, the records and every check are the real ones.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { CIRCUITS, E2E1_ROOT, jsonText, LAUNCH_PHASE1, powersOfTau, zKey, zkeyName } from "../ceremony/lib.mjs";
import { entryHash, FORMAT, launchBinding, readRecord, requirePublishedHashes } from "../ceremony/record.mjs";
import { pinTarget, standInDigests, standInPreload } from "./helpers/ceremony-stand-ins.mjs";

const { getCurveFromName } = createRequire(resolve(E2E1_ROOT, "ceremony/lib.mjs"))("ffjavascript");
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const work = await mkdtemp(join(tmpdir(), "zsat-ceremony-hardening-"));
test.after(() => rm(work, { recursive: true, force: true }));
const BLOCK_HASH = "00000000000000000001a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f7";
const paramsDir = "packages/zsat-core/src/params";

// Two different circuits of one constraint, compiled as build.mjs compiles the frozen ones, under their file names.
const STAND_IN_CONSTRAINT = { "claim-owner": "c <== a * b;", "transfer2x2-referral": "c <== a * b + a;" };
async function standInBuild(dir) {
  const circuits = [];
  for (const circuit of CIRCUITS) {
    const source = resolve(dir, "src", basename(circuit.source));
    await mkdir(resolve(dir, circuit.id), { recursive: true });
    await mkdir(resolve(dir, "src"), { recursive: true });
    const body = `signal input a; signal input b; signal output c; ${STAND_IN_CONSTRAINT[circuit.id]}`;
    await writeFile(source, `pragma circom 2.0.0;\ntemplate Main() { ${body} }\ncomponent main = Main();\n`);
    const compiled = spawnSync(
      resolve(E2E1_ROOT, "node_modules/.bin/circom2"),
      [source, "--O2", "--r1cs", "--wasm", "-o", resolve(dir, circuit.id)],
      { encoding: "utf8" },
    );
    assert.equal(compiled.status, 0, compiled.stderr);
    // What build.mjs writes for the frozen circuits.
    circuits.push({ id: circuit.id, source: circuit.source, r1csSha256: circuit.r1csSha256 });
  }
  await writeFile(resolve(dir, "build-manifest.json"), JSON.stringify({ circuits }));
  return dir;
}

// A phase-1 file whose secret is the text given here: exactly the kind no launch ceremony may start from.
const curve = await getCurveFromName("bn128");
test.after(() => curve.terminate());
async function phase1File(name, entropy) {
  const [first, second, prepared] = ["new", "contributed", "prepared"].map((step) => resolve(work, `${name}-${step}`));
  await powersOfTau.newAccumulator(curve, 5, first);
  await powersOfTau.contribute(first, second, "stand-in", entropy);
  await powersOfTau.preparePhase2(second, prepared);
  return prepared;
}

const build = await standInBuild(resolve(work, "build"));
const ptau = await phase1File("phase1", "the stand-in for the launch phase-1 file");
const otherPtau = await phase1File("other", "a phase-1 file that somebody made alone");
const fileOf = async (contentOf) =>
  Object.fromEntries(await Promise.all(CIRCUITS.map(async (circuit) => [circuit.id, await contentOf(circuit)])));
const preload = resolve(work, "stand-ins.mjs");
await writeFile(
  preload,
  standInPreload(
    standInDigests({
      phase1: await readFile(ptau),
      r1cs: await fileOf((circuit) => readFile(resolve(build, circuit.id, circuit.r1cs))),
      wasm: await fileOf((circuit) => readFile(resolve(build, circuit.id, circuit.wasm))),
    }),
  ),
);

const node = (script, ...args) =>
  spawnSync(process.execPath, ["--import", preload, script, ...args], { encoding: "utf8" });
const cli = (script, ...args) => node(resolve(E2E1_ROOT, "ceremony", script), ...args);
const withFiles = (dir, { buildDir = build, ptauPath = ptau } = {}) => [
  `--ceremony=${dir}`,
  `--build=${buildDir}`,
  `--ptau=${ptauPath}`,
];
const passed = (result) => assert.equal(result.status, 0, result.stderr);
const init = (dir, purpose, files = {}) =>
  cli("init.mjs", `--purpose=${purpose}`, ...withFiles(dir, files).slice(1), `--out=${dir}`);
const round = (number) => String(number).padStart(4, "0");
const roundDir = (dir, number) => resolve(dir, "rounds", round(number));
const contribute = (dir, number, name) =>
  cli("contribute.mjs", `--in=${roundDir(dir, number - 1)}`, `--out=${roundDir(dir, number)}`, `--name=${name}`);
function verifyRound(dir, number, files = {}) {
  const position = number === 0 ? [] : [`--prev=${round(number - 1)}`, `--external=${number === 1 ? "no" : "yes"}`];
  return cli("verify-round.mjs", ...withFiles(dir, files), `--round=${round(number)}`, ...position);
}
const entriesOf = async (dir) => JSON.parse(await readFile(resolve(dir, "transcript.json"), "utf8")).entries;
// The record of a coordinator who writes what they like with an editor and makes every hash fit again.
async function rewriteRecord(dir, change, format = FORMAT) {
  const chained = [];
  for (const { hash, previous, type, ...fields } of change(await entriesOf(dir))) {
    const entry = { type, previous: chained.at(-1)?.hash ?? "0".repeat(64), ...JSON.parse(JSON.stringify(fields)) };
    chained.push({ ...entry, hash: entryHash(entry) });
  }
  await writeFile(resolve(dir, "transcript.json"), jsonText({ format, entries: chained }));
  return chained.at(-1).hash;
}
const copyOf = async (dir) => {
  const copy = await mkdtemp(join(work, "ceremony-"));
  await cp(dir, copy, { recursive: true });
  return copy;
};
const pinnedSources = (root) =>
  Promise.all(
    ["consensus.mjs", "verification-key-files.mjs", "proof-artifacts.mjs"]
      .map((file) => resolve(root, paramsDir, file))
      .concat(resolve(root, "e2e1/ceremony/sealed-record.mjs"))
      .map((path) => readFile(path, "utf8")),
  );
// Copies of the consensus package for --target. They are removed afterwards: a pin leaves keys in them.
const targets = [];
test.after(() => Promise.all(targets.map((target) => rm(target, { recursive: true, force: true }))));
async function newTarget() {
  targets.push(await pinTarget());
  return targets.at(-1);
}
// One copy for every pin that must be refused: nothing in it may ever change.
const untouched = await newTarget();
const untouchedSources = await pinnedSources(untouched);
async function refusesToPin(dir, reason, extra = [], files = {}) {
  const result = cli("pin.mjs", ...withFiles(dir, files), `--target=${untouched}`, ...extra);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, reason);
  assert.deepEqual(await pinnedSources(untouched), untouchedSources);
}

// The states the tests start from: after the project's own round, before the seal, and sealed.
const started = resolve(work, "started");
const open = resolve(work, "open");
const sealed = resolve(work, "sealed");
const NAMES = ["project", "alice", "bob", "carol"];
// A dry run, started in the CER-1 test from a phase-1 file that somebody made alone.
const dryRun = resolve(work, "dry-run");
const SEAL = ["--last=0004", "--block-height=900432", `--block-hash=${BLOCK_HASH}`];

test("a launch ceremony on stand-in files runs from init to the audit of the pinned release", async () => {
  passed(init(started, "mainnet"));
  const [start] = await entriesOf(started);
  assert.equal(start.purpose, "mainnet");
  assert.deepEqual(start.binding, launchBinding("mainnet"));
  assert.deepEqual(start.binding, {
    ceremony: "ZSAT-LAUNCH-CEREMONY",
    network: "mainnet",
    minExternalContributions: 3,
    phase1Sha256: "6b662a324867139fb1a20a324d90b6ff61856dfb23f59326909f14b0e2483ae0",
    phase1Blake2b: LAUNCH_PHASE1.blake2b,
    r1csSha256: {
      "claim-owner": "e59975dfc448ba0d66fe8e021213a20dd5d3866eb868473abc0ff4a0698e9995",
      "transfer2x2-referral": "90988f78c85a1231fb2fd2a9634ddd77a9a3325002a2d6ba1ff3b8c6f4f53d80",
    },
    beacon: { source: "bitcoin-mainnet-block-hash", iterationsExp: 10 },
  });
  assert.equal(start.phase1.sha256, LAUNCH_PHASE1.sha256);
  // A second start would replace the record of the first.
  assert.match(init(started, "mainnet").stderr, /has a record already/);
  passed(verifyRound(started, 0));
  passed(contribute(started, 1, NAMES[0]));
  passed(verifyRound(started, 1));

  await cp(started, open, { recursive: true });
  for (const number of [2, 3, 4]) {
    passed(contribute(open, number, NAMES[number - 1]));
    passed(verifyRound(open, number));
    const post = `--url=https://example.com/${NAMES[number - 1]}/post`;
    passed(cli("record-statement.mjs", `--ceremony=${open}`, `--round=${round(number)}`, post));
  }
  passed(cli("announce-beacon.mjs", `--ceremony=${open}`, "--height=900432", "--current-tip=900000"));

  await cp(open, sealed, { recursive: true });
  passed(cli("beacon.mjs", ...withFiles(sealed), ...SEAL));
  const { state, hash: sealHash } = await readRecord(sealed);
  assert.equal(state.beacon.iterationsExp, 10);
  for (const { id } of CIRCUITS) {
    assert.deepEqual(
      state.final[id].contributions.map((entry) => [entry.name, entry.beaconHash]),
      [...NAMES.map((name) => [name, undefined]), ["Bitcoin block 900432", BLOCK_HASH]],
    );
  }

  // The pin takes the published seal hash, and only the record that ends with it.
  await refusesToPin(sealed, /--seal-hash=<the published record hash of the seal> is required/);
  await refusesToPin(sealed, /CEREMONY_SEAL_HASH: the record in .* ends with [0-9a-f]{64}, not with --seal-hash/, [
    `--seal-hash=${"ab".repeat(32)}`,
  ]);
  const target = await newTarget();
  await cp(resolve(E2E1_ROOT, "ceremony"), resolve(target, "e2e1/ceremony"), { recursive: true });
  await symlink(resolve(E2E1_ROOT, "node_modules"), resolve(target, "e2e1/node_modules"));
  const pin = cli("pin.mjs", ...withFiles(sealed), `--target=${target}`, `--seal-hash=${sealHash}`);
  passed(pin);
  // Whoever pins sees whose ceremony it is.
  assert.ok(
    pin.stdout.startsWith(
      "This record is for mainnet. The outside contributions that count:\n" +
        "  round 0002: alice, https://example.com/alice/post\n" +
        "  round 0003: bob, https://example.com/bob/post\n" +
        "  round 0004: carol, https://example.com/carol/post\n",
    ),
  );
  const load = (path) => import(pathToFileURL(resolve(target, path)).href);
  assert.deepEqual((await load("e2e1/ceremony/sealed-record.mjs")).SEALED_RECORD_HASH, { mainnet: sealHash });
  assert.equal((await load(`${paramsDir}/launch-proof-keys.mjs`)).assertMainnetProofKeys(), true);
  const { MAINNET_PROOF_ARTIFACTS } = await load(`${paramsDir}/proof-artifacts.mjs`);
  for (const circuit of CIRCUITS) {
    assert.equal(MAINNET_PROOF_ARTIFACTS[circuit.consensusKey].wasm.sha256, circuit.wasmSha256);
    assert.equal(MAINNET_PROOF_ARTIFACTS[circuit.consensusKey].zkey.sha256, state.final[circuit.id].zkeySha256);
  }
  // A release names one record for good: another one is not pinned over it.
  const other = await copyOf(sealed);
  // The file name of the phase-1 file is not compared; its digests are.
  const renamed = (start) => ({ ...start, phase1: { ...start.phase1, file: "another-name.ptau" } });
  const otherHash = await rewriteRecord(other, (entries) => entries.with(0, renamed(entries[0])));
  const again = cli("pin.mjs", ...withFiles(other), `--target=${target}`, `--seal-hash=${otherHash}`);
  assert.match(
    again.stderr,
    new RegExp(`CEREMONY_SEAL_HASH: this checkout already pins .* mainnet record ${sealHash}`),
  );

  // The public audit of that release, which prints what to compare the phase-1 file with.
  const audit = (dir, ...extra) => node(resolve(target, "e2e1/ceremony/verify-all.mjs"), ...withFiles(dir), ...extra);
  const published = resolve(work, "published.txt");
  await writeFile(published, (await entriesOf(sealed)).map((entry) => entry.hash).join("\n"));
  const audited = audit(sealed, `--published=${published}`);
  passed(audited);
  assert.match(audited.stdout, /All keys verified\. Beacon: Bitcoin block 900432 = 0{19}1a2b3c/);
  assert.ok(audited.stdout.includes(`A launch ceremony's: ${LAUNCH_PHASE1.file}, 151078040 bytes\n`));
  assert.ok(audited.stdout.includes(`  SHA-256 ${LAUNCH_PHASE1.sha256}\n  BLAKE2b ${LAUNCH_PHASE1.blake2b}\n`));
  assert.ok(audited.stdout.includes(`Record: mainnet, 11 entries, newest hash ${sealHash}\n`));
  // N-1: what only the reader can check, with the hash to look for.
  const lastRound = (await entriesOf(sealed)).findLast((entry) => entry.type === "round");
  assert.equal(lastRound.round, "0004");
  assert.ok(
    audited.stdout.includes(
      `The last round, 0004, with record hash ${lastRound.hash}, and the announcement of the height must both be ` +
        "older than Bitcoin block 900432: ",
    ),
  );
  // Another record with keys that fit it, but not the one this release names.
  const refused = audit(other, "--no-published");
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, new RegExp(`CEREMONY_SEAL_HASH: this release pins .* "${sealHash}"`));
});

test("CER-1: a launch ceremony starts only from the phase-1 file fixed in the code", async () => {
  const readme = await readFile(resolve(E2E1_ROOT, "../node_modules/snarkjs/README.md"), "utf8");
  assert.deepEqual(LAUNCH_PHASE1, {
    file: "powersOfTau28_hez_final_17.ptau",
    bytes: 151_078_040,
    sha256: "6b662a324867139fb1a20a324d90b6ff61856dfb23f59326909f14b0e2483ae0",
    blake2b:
      "6247a3433948b35fbfae414fa5a9355bfb45f56efa7ab4929e669264a0258976" +
      "741dfbe3288bfb49828e5df02c2e633df38d2245e30162ae7e3bcca5b8b49345",
  });
  // The public source: the table of prepared files in the README of the pinned snarkjs.
  const row = readme.split("\n").find((line) => line.includes(`[${LAUNCH_PHASE1.file}]`));
  assert.ok(row.endsWith(`| ${LAUNCH_PHASE1.blake2b} |`));

  for (const purpose of ["mainnet", "signet"]) {
    const dir = resolve(work, `cer1-${purpose}`);
    const refused = init(dir, purpose, { ptauPath: otherPtau });
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /CEREMONY_PHASE1: a launch ceremony takes only powersOfTau28_hez_final_17\.ptau/);
    await assert.rejects(readFile(resolve(dir, "transcript.json")), { code: "ENOENT" });
  }
  // No argument announces another file, as --ptau-sha256 did.
  const announced = `--ptau-sha256=${sha256(await readFile(otherPtau))}`;
  const files = [`--build=${build}`, `--ptau=${otherPtau}`, `--out=${resolve(work, "cer1-announced")}`];
  assert.match(cli("init.mjs", "--purpose=mainnet", ...files, announced).stderr, /--ptau-sha256 is no longer an arg/);
  assert.match(cli("init.mjs", ...files).stderr, /--purpose=\.\.\. is required/);
  assert.match(cli("init.mjs", "--purpose=launch", ...files).stderr, /--purpose must be one of mainnet, signet, /);

  // A dry run may use any file. It says so from its first entry, and no step ever takes its keys for a network's
  // (CER-2 below).
  passed(init(dryRun, "dry-run", { ptauPath: otherPtau }));
  const [start] = await entriesOf(dryRun);
  assert.deepEqual([start.purpose, start.binding], ["dry-run", undefined]);
  assert.match(start.note, /^A dry run of the procedure on one machine\..* Never use these keys on any network\.$/);
  assert.equal(start.phase1.sha256, sha256(await readFile(otherPtau)));
});

test("CER-2: only the record of a launch ceremony, whole and of this format, is pinned as one", async () => {
  const binding = launchBinding("mainnet");
  const withStart = (change) => (entries) => entries.with(0, change(structuredClone(entries[0])));
  const without = (name) => withStart((start) => (delete start.binding[name], start));
  const cases = [
    ...Object.keys(binding).map((name) => [without(name), new RegExp(`CEREMONY_BINDING: .* ${name}`)]),
    [withStart((start) => ((start.binding.minExternalContributions = 2), start)), /BINDING: .* minExternalContrib/],
    [withStart((start) => ((start.binding.beacon.iterationsExp = 11), start)), /CEREMONY_BINDING: .* beacon/],
    [withStart((start) => ((start.binding.network = "signet"), start)), /CEREMONY_BINDING: .* network/],
    [withStart((start) => ((start.binding.extra = true), start)), /CEREMONY_BINDING: .* extra/],
    [withStart((start) => (delete start.binding, start)), /CEREMONY_BINDING: .* ceremony, network, minExternal/],
    [withStart((start) => ((start.phase1.sha256 = "ab".repeat(32)), start)), /CEREMONY_PHASE1: the record's phase-1/],
    [withStart((start) => ((start.build.circuits[0].r1csSha256 = "ab".repeat(32)), start)), /CEREMONY_R1CS/],
    // The format before this one had no mark at all: such a record is a rehearsal's, whatever is in it.
    [withStart(({ purpose, binding: unused, ...start }) => start), /CEREMONY_UNMARKED: this record does not say/],
    [(entries) => entries, /CEREMONY_UNMARKED: a ZSAT-CEREMONY-v2 record is read only if it says rehearsal-/, "v2"],
    [withStart((start) => ({ ...start, purpose: "dry-run" })), /CEREMONY_BINDING: a dry-run record is no launch/],
    [
      withStart(({ binding: unused, ...start }) => ({ ...start, purpose: "dry-run" })),
      /purpose differs from its contributions: round 0001 is by "project"/,
    ],
    // No name of a launch ceremony has a mark of the other two, in any case of its letters.
    ...["Dry-Run alice", "alice (REHEARSAL-ONLY)"].map((participant) => [
      (entries) => entries.with(3, { ...entries[3], participant }),
      new RegExp(`purpose differs from its contributions: round 0002 is by "${participant.replace(/[()]/g, "\\$&")}"`),
    ]),
  ];
  const dir = await copyOf(sealed);
  const honest = await entriesOf(dir);
  for (const [index, [change, reason, format]] of cases.entries()) {
    const sealHash = await rewriteRecord(dir, () => change(honest), format === "v2" ? "ZSAT-CEREMONY-v2" : FORMAT);
    await assert.rejects(readRecord(dir), reason);
    // Every step reads the record this way; the pin is run for the first case and for the records without a mark.
    if (index === 0 || /UNMARKED/.test(reason.source)) await refusesToPin(dir, reason, [`--seal-hash=${sealHash}`]);
  }
  await rewriteRecord(dir, () => honest);
  // A ceremony for signet is bound to signet; this release has no columns for its keys, and mainnet's are not taken.
  const signet = dir;
  const signetHash = await rewriteRecord(
    signet,
    withStart((start) => ({ ...start, purpose: "signet", binding: launchBinding("signet") })),
  );
  assert.equal((await readRecord(signet)).state.purpose, "signet");
  await refusesToPin(signet, /CEREMONY_NO_COLUMNS: this release has no columns for the keys of a signet ceremony/, [
    `--seal-hash=${signetHash}`,
  ]);
});

test("N-4: a dry run passes every check of a launch ceremony's pin, and nothing of it is ever written", async () => {
  const files = { ptauPath: otherPtau };
  const names = NAMES.map((name) => `dry-run ${name}`);
  // Without the mark in the name, the round does not go on record.
  passed(verifyRound(dryRun, 0, files));
  passed(contribute(dryRun, 1, NAMES[0]));
  assert.match(verifyRound(dryRun, 1, files).stderr, /purpose differs from its contributions: round 0001 is by "pr/);
  await rm(roundDir(dryRun, 1), { recursive: true });
  for (const number of [1, 2, 3, 4]) {
    passed(contribute(dryRun, number, names[number - 1]));
    passed(verifyRound(dryRun, number, files));
    if (number === 1) continue;
    const post = `--url=https://example.com/${NAMES[number - 1]}/post`;
    passed(cli("record-statement.mjs", `--ceremony=${dryRun}`, `--round=${round(number)}`, post));
  }
  passed(cli("announce-beacon.mjs", `--ceremony=${dryRun}`, "--height=900432", "--current-tip=900000"));
  passed(cli("beacon.mjs", ...withFiles(dryRun, files), ...SEAL));
  const { state, hash: sealHash } = await readRecord(dryRun);
  assert.deepEqual([state.purpose, state.beacon.blockHeight, state.binding], ["dry-run", 900_432, undefined]);

  // The pin asks a dry run for what it asks a launch ceremony for, and checks the same files.
  await refusesToPin(dryRun, /--seal-hash=<the published record hash of the seal> is required/, [], files);
  await refusesToPin(
    dryRun,
    /CEREMONY_SEAL_HASH: the record in .* ends with/,
    [`--seal-hash=${"ab".repeat(32)}`],
    files,
  );
  const withSealHash = [`--seal-hash=${sealHash}`];
  await refusesToPin(dryRun, /phase-1 file differs/, withSealHash);
  // With everything right it stops where a launch ceremony's keys would be written.
  await refusesToPin(
    dryRun,
    new RegExp(
      "CEREMONY_DRY_RUN: every check of a launch ceremony's pin passed for this record, and nothing is written: " +
        "it is a dry run's, and its keys are never pinned, for any network",
    ),
    withSealHash,
    files,
  );
  assert.deepEqual(
    await Promise.all(
      ["mainnet", "rehearsal"].map((set) => readdir(resolve(untouched, "e2e1/build", set)).catch(() => 0)),
    ),
    [0, 0],
  );
  // The public audit compares with pinned values, and a dry run has none.
  const audit = cli("verify-all.mjs", ...withFiles(dryRun, files), "--no-published");
  assert.equal(audit.status, 1);
  assert.match(
    audit.stderr,
    /CEREMONY_DRY_RUN: this record is a dry run's: its keys are never pinned, for any network/,
  );
});

test("N-1: the announced height closes the contributions, and the published list needs the last round", async () => {
  // The coordinator knows the beacon block and adds a round of their own before sealing: twice, to choose.
  const dir = await copyOf(open);
  const before = await entriesOf(dir);
  passed(contribute(dir, 5, "project again"));
  const refused = cli("verify-round.mjs", ...withFiles(dir), "--round=0005", "--prev=0004", "--external=no");
  assert.equal(refused.status, 1);
  assert.match(
    refused.stderr,
    /CEREMONY_ROUNDS_CLOSED: beacon height 900432 is announced, and no round is added after that\. Seal with/,
  );
  assert.deepEqual(await entriesOf(dir), before);
  assert.match(
    cli("beacon.mjs", ...withFiles(dir), "--last=0005", ...SEAL.slice(1)).stderr,
    /rounds\/0005\/manifest\.json|CEREMONY_ROUNDS/,
  );
  // Written with an editor, in the place where it would have to be: the announcement then has another hash than the
  // one that was published before the block.
  const height = before.findIndex((entry) => entry.type === "beacon-height");
  const fifth = { ...before[height - 2], round: "0005", participant: "project again", external: false };
  await rewriteRecord(dir, () => before.toSpliced(height + 1, 0, fifth));
  await assert.rejects(readRecord(dir), /CEREMONY_ROUNDS_CLOSED: beacon height 900432 is announced/);
  await rewriteRecord(dir, () => before.toSpliced(height, 0, fifth));
  const rewritten = await entriesOf(dir);
  assert.equal((await readRecord(dir)).state.rounds.length, 6);
  assert.notEqual(rewritten[height + 1].hash, before[height].hash);
  assert.throws(
    () => requirePublishedHashes(rewritten, [before[height].hash]),
    new RegExp(`CEREMONY_PUBLISHED: ${before[height].hash} is not in this record`),
  );

  // The reader's list: the last round, the announcement and the seal, each of them.
  const entries = await entriesOf(sealed);
  const needed = ["round", "beacon-height", "seal"].map(
    (type) => entries.findLast((entry) => entry.type === type).hash,
  );
  assert.deepEqual(needed, [entries[7].hash, entries[9].hash, entries[10].hash]);
  assert.equal(requirePublishedHashes(entries, needed).length, 8);
  for (const [index, which] of ["last round's", "beacon-height", "seal"].entries()) {
    assert.throws(
      () => requirePublishedHashes(entries, needed.toSpliced(index, 1)),
      new RegExp(`CEREMONY_PUBLISHED: your list of published hashes lacks the ${which} entry ${needed[index]}`),
    );
  }
  // An older round in its place is not the last one.
  assert.throws(() => requirePublishedHashes(entries, [entries[5].hash, ...needed.slice(1)]), /lacks the last round's/);
});

test("N-3: a record holds nothing that the rules do not read, and is read only as the tools write it", async () => {
  const dir = await copyOf(sealed);
  const honest = await entriesOf(dir);
  const path = resolve(dir, "transcript.json");
  const written = await readFile(path, "utf8");
  assert.equal(written, jsonText({ format: FORMAT, entries: honest }));
  assert.deepEqual(
    honest.map((entry) => entry.type),
    [
      "start",
      "round",
      "round",
      "round",
      "statement",
      "round",
      "statement",
      "round",
      "statement",
      "beacon-height",
      "seal",
    ],
  );
  // One more field in an entry of each kind, every hash made to fit.
  for (const index of [0, 1, 3, 4, 9, 10]) {
    await rewriteRecord(dir, () => honest.with(index, { ...honest[index], extra: 1 }));
    const reason = new RegExp(`CEREMONY_RECORD: the ${honest[index].type} entry has a field that no rule reads: extra`);
    await assert.rejects(readRecord(dir), reason);
  }
  const deviations = [
    { type: "contributions-discounted", discountedRounds: ["0004"], atTip: 900_001, reason: "the randomness leaked" },
    {
      type: "beacon-height-voided",
      voidedHeight: 900_432,
      blockAlreadyKnown: false,
      atTip: 900_002,
      reason: "too few count now",
    },
  ];
  await rewriteRecord(dir, () => honest.toSpliced(10, 1, ...deviations));
  assert.equal((await readRecord(dir)).state.announcedBeaconHeight, undefined);
  for (const index of [0, 1]) {
    await rewriteRecord(dir, () =>
      honest.toSpliced(10, 1, ...deviations.with(index, { ...deviations[index], by: "x" })),
    );
    await assert.rejects(
      readRecord(dir),
      new RegExp(`the ${deviations[index].type} entry has a field that no rule reads: by`),
    );
  }
  const withEntry = (index, change) => () => honest.with(index, change(structuredClone(honest[index])));
  const cases = [
    [withEntry(0, (start) => ({ ...start, note: "a note" })), /CEREMONY_RECORD: a launch ceremony has no note/],
    [withEntry(1, (first) => ({ ...first, participant: "nobody" })), /CEREMONY_RECORD: round 0000 has no contribution/],
    [
      withEntry(10, (seal) => ((seal.beacon.note = "x"), seal)),
      /the seal's beacon has a field that no rule reads: note/,
    ],
    // A post with a key beside it would be another person's than the same post without.
    [
      withEntry(4, (entry) => ((entry.statement.publicKey = "ssh-ed25519 AAAA"), entry)),
      /CEREMONY_RECORD: the statement of round 0002 has a field that no rule reads: publicKey/,
    ],
    [withEntry(4, (entry) => ((entry.statement.kind = "ssh-signature"), entry)), /the statement of round 0002 has a f/],
    [
      withEntry(4, (entry) => (delete entry.statement.url, entry)),
      /CEREMONY_STATEMENT: the statement of round 0002 lacks url/,
    ],
    [
      withEntry(4, (entry) => ((entry.statement.kind = "word of mouth"), entry)),
      /round 0002: unknown statement word of/,
    ],
  ];
  for (const [change, reason] of cases) {
    await rewriteRecord(dir, change);
    await assert.rejects(readRecord(dir), reason);
  }
  // Three participants behind one post, told apart only by a field that a post does not have.
  const onePost = (entry, index) =>
    entry.type === "statement"
      ? {
          ...entry,
          statement: { ...entry.statement, url: "https://example.com/alice/post", publicKey: `key ${index}` },
        }
      : entry;
  await rewriteRecord(dir, () => honest.map(onePost));
  await assert.rejects(readRecord(dir), /the statement of round 0002 has a field that no rule reads: publicKey/);
  const withoutKey = ({ statement, ...entry }) =>
    statement ? { ...entry, statement: { ...statement, publicKey: undefined } } : entry;
  await rewriteRecord(dir, () => honest.map(onePost).map(withoutKey));
  await assert.rejects(readRecord(dir), /round 0002 has the same public key or account: one person counts once/);

  // The file itself: the same entries and hashes, spelled another way.
  const notSpelled = /CEREMONY_RECORD: transcript\.json is not spelled as these tools write it/;
  const twice = written.replace(
    '      "purpose": "mainnet",\n',
    '      "purpose": "dry-run",\n      "purpose": "mainnet",\n',
  );
  assert.equal(JSON.parse(twice).entries[0].purpose, "mainnet");
  assert.notEqual(twice, written);
  const spellings = [
    jsonText({ format: FORMAT, purpose: "dry-run", entries: honest }),
    jsonText({ entries: honest, format: FORMAT }),
    twice,
    JSON.stringify({ format: FORMAT, entries: honest }),
    written.replaceAll("\n", "\r\n"),
    `${written}\n`,
  ];
  for (const text of spellings) {
    assert.deepEqual(JSON.parse(text).entries, honest);
    await writeFile(path, text);
    await assert.rejects(readRecord(dir), notSpelled);
  }
  // Half a file, as after a crash of a tool that wrote it in place.
  await writeFile(path, written.slice(0, written.length / 2));
  await assert.rejects(
    readRecord(dir),
    /CEREMONY_RECORD: transcript\.json is not whole \(.*\)\. Take the newest published copy/,
  );
  await writeFile(path, written);
  assert.equal((await readRecord(dir)).hash, honest.at(-1).hash);
});

test("each step compares the phase-1 file it is given, whatever the steps before it did", async () => {
  const files = { ptauPath: otherPtau };
  const { hash: sealHash } = await readRecord(sealed);
  await refusesToPin(
    sealed,
    /CEREMONY_PHASE1: a launch ceremony takes only powersOfTau28_hez_final_17\.ptau/,
    [`--seal-hash=${sealHash}`],
    files,
  );
  const audit = cli("verify-all.mjs", ...withFiles(sealed, files), "--no-published");
  assert.equal(audit.status, 1);
  assert.match(audit.stderr, /CEREMONY_PHASE1: a launch ceremony takes only powersOfTau28_hez_final_17\.ptau/);
  // A record that is no launch ceremony's names its own file: here the keys of the rehearsal network.
  const rehearsal = cli(
    "verify-all.mjs",
    ...withFiles(resolve(E2E1_ROOT, "ceremony/rehearsal-only"), files),
    "--no-published",
  );
  assert.equal(rehearsal.status, 1);
  assert.match(rehearsal.stderr, /Error: phase-1 file differs/);

  const running = await copyOf(started);
  const before = await readFile(resolve(running, "transcript.json"), "utf8");
  const again = verifyRound(running, 1, files);
  assert.equal(again.status, 1);
  assert.match(again.stderr, /Error: phase-1 file differs/);
  assert.equal(await readFile(resolve(running, "transcript.json"), "utf8"), before);
  const unsealed = await copyOf(open);
  const seal = cli("beacon.mjs", ...withFiles(unsealed, files), ...SEAL);
  assert.equal(seal.status, 1);
  assert.match(seal.stderr, /Error: phase-1 file differs/);
  await assert.rejects(readdir(resolve(unsealed, "final")), { code: "ENOENT" });
});

test("CER-3: a beacon handed back as a contribution is refused in its own round, which can be done again", async () => {
  const dir = await copyOf(started);
  await mkdir(roundDir(dir, 2));
  for (const { id } of CIRCUITS) {
    const [from, to] = [1, 2].map((number) => resolve(roundDir(dir, number), zkeyName(id)));
    assert.ok(await zKey.beacon(from, to, "mallory", "ab".repeat(32), 10));
  }
  const before = await entriesOf(dir);
  const refused = verifyRound(dir, 2);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /CEREMONY_CONTRIBUTION_KIND: contribution #2 \(mallory\) is a beacon, not a secret/);
  assert.deepEqual(await entriesOf(dir), before);
  // Nothing is lost: the same round is contributed again and goes on record.
  await rm(roundDir(dir, 2), { recursive: true });
  passed(contribute(dir, 2, "alice"));
  passed(verifyRound(dir, 2));
  assert.equal((await readRecord(dir)).state.rounds.at(-1).participant, "alice");
});

test("CER-4: a key sealed with another iteration count is refused, whatever its record says", async () => {
  const dir = await copyOf(sealed);
  const zkeySha256 = {};
  for (const { id } of CIRCUITS) {
    const [from, to] = [resolve(roundDir(dir, 4), zkeyName(id)), resolve(dir, "final", zkeyName(id))];
    assert.ok(await zKey.beacon(from, to, "Bitcoin block 900432", BLOCK_HASH, 11));
    zkeySha256[id] = sha256(await readFile(to));
  }
  const resealed = (iterationsExp) => (entries) => {
    const seal = structuredClone(entries.at(-1));
    seal.beacon.iterationsExp = iterationsExp;
    for (const { id } of CIRCUITS) seal.final[id].zkeySha256 = zkeySha256[id];
    return entries.with(-1, seal);
  };
  // The record says what was done.
  const honestHash = await rewriteRecord(dir, resealed(11));
  await assert.rejects(readRecord(dir), /CEREMONY_BEACON_ITERATIONS: the beacon must be of 2\^10 iterations/);
  await refusesToPin(dir, /CEREMONY_BEACON_ITERATIONS: the beacon must be of 2\^10 iterations/, [
    `--seal-hash=${honestHash}`,
  ]);
  // The record says 10: the key itself shows the count.
  const hash = await rewriteRecord(dir, resealed(10));
  assert.equal((await readRecord(dir)).state.beacon.iterationsExp, 10);
  await refusesToPin(dir, /CEREMONY_BEACON_ITERATIONS: contribution #5 is a beacon of 2\^11 iterations; only 2\^10/, [
    `--seal-hash=${hash}`,
  ]);
});

test("CER-5: a name that contribute.mjs would refuse is refused by the coordinator's step too", async () => {
  const withName = async (name) => {
    const dir = await copyOf(started);
    await mkdir(roundDir(dir, 2));
    for (const { id } of CIRCUITS) {
      const [from, to] = [1, 2].map((number) => resolve(roundDir(dir, number), zkeyName(id)));
      assert.ok(await zKey.contribute(from, to, name, "entropy of a participant without contribute.mjs"));
    }
    return dir;
  };
  // Not ASCII; a terminal control sequence; a colon, after which snarkjs prints the contribution's hash.
  for (const name of ["é".repeat(64), "alice \u001b[2J\u001b[1;1H", "alice: zk fan"]) {
    const dir = await withName(name);
    const before = await entriesOf(dir);
    const refused = verifyRound(dir, 2);
    assert.equal(refused.status, 1);
    assert.match(
      refused.stderr,
      /CEREMONY_NAME: the participant's name must be 1 to 64 printable ASCII characters, without a colon/,
    );
    assert.deepEqual(await entriesOf(dir), before);
  }
  // The longest name: snarkjs itself keeps 64 characters of a longer one.
  const longest = await withName("a".repeat(65));
  passed(verifyRound(longest, 2));
  assert.equal((await readRecord(longest)).state.rounds.at(-1).participant, "a".repeat(64));
  // The record has the rule itself, for one written with an editor.
  const edited = await copyOf(open);
  await rewriteRecord(edited, (entries) => entries.with(2, { ...entries[2], participant: "é".repeat(64) }));
  await assert.rejects(readRecord(edited), /CEREMONY_NAME: round 0001: a participant's name is 1 to 64 printable/);
  await rewriteRecord(edited, (entries) => entries.with(2, { ...entries[2], participant: "al:ice" }));
  await assert.rejects(
    readRecord(edited),
    /CEREMONY_NAME: round 0001: a participant's name is 1 to 64 printable ASCII characters, without a colon/,
  );
  // N-2: the participant hears it at once, from the same rule, and nothing is written.
  for (const name of ["https://x.com/alice", "alice: zk fan", "é", "a".repeat(65)]) {
    const refused = contribute(started, 2, name);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /TypeError: --name must be 1 to 64 printable ASCII characters, without a colon/);
    await assert.rejects(readdir(roundDir(started, 2)), { code: "ENOENT" });
  }
  // A name of 64 characters, with every other sign.
  const dir = await copyOf(started);
  const widest = "x.com/alice (zk fan) <a@b.c> #1 ~ `!@$%^&*_-+=|\\'\",;?/[]{}".padEnd(64, ".");
  assert.equal(widest.length, 64);
  passed(contribute(dir, 2, widest));
  passed(verifyRound(dir, 2));
  assert.equal((await readRecord(dir)).state.rounds.at(-1).participant, widest);
});

test("CER-6: init and verify-round read the R1CS files themselves, not what the manifest says", async () => {
  // A build directory whose manifest names the frozen circuits, with another R1CS file in it.
  const swapped = resolve(work, "build-swapped");
  await cp(build, swapped, { recursive: true });
  const [claim, transfer] = CIRCUITS;
  await cp(resolve(build, transfer.id, transfer.r1cs), resolve(swapped, claim.id, claim.r1cs));
  const reason = /CEREMONY_R1CS: claim-owner: the R1CS file in --build has [0-9a-f]{64}, not the frozen circuit's/;
  const dir = resolve(work, "cer6");
  const refused = init(dir, "mainnet", { buildDir: swapped });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, reason);
  await assert.rejects(readFile(resolve(dir, "transcript.json")), { code: "ENOENT" });

  const running = await copyOf(started);
  passed(contribute(running, 2, "alice"));
  const before = await entriesOf(running);
  assert.match(verifyRound(running, 2, { buildDir: swapped }).stderr, reason);
  assert.deepEqual(await entriesOf(running), before);
  assert.match(cli("beacon.mjs", ...withFiles(await copyOf(open), { buildDir: swapped }), ...SEAL).stderr, reason);
});

test("CER-7: pin installs only the frozen circuits' witness generators", async () => {
  const swapped = resolve(work, "build-other-wasm");
  await cp(build, swapped, { recursive: true });
  const [claim, transfer] = CIRCUITS;
  await cp(resolve(build, claim.id, claim.wasm), resolve(swapped, transfer.id, transfer.wasm));
  const { hash: sealHash } = await readRecord(sealed);
  await refusesToPin(
    sealed,
    /CEREMONY_WASM: transfer2x2-referral: the wasm in --build is not the frozen circuit's witness generator/,
    [`--seal-hash=${sealHash}`],
    { buildDir: swapped },
  );
});

test("a signed statement is on record only with the attestation.txt that contribute.mjs wrote", async () => {
  const dir = await copyOf(started);
  passed(contribute(dir, 2, "alice"));
  passed(verifyRound(dir, 2));
  const row = (await readRecord(dir)).state.rounds.at(-1);
  const path = resolve(roundDir(dir, 2), "attestation.txt");
  const written = await readFile(path, "utf8");
  assert.equal(
    written,
    `ZSAT ceremony contribution
participant: alice
previous round: 0001

claim-owner contribution hash: ${row.contributionHashes["claim-owner"]}
claim-owner output zkey sha256: ${row.zkeys["claim-owner"]}
transfer2x2-referral contribution hash: ${row.contributionHashes["transfer2x2-referral"]}
transfer2x2-referral output zkey sha256: ${row.zkeys["transfer2x2-referral"]}
`,
  );
  const key = resolve(work, "alice-key");
  assert.equal(spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "", "-f", key]).status, 0);
  const signAndRecord = async (text) => {
    await writeFile(path, text);
    await rm(`${path}.sig`, { force: true });
    assert.equal(spawnSync("ssh-keygen", ["-Y", "sign", "-f", key, "-n", "zsat-ceremony", path]).status, 0);
    const files = [`--signature=${path}.sig`, `--public-key=${key}.pub`, "--public-key-url=https://example.com/key"];
    return cli("record-statement.mjs", `--ceremony=${dir}`, "--round=0002", ...files);
  };
  const before = await entriesOf(dir);
  const refused = await signAndRecord(`${written}Read my page: https://example.com/\n`);
  assert.equal(refused.status, 1);
  assert.match(
    refused.stderr,
    /CEREMONY_STATEMENT: round 0002: the signed text is not .* Line 9 must be "", and is "Read my page: https:/,
  );
  assert.deepEqual(await entriesOf(dir), before);
  passed(await signAndRecord(written));
  assert.equal((await entriesOf(dir)).at(-1).statement.message, written);
});

test("a launch ceremony's height is announced only from a tip mainnet can have, and not too far ahead", async () => {
  const dir = await copyOf(open);
  const toAnnounce = (entries) => entries.filter((entry) => entry.type !== "beacon-height");
  await rewriteRecord(dir, toAnnounce);
  const before = await entriesOf(dir);
  const announce = (ceremony, height, tip) =>
    cli("announce-beacon.mjs", `--ceremony=${ceremony}`, `--height=${height}`, `--current-tip=${tip}`);
  const noHeight = /TypeError: --current-tip must be a block height, in digits/;
  const tooLow = /CEREMONY_TIP: \d+ is not the current height of Bitcoin mainnet, which passed 900000 in 2025/;
  for (const [height, tip, reason] of [
    ...["", "tip", "900000.5", "9e5", " 900000", "-1", "0x100000", "0900000"].map((text) => ["982432", text, noHeight]),
    ["", "982000", /TypeError: --height must be a block height, in digits/],
    ["982432", "0", tooLow],
    ["982432", "98200", tooLow],
    ["900431", "899999", tooLow],
    ["900431", "900000", /beacon height must be at least 432 blocks ahead/],
    ["904321", "900000", /beacon height must be at most 4320 blocks ahead/],
    ["9004320", "900000", /beacon height must be at most 4320 blocks ahead/],
  ]) {
    const refused = announce(dir, height, tip);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, reason, `${height} ${tip}`);
    assert.deepEqual(await entriesOf(dir), before);
  }
  passed(announce(dir, "900432", "900000"));
  await rewriteRecord(dir, toAnnounce);
  passed(announce(dir, "904320", "900000"));
  // Whoever reads a record applies the limit too.
  const tooFar = (entry) => (entry.type === "beacon-height" ? { ...entry, height: 904_321 } : entry);
  await rewriteRecord(dir, (entries) => entries.map(tooFar));
  await assert.rejects(readRecord(dir), /beacon height must be at most 4320 blocks ahead/);
  // The same for the tip of a deviation, before anything else gave one.
  await rewriteRecord(dir, toAnnounce);
  const deviate = (tip) =>
    cli(
      "record-deviation.mjs",
      `--ceremony=${dir}`,
      `--current-tip=${tip}`,
      "--reason=the randomness leaked",
      "--discount=0004",
    );
  assert.match(deviate("").stderr, noHeight);
  assert.match(deviate("0").stderr, tooLow);
  passed(deviate("900000"));
  // A dry run is on no chain. The rehearsal's keys were announced from a tip of 0 and are still read.
  const practice = await copyOf(dryRun);
  await rewriteRecord(practice, (entries) => toAnnounce(entries).slice(0, -1));
  passed(announce(practice, "432", "0"));
  await rewriteRecord(practice, toAnnounce);
  passed(announce(practice, "4321", "0"));
  const rehearsal = (await readRecord(resolve(E2E1_ROOT, "ceremony/rehearsal-only"))).state;
  assert.equal(rehearsal.announcedAtTip, 0);
});

test("a launch ceremony is sealed only with what can be a mainnet block hash", async () => {
  const dir = await copyOf(open);
  const reason =
    /CEREMONY_BLOCK_HASH: a launch ceremony's beacon is a Bitcoin mainnet block hash: .* first 16 of them 0/;
  const reversed = BLOCK_HASH.match(/../g).toReversed().join("");
  for (const blockHash of ["ab".repeat(32), reversed, `${"0".repeat(15)}1${"ab".repeat(24)}`]) {
    const refused = cli("beacon.mjs", ...withFiles(dir), ...SEAL.slice(0, 2), `--block-hash=${blockHash}`);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, reason);
    await assert.rejects(readdir(resolve(dir, "final")), { code: "ENOENT" });
  }
  // The record has the rule itself: whoever reads a sealed record applies it.
  const read = async (blockHash) => {
    const copy = await copyOf(sealed);
    const withHash = (seal) => ({ ...seal, beacon: { ...seal.beacon, blockHash } });
    await rewriteRecord(copy, (entries) => entries.with(-1, withHash(entries.at(-1))));
    return (await readRecord(copy)).state.beacon.blockHash;
  };
  await assert.rejects(read(`${"0".repeat(15)}1${"ab".repeat(24)}`), reason);
  await assert.rejects(read(BLOCK_HASH.toUpperCase()), reason);
  const fewest = `${"0".repeat(16)}${"ab".repeat(24)}`;
  assert.equal(await read(fewest), fewest);
  // The rehearsal's keys were sealed with the hash of a fixed text.
  const rehearsal = (await readRecord(resolve(E2E1_ROOT, "ceremony/rehearsal-only"))).state;
  assert.match(rehearsal.beacon.blockHash, /^[1-9a-f][0-9a-f]{63}$/);
});

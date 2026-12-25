// Shared helpers for the Groth16 phase-2 ceremony scripts. See ceremony/README.md for the procedure.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

export const E2E1_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const { zKey, powersOfTau } = createRequire(import.meta.url)("snarkjs");

// Every circuit in the mainnet launch ceremony. One ceremony covers all of them; each circuit has its own zkey chain,
// and every participant contributes to every chain in the same round.
// consensusKey names the entry in MAINNET_VERIFICATION_KEY_SHA256 (zsat-core/src/params/verification-key-files.mjs).
// Decided 2026-11-21: hold (the chat holding proof) is not in the launch ceremony. It is not consensus, and private
// chat stays off until it has its own client, relay, audit and a separate hold-only ceremony (README "Circuits").
// wasm is the witness generator inside a circuit's build directory. wasmFile and zkeyFile are the names the proving
// files are served under and pinned with in MAINNET_PROOF_ARTIFACTS (zsat-core/src/params/proof-artifacts.mjs).
// r1csSha256 is the frozen circuit's: build.mjs refuses sources that compile to anything else, and init.mjs,
// verify-round.mjs and beacon.mjs refuse a build directory whose R1CS file is another. wasmSha256 is the witness
// generator the pinned compiler writes beside that R1CS; pin.mjs installs no other. Regtest and signet do not use these
// sources for TRANSFER: their development key belongs to circuits/development/.
export const CIRCUITS = Object.freeze([
  Object.freeze({
    id: "claim-owner",
    source: "circuits/claim_owner.circom",
    r1cs: "claim_owner.r1cs",
    r1csSha256: "e59975dfc448ba0d66fe8e021213a20dd5d3866eb868473abc0ff4a0698e9995",
    wasm: "claim_owner_js/claim_owner.wasm",
    wasmSha256: "dd43fc7e499d8c2f7ab03928d2b06a6dc3afb245bea163d8dd9b472e15f35edc",
    wasmFile: "claim_owner.wasm",
    zkeyFile: "claim_owner.zkey",
    consensusKey: "claimOwner",
  }),
  Object.freeze({
    id: "transfer2x2-referral",
    source: "circuits/transfer2x2-referral.circom",
    r1cs: "transfer2x2-referral.r1cs",
    r1csSha256: "90988f78c85a1231fb2fd2a9634ddd77a9a3325002a2d6ba1ff3b8c6f4f53d80",
    wasm: "transfer2x2-referral_js/transfer2x2-referral.wasm",
    wasmSha256: "00ecd49773cb677d4977a8b438199aa71417d76704e12dd9ac9bc370f5a1fbf7",
    wasmFile: "transfer2x2-referral.wasm",
    zkeyFile: "transfer2x2-referral.zkey",
    consensusKey: "transfer2x2Referral",
  }),
]);

// The one phase-1 file of a launch ceremony. No argument of any script replaces it: whoever knows the secrets behind
// another file can forge proofs for both circuits, however many honest participants follow.
// Public source: the Hermez "powersOfTau28_hez" phase 1 (Perpetual Powers of Tau, prepared for phase 2), power 17. The
// snarkjs README lists the file with this BLAKE2b-512 in its table of prepared files (row "17"; in the pinned snarkjs
// 0.7.6: node_modules/snarkjs/README.md). SHA-256 and the size are of that same file; upstream publishes neither, so
// check the BLAKE2b against upstream and compute the SHA-256 yourself (ceremony/README.md has commands that run on
// macOS and Linux alike; verify-all.mjs prints both digests of the file it is given).
// Downloaded 2026-12-12 from https://circom.info/powersOfTau28_hez_final_17.ptau, the address in the upstream README of
// that day. The README of the pinned snarkjs 0.7.6 lists an older address, which answered 403 then. The digests decide,
// not the address.
export const LAUNCH_PHASE1 = Object.freeze({
  file: "powersOfTau28_hez_final_17.ptau",
  bytes: 151_078_040,
  sha256: "6b662a324867139fb1a20a324d90b6ff61856dfb23f59326909f14b0e2483ae0",
  blake2b:
    "6247a3433948b35fbfae414fa5a9355bfb45f56efa7ab4929e669264a0258976" +
    "741dfbe3288bfb49828e5df02c2e633df38d2245e30162ae7e3bcca5b8b49345",
});

// What a record is for, written in its first entry and so in every hash after it (record.mjs). A launch ceremony names
// its network. The other two are never a launch ceremony's: rehearsal-only keys are made by the project alone for the
// rehearsal network (rehearsal-keys.sh), and a dry run walks through the procedure on one machine (dry-run.sh). Every
// participant name of those two carries the mark, inside the keys themselves, and no name of a launch ceremony may.
export const LAUNCH_NETWORKS = Object.freeze(["mainnet", "signet"]);
export const REHEARSAL_ONLY = "rehearsal-only";
export const DRY_RUN = "dry-run";
export const PURPOSES = Object.freeze([...LAUNCH_NETWORKS, REHEARSAL_ONLY, DRY_RUN]);
export const isLaunchPurpose = (purpose) => LAUNCH_NETWORKS.includes(purpose);
// A launch ceremony's beacon is the hash of the Bitcoin mainnet block at a height announced in advance (README, 5b).
export const BEACON_SOURCE = "bitcoin-mainnet-block-hash";
// Bitcoin mainnet passed this height in June 2025, long before these tools existed. A lower current tip in a launch
// ceremony is a typing error, and one of 0 would let a height be announced whose block everybody knows already.
export const MIN_LAUNCH_TIP = 900_000;
// A mainnet block hash, as explorers show it, starts with at least this many zero digits (64 zero bits): the difficulty
// has asked for that since March 2014, and in 2026 asks for 19. So the margin is a factor of thousands, and yet no
// other hash, no mistyped first digits and no hash with its bytes in reverse order pass by accident.
const BLOCK_HASH_ZERO_DIGITS = 16;
const LAUNCH_BLOCK_HASH = new RegExp(`^0{${BLOCK_HASH_ZERO_DIGITS}}[0-9a-f]{${64 - BLOCK_HASH_ZERO_DIGITS}}$`);

/**
 * Refuse a launch ceremony's beacon that cannot be a mainnet block hash. Whether it is the hash of the announced
 * height's block, only a look at the chain shows (README, step 6). A rehearsal may use any 32 bytes.
 */
export function requireLaunchBlockHash(purpose, blockHash) {
  if (isLaunchPurpose(purpose) && !LAUNCH_BLOCK_HASH.test(blockHash)) {
    throw new Error(
      "CEREMONY_BLOCK_HASH: a launch ceremony's beacon is a Bitcoin mainnet block hash: 64 lower-case hex digits, " +
        `the first ${BLOCK_HASH_ZERO_DIGITS} of them 0`,
    );
  }
}
// A participant's public name: what contribute.mjs accepts, and all that verify-round.mjs and a record take. No colon:
// snarkjs prints "contribution #N <name>: <hash>", and the name is read back from that line.
const PARTICIPANT_NAME = /^(?!.*:)[\x21-\x7e](?:[\x20-\x7e]{0,62}[\x21-\x7e])?$/;
export const PARTICIPANT_NAME_RULE = "1 to 64 printable ASCII characters, without a colon";
export const isParticipantName = (name) => typeof name === "string" && PARTICIPANT_NAME.test(name);

// The columns the keys of a record go to (NETWORK_PROOF_KEY_SET in zsat-core/src/params/consensus.mjs). A launch
// ceremony fills its network's and never the development keys of regtest and signet.
export const PINNED_FILE_HASHES = "MAINNET_VERIFICATION_KEY_SHA256";
export const PINNED_CANONICAL_HASHES = "MAINNET_VERIFICATION_KEY_CANONICAL_SHA256";
export const PINNED_PROOF_ARTIFACTS = "MAINNET_PROOF_ARTIFACTS";
const KEY_SETS = Object.freeze({
  mainnet: Object.freeze({
    fileHashes: PINNED_FILE_HASHES,
    canonicalHashes: PINNED_CANONICAL_HASHES,
    artifacts: PINNED_PROOF_ARTIFACTS,
    zkeyFile: (circuit) => circuit.zkeyFile,
  }),
  rehearsal: Object.freeze({
    fileHashes: "REHEARSAL_VERIFICATION_KEY_SHA256",
    canonicalHashes: "REHEARSAL_VERIFICATION_KEY_CANONICAL_SHA256",
    artifacts: "REHEARSAL_PROOF_ARTIFACTS",
    zkeyFile: (circuit) => circuit.zkeyFile.replace(/\.zkey$/, `-${REHEARSAL_ONLY}.zkey`),
  }),
});
const KEY_SET_OF_PURPOSE = Object.freeze({ mainnet: "mainnet", [REHEARSAL_ONLY]: "rehearsal" });
const isPinBlock = (kind, name) => Object.values(KEY_SETS).some((keySet) => keySet[kind] === name);

/**
 * Where the keys of a record belong. It is read from the record, not from an argument, so that no mistyped command pins
 * a rehearsal's keys for mainnet. A dry run's keys belong nowhere.
 */
export function keySetOf(transcript) {
  const { purpose } = transcript;
  if (!PURPOSES.includes(purpose)) throw new Error(`unknown ceremony purpose ${purpose}`);
  if (purpose === DRY_RUN) {
    throw new Error("CEREMONY_DRY_RUN: this record is a dry run's: its keys are never pinned, for any network");
  }
  const name = KEY_SET_OF_PURPOSE[purpose];
  if (!name) {
    throw new Error(`CEREMONY_NO_COLUMNS: this release has no columns for the keys of a ${purpose} ceremony`);
  }
  return { name, isLaunch: isLaunchPurpose(purpose), ...KEY_SETS[name] };
}

// Rewrites the given entries of one block in the source that holds it and keeps every other line of the block
// (entries of circuits outside the ceremony, comments). Each key must appear exactly once.
export function replacePinnedVerificationKeyHashes(source, entries, blockName = PINNED_FILE_HASHES) {
  if (!isPinBlock("fileHashes", blockName) && !isPinBlock("canonicalHashes", blockName)) {
    throw new TypeError(`${blockName} is not a block the ceremony may rewrite`);
  }
  const block = new RegExp(String.raw`export const ${blockName} = Object\.freeze\(\{\n([\s\S]*?)\n\}\);`);
  const match = block.exec(source);
  if (!match) throw new Error(`${blockName} block not found`);
  let body = match[1];
  for (const { key, sha256 } of entries) {
    if (!/^[A-Za-z][A-Za-z0-9]*$/.test(key)) throw new TypeError(`invalid verification key name ${key}`);
    if (!/^[0-9a-f]{64}$/.test(sha256)) throw new TypeError(`${key}: verification key hash must be 64 hex digits`);
    // An entry is empty until the first pin.
    const line = new RegExp(`^(  ${key}: )"(?:[0-9a-f]{64})?",$`, "gm");
    const count = [...body.matchAll(line)].length;
    if (count !== 1) throw new Error(`${key}: expected one pinned entry in ${blockName}, found ${count}`);
    body = body.replace(line, `$1"${sha256}",`);
  }
  return source.replace(block, `export const ${blockName} = Object.freeze({\n${body}\n});`);
}

// Rewrites the given circuits' entries of one block in proof-artifacts.mjs source: the wasm and zkey that a prover of
// its network may load. Entries of circuits outside the ceremony (hold) and everything else stay as they are.
export function replacePinnedProofArtifacts(source, entries, blockName = PINNED_PROOF_ARTIFACTS) {
  if (!isPinBlock("artifacts", blockName)) throw new TypeError(`${blockName} is not a block the ceremony may rewrite`);
  const block = new RegExp(String.raw`export const ${blockName} = Object\.freeze\(\{\n([\s\S]*?)\n\}\);`);
  const match = block.exec(source);
  if (!match) throw new Error(`${blockName} block not found in proof-artifacts.mjs`);
  let body = match[1];
  const pin = (kind, { file, bytes, sha256 }, key) => {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(file)) throw new TypeError(`${key}: invalid ${kind} file name`);
    if (!Number.isSafeInteger(bytes) || bytes <= 0)
      throw new TypeError(`${key}: ${kind} size must be a positive integer`);
    if (!/^[0-9a-f]{64}$/.test(sha256)) throw new TypeError(`${key}: ${kind} hash must be 64 hex digits`);
    const digits = String(bytes).replace(/\B(?=(\d{3})+$)/g, "_");
    const fields = [`file: "${file}",`, `bytes: ${digits},`, `sha256: "${sha256}",`];
    return [`    ${kind}: Object.freeze({`, ...fields.map((field) => `      ${field}`), "    }),"].join("\n");
  };
  for (const { key, wasm, zkey } of entries) {
    if (!/^[A-Za-z][A-Za-z0-9]*$/.test(key)) throw new TypeError(`invalid circuit name ${key}`);
    // One entry: on one line while empty, over several lines once pinned.
    const entry = new RegExp(`^  ${key}: Object\\.freeze\\(\\{(?: .* |\\n(?:    .*\\n)+  )\\}\\),$`, "gm");
    const count = [...body.matchAll(entry)].length;
    if (count !== 1) throw new Error(`${key}: expected one entry in ${blockName}, found ${count}`);
    const lines = [`  ${key}: Object.freeze({`, pin("wasm", wasm, key), pin("zkey", zkey, key), "  }),"];
    body = body.replace(entry, () => lines.join("\n"));
  }
  return source.replace(block, () => `export const ${blockName} = Object.freeze({\n${body}\n});`);
}

/** refused-proof-keys.mjs with more rehearsal key digests; those it has stay, whatever is pinned now. */
export function addRefusedRehearsalKeys(source, digests) {
  const block = /export const REFUSED_REHEARSAL_KEY_DIGESTS = Object\.freeze\(\[\n([^\]]*)\]\)/;
  const match = block.exec(source);
  if (!match) throw new Error("REFUSED_REHEARSAL_KEY_DIGESTS block not found");
  const added = [...new Set(digests)].filter((digest) => !match[1].includes(`"${digest}"`));
  if (added.some((digest) => !/^[0-9a-f]{64}$/.test(digest))) throw new TypeError("a key digest must be 64 hex digits");
  const lines = added.map((digest) => `  "${digest}",\n`).join("");
  return source.replace(
    block,
    () => `export const REFUSED_REHEARSAL_KEY_DIGESTS = Object.freeze([\n${match[1]}${lines}])`,
  );
}

/** sealed-record.mjs with the seal hash of one network's launch ceremony. A release names one record for good. */
export function replaceSealedRecordHash(source, network, hash) {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new TypeError("a record hash must be 64 hex digits");
  const line = new RegExp(`^(  ${network}: )"([0-9a-f]{64})?",$`, "gm");
  const found = [...source.matchAll(line)];
  if (found.length !== 1)
    throw new Error(`${network}: expected one entry in SEALED_RECORD_HASH, found ${found.length}`);
  const [[, , pinned]] = found;
  if (pinned !== undefined && pinned !== hash) {
    throw new Error(`CEREMONY_SEAL_HASH: this checkout already pins the keys of the ${network} record ${pinned}`);
  }
  return source.replace(line, `$1"${hash}",`);
}

// Beacon: 2^10 SHA-256 iterations over a Bitcoin block hash announced in advance (see README, step 6). The count is
// part of the beacon: with a free count, whoever seals could try many and keep the final key they like best. So it is
// fixed here, and every chain that is read must show this count in its beacon (contributionsFromLog).
export const BEACON_ITERATIONS_EXP = 10;

export function parseArgs(argv, required = []) {
  const args = {};
  for (const item of argv) {
    const match = /^--([a-z0-9-]+)(?:=(.*))?$/.exec(item);
    if (!match) throw new TypeError(`unexpected argument ${item}`);
    args[match[1]] = match[2] ?? true;
  }
  for (const name of required) if (typeof args[name] !== "string") throw new TypeError(`--${name}=... is required`);
  return args;
}

/** A block height as an argument: decimal digits and nothing else. Number("") would be 0. */
export function parseHeight(text, name) {
  const height = /^(?:0|[1-9][0-9]*)$/.test(text) ? Number(text) : NaN;
  if (!Number.isSafeInteger(height)) throw new TypeError(`--${name} must be a block height, in digits`);
  return height;
}

export function sha256File(path) {
  return new Promise((resolvePromise, reject) => {
    const hash = createHash("sha256");
    createReadStream(path)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", reject)
      .on("end", () => resolvePromise(hash.digest("hex")));
  });
}

/** Size, SHA-256 and BLAKE2b-512 of a file, read once. */
export function fileDigests(path) {
  return new Promise((resolvePromise, reject) => {
    const hashes = { sha256: createHash("sha256"), blake2b: createHash("blake2b512") };
    let bytes = 0;
    createReadStream(path)
      .on("data", (chunk) => {
        bytes += chunk.length;
        hashes.sha256.update(chunk);
        hashes.blake2b.update(chunk);
      })
      .on("error", reject)
      .on("end", () =>
        resolvePromise({ bytes, sha256: hashes.sha256.digest("hex"), blake2b: hashes.blake2b.digest("hex") }),
      );
  });
}

/** Refuse any phase-1 file but the launch ceremonies' one. `digests` is fileDigests of the file. */
export function requireLaunchPhase1({ sha256, blake2b }) {
  if (sha256 !== LAUNCH_PHASE1.sha256 || blake2b !== LAUNCH_PHASE1.blake2b) {
    throw new Error(
      `CEREMONY_PHASE1: a launch ceremony takes only ${LAUNCH_PHASE1.file} with SHA-256 ${LAUNCH_PHASE1.sha256}; ` +
        `this file has ${sha256}`,
    );
  }
}

/** Refuse a build directory whose R1CS files are not the frozen circuits'. */
export async function requireFrozenR1cs(buildDir) {
  for (const circuit of CIRCUITS) {
    const actual = await sha256File(resolve(buildDir, circuit.id, circuit.r1cs));
    if (actual !== circuit.r1csSha256) {
      throw new Error(`CEREMONY_R1CS: ${circuit.id}: the R1CS file in --build has ${actual}, not the frozen circuit's`);
    }
  }
}

export async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

/** A JSON file exactly as these tools write it. A record is read back only in this spelling (record.mjs). */
export const jsonText = (value) => JSON.stringify(value, null, 2) + "\n";

// Written beside the file and renamed over it: a crash in between leaves the file as it was, never half of the new one.
export async function writeJson(path, value) {
  await mkdir(dirname(path), { recursive: true });
  const partial = `${path}.partial`;
  await writeFile(partial, jsonText(value));
  await rename(partial, path);
}

export const zkeyName = (circuitId) => `${circuitId}.zkey`;

// snarkjs reports results only through its logger, so the verifier collects the lines it needs.
export function capturingLogger({ echo = true } = {}) {
  const lines = [];
  const errors = [];
  return {
    lines,
    errors,
    info(message) {
      lines.push(String(message));
      if (echo) console.log(message);
    },
    debug() {},
    warn(message) {
      lines.push(String(message));
      console.warn(message);
    },
    error(message) {
      errors.push(String(message));
      console.error(message);
    },
  };
}

// Extracts the ordered contribution list that zKey.verifyFromInit prints after a successful verification.
// Each entry is the 64-byte contribution hash (hex) plus the participant name, and for a beacon its public value.
export function contributionsFromLog(lines) {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    // The name ends at the last colon of its line: one with a colon of its own is read whole, and refused as a name.
    const match = /^contribution #(\d+) ?(.*):\s*([\s\S]*)$/.exec(lines[i]);
    if (!match) continue;
    const hash = match[3].replace(/\s+/g, "");
    if (!/^[0-9a-f]{128}$/.test(hash)) throw new Error(`unreadable contribution hash in snarkjs log: ${lines[i]}`);
    const entry = { index: Number(match[1]), name: match[2].trim(), hash };
    const beacon = /^Beacon generator: ([0-9a-f]+)$/.exec(lines[i + 1] ?? "");
    if (beacon) {
      entry.beaconHash = beacon[1];
      const iterations = /^Beacon iterations Exp: (\d+)$/.exec(lines[i + 2] ?? "");
      if (iterations?.[1] !== String(BEACON_ITERATIONS_EXP)) {
        throw new Error(
          `CEREMONY_BEACON_ITERATIONS: contribution #${entry.index} is a beacon of 2^${iterations?.[1] ?? "?"} ` +
            `iterations; only 2^${BEACON_ITERATIONS_EXP} is accepted`,
        );
      }
    }
    out.push(entry);
  }
  // snarkjs prints the newest contribution first; return them in chain order.
  out.sort((a, b) => a.index - b.index);
  if (out.some((entry, i) => entry.index !== i + 1)) throw new Error("snarkjs log has a gap in the contribution list");
  return out;
}

export async function verifyChain({ r1csPath, ptauPath, zkeyPath }) {
  const logger = capturingLogger({ echo: false });
  const ok = await zKey.verifyFromR1cs(r1csPath, ptauPath, zkeyPath, logger);
  if (!ok) throw new Error(`zkey ${zkeyPath} does not verify:\n${logger.errors.join("\n")}`);
  const circuitHash = logger.lines.find((line) => line.startsWith("Circuit Hash:"));
  return {
    circuitHash: circuitHash ? circuitHash.replace(/^Circuit Hash:/, "").replace(/\s+/g, "") : null,
    contributions: contributionsFromLog(logger.lines),
  };
}

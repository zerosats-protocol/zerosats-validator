// Shared helpers for the Groth16 phase-2 ceremony scripts. See ceremony/README.md for the procedure.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

export const E2E1_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const { zKey, powersOfTau } = createRequire(import.meta.url)("snarkjs");

// Every circuit in the mainnet launch ceremony. One ceremony covers all of them; each circuit has its own zkey chain,
// and every participant contributes to every chain in the same round.
// consensusKey names the entry in VERIFICATION_KEY_SHA256 (packages/zsat-core/src/params/consensus.mjs).
// Project decision: hold (the chat holding proof) is not in the launch ceremony. It is not consensus, and private chat
// stays off until it has its own client, relay, audit and a separate hold-only ceremony (README "Circuits").
export const CIRCUITS = Object.freeze([
  Object.freeze({
    id: "claim-owner",
    source: "circuits/claim_owner.circom",
    r1cs: "claim_owner.r1cs",
    consensusKey: "claimOwner",
  }),
  Object.freeze({
    id: "transfer2x2-referral",
    source: "circuits/transfer2x2-referral.circom",
    r1cs: "transfer2x2-referral.r1cs",
    consensusKey: "transfer2x2Referral",
  }),
]);

// Rewrites the given entries of the VERIFICATION_KEY_SHA256 block in consensus.mjs source and keeps every other line
// of the block (entries of circuits outside the ceremony, comments). Each key must appear exactly once.
export function replacePinnedVerificationKeyHashes(source, entries) {
  const block = new RegExp(String.raw`export const VERIFICATION_KEY_SHA256 = Object\.freeze\(\{\n([\s\S]*?)\n\}\);`);
  const match = block.exec(source);
  if (!match) throw new Error("VERIFICATION_KEY_SHA256 block not found in consensus.mjs");
  let body = match[1];
  for (const { key, sha256 } of entries) {
    if (!/^[A-Za-z][A-Za-z0-9]*$/.test(key)) throw new TypeError(`invalid verification key name ${key}`);
    if (!/^[0-9a-f]{64}$/.test(sha256)) throw new TypeError(`${key}: verification key hash must be 64 hex digits`);
    const line = new RegExp(`^(  ${key}: )"[0-9a-f]{64}",$`, "gm");
    const count = [...body.matchAll(line)].length;
    if (count !== 1) throw new Error(`${key}: expected one pinned entry in VERIFICATION_KEY_SHA256, found ${count}`);
    body = body.replace(line, `$1"${sha256}",`);
  }
  return source.replace(block, `export const VERIFICATION_KEY_SHA256 = Object.freeze({\n${body}\n});`);
}

// Beacon: 2^10 SHA-256 iterations over a Bitcoin block hash announced in advance (see README, step 6).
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

export function sha256File(path) {
  return new Promise((resolvePromise, reject) => {
    const hash = createHash("sha256");
    createReadStream(path)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", reject)
      .on("end", () => resolvePromise(hash.digest("hex")));
  });
}

export async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

export async function writeJson(path, value) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(value, null, 2) + "\n");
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
// Each entry is the 64-byte contribution hash (hex) plus the participant name, or the beacon parameters.
export function contributionsFromLog(lines) {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const match = /^contribution #(\d+) ?(.*?):\s*([\s\S]*)$/.exec(lines[i]);
    if (!match) continue;
    const hash = match[3].replace(/\s+/g, "");
    if (!/^[0-9a-f]{128}$/.test(hash)) throw new Error(`unreadable contribution hash in snarkjs log: ${lines[i]}`);
    const entry = { index: Number(match[1]), name: match[2].trim(), hash };
    const beacon = /^Beacon generator: ([0-9a-f]+)$/.exec(lines[i + 1] ?? "");
    if (beacon) entry.beaconHash = beacon[1];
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

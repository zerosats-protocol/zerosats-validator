// Wallet scan v2 (DESIGN-SCAN-V2-20261130 §2.1): a running hash over every block record /notes/scan serves, so a
// wallet that downloaded its scan from one node can ask the other nodes for one short value instead of the whole scan.
//
//   scanAcc(mintStart - 1) = SHA256(UTF8("ZSAT-SCAN-ACC-v1\0") || UTF8(network))
//   scanAcc(h)             = SHA256(scanAcc(h - 1) || SHA256(UTF8(canonical JSON of block h's record)))
//
// The record is hashed as the wallet receives it: the /notes/scan wire JSON (bigints already decimal strings, undefined
// fields absent), reduced to the fields normalizeNoteScanBlocks compares between nodes, minus the three fields a wallet
// can derive (stateRootGroupRoots, frontier, previousNoteRoot), so a later slimmer scan page needs no new version, and
// minus the decode diagnostics (payloadDecodeFailureCount, newCommitments[].payloadDecodeFailure).
// Release rule: any change that alters what this hashes for a block (a scan record field, its encoding, the field
// lists here or in normalizeNoteScanBlocks) must raise SCAN_ACC_VERSION and change SCAN_ACC_DOMAIN.
// Canonical JSON: object keys sorted at every level, no whitespace; the values are strings, safe integers, null,
// booleans, arrays and objects only. The node (chain-follower) and the wallet call these same functions.
import { sha256 } from "@noble/hashes/sha2.js";
import { normalizeNoteScanBlocks } from "./note-scan-agreement.mjs";

export const SCAN_ACC_VERSION = 1;
export const SCAN_ACC_DOMAIN = "ZSAT-SCAN-ACC-v1\0";
// Derivable fields left out of the hash.
const DERIVABLE_FIELDS = ["stateRootGroupRoots", "frontier", "previousNoteRoot"];
// Diagnostics left out (Fable M-2): how many payloads a node failed to decode says something about its decoder, not
// about the chain, and two honest releases may differ in it.
const DIAGNOSTIC_FIELDS = ["payloadDecodeFailureCount"];
const DIAGNOSTIC_COMMITMENT_FIELDS = ["payloadDecodeFailure"];
const HASH_HEX_PATTERN = /^[0-9a-f]{64}$/;
const utf8 = new TextEncoder();

function toHex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function fromHex(hex) {
  if (typeof hex !== "string" || !HASH_HEX_PATTERN.test(hex)) throw new TypeError("scanAcc must be 64 lowercase hex");
  const bytes = new Uint8Array(32);
  for (let index = 0; index < 32; index += 1) bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  return bytes;
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value === null || typeof value !== "object") {
    if (typeof value === "number" && !Number.isSafeInteger(value)) {
      throw new TypeError("scan record numbers must be safe integers");
    }
    if (value !== null && !["string", "number", "boolean"].includes(typeof value)) {
      throw new TypeError(`scan record values must be JSON values, not ${typeof value}`);
    }
    return JSON.stringify(value);
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

/** The starting value for a network: the accumulator before the network's first replayed block. */
export function scanAccSeed(network) {
  if (typeof network !== "string" || network.length === 0) throw new TypeError("network is required");
  return toHex(sha256(utf8.encode(`${SCAN_ACC_DOMAIN}${network}`)));
}

/** The canonical JSON text of a /notes/scan block that the accumulator hashes. */
export function scanAccBlockText(wireBlock) {
  if (!wireBlock || typeof wireBlock !== "object" || Array.isArray(wireBlock)) {
    throw new TypeError("a scan block record is required");
  }
  const [normalized] = normalizeNoteScanBlocks([wireBlock]);
  for (const field of [...DERIVABLE_FIELDS, ...DIAGNOSTIC_FIELDS]) delete normalized[field];
  if (Array.isArray(normalized.newCommitments)) {
    for (const commitment of normalized.newCommitments) {
      for (const field of DIAGNOSTIC_COMMITMENT_FIELDS) delete commitment[field];
    }
  }
  return canonicalJson(normalized);
}

/** scanAcc after `wireBlock`, given the value after the block before it (or scanAccSeed for the first block). */
export function nextScanAcc(previousScanAcc, wireBlock) {
  const blockDigest = sha256(utf8.encode(scanAccBlockText(wireBlock)));
  const input = new Uint8Array(64);
  input.set(fromHex(previousScanAcc), 0);
  input.set(blockDigest, 32);
  return toHex(sha256(input));
}

/** scanAcc after the last of `wireBlocks` (consecutive /notes/scan blocks), starting from `previousScanAcc`. */
export function scanAccOverBlocks(previousScanAcc, wireBlocks) {
  let scanAcc = previousScanAcc;
  for (const block of wireBlocks) scanAcc = nextScanAcc(scanAcc, block);
  return scanAcc;
}

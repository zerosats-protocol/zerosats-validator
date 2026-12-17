// Loads a circuit's wasm or zkey and checks it against its network's pins before snarkjs may use it.
import { sha256 } from "@noble/hashes/sha2.js";
import { proofArtifactsFor } from "../../packages/zsat-core/src/params/proof-artifacts.mjs";

export const PROOF_ARTIFACT_MISMATCH = "PROOF_ARTIFACT_MISMATCH";
export const PROOF_ARTIFACT_NOT_PINNED = "PROOF_ARTIFACT_NOT_PINNED";

const toHex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

async function artifactBytes(source, label) {
  if (source instanceof Uint8Array) return source;
  if (source instanceof ArrayBuffer) return new Uint8Array(source);
  if (typeof source === "string" || source instanceof URL) {
    const response = await globalThis.fetch(source);
    if (!response.ok) throw new Error(`${label} download failed with HTTP ${response.status}`);
    return new Uint8Array(await response.arrayBuffer());
  }
  throw new TypeError(`${label} must be a URL or its bytes`);
}

// Checked files by network, circuit and kind: a page proves many times (selectNotes merges) but downloads and hashes
// once.
const verifiedArtifacts = new Map();

/**
 * Returns the artifact as snarkjs's in-memory file. Throws { code: PROOF_ARTIFACT_MISMATCH, circuit, kind, file }
 * when the bytes are not the pinned file, { code: PROOF_ARTIFACT_NOT_PINNED } when the network has none yet.
 */
export async function loadPinnedProofArtifact(circuit, kind, source, network) {
  const pinned = proofArtifactsFor(network)[circuit]?.[kind];
  if (!pinned) throw new TypeError(`no pinned ${kind} for circuit ${circuit}`);
  if (!pinned.sha256) {
    throw Object.assign(new Error(`no ${kind} is pinned for ${circuit} on ${network}`), {
      code: PROOF_ARTIFACT_NOT_PINNED,
      circuit,
      kind,
    });
  }
  const cacheKey = `${network}/${circuit}/${kind}`;
  const cached = verifiedArtifacts.get(cacheKey);
  // snarkjs gets its own copy each time: neither the caller nor an earlier proof can change cached, checked bytes.
  if (cached && (typeof source === "string" || source instanceof URL)) return { type: "mem", data: cached.slice() };
  // Hash a private copy, so bytes the caller still holds cannot change between the check and the proof.
  const bytes = (await artifactBytes(source, pinned.file)).slice();
  if (bytes.length !== pinned.bytes || toHex(sha256(bytes)) !== pinned.sha256) {
    throw Object.assign(new Error(`${pinned.file} does not match its pinned SHA-256`), {
      code: PROOF_ARTIFACT_MISMATCH,
      circuit,
      kind,
      file: pinned.file,
    });
  }
  verifiedArtifacts.set(cacheKey, bytes);
  return { type: "mem", data: bytes.slice() };
}

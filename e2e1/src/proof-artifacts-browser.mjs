// Loads a circuit's wasm or zkey and checks it against PROOF_ARTIFACTS before snarkjs may use it.
import { sha256 } from "@noble/hashes/sha2.js";
import { PROOF_ARTIFACTS } from "../../packages/zsat-core/src/params/proof-artifacts.mjs";

export const PROOF_ARTIFACT_MISMATCH = "PROOF_ARTIFACT_MISMATCH";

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

// Checked files by circuit and kind: a page proves many times (selectNotes merges) but downloads and hashes once.
const verifiedArtifacts = new Map();

/**
 * Returns the artifact as snarkjs's in-memory file. Throws { code: PROOF_ARTIFACT_MISMATCH, circuit, kind, file }
 * when the bytes are not the pinned file.
 */
export async function loadPinnedProofArtifact(circuit, kind, source) {
  const pinned = PROOF_ARTIFACTS[circuit]?.[kind];
  if (!pinned) throw new TypeError(`no pinned ${kind} for circuit ${circuit}`);
  const cacheKey = `${circuit}/${kind}`;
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

import { readFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createClaimOwnerProofInBrowser } from "./claim-owner-browser.mjs";
import { decodeGroth16Proof, verifyGroth16 } from "./groth16-proof-binary.mjs";
import { loadVerificationKey } from "./verification-keys.mjs";
import { claimOwnerPublicSignals } from "../../packages/zsat-core/src/rules/claim-owner-signals.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const buildDir = resolve(root, "build/claim-owner");

export async function createClaimOwnerProof({
  ownerId,
  claimPayloadHash,
  spendSecret,
  wasmPath = resolve(buildDir, "claim_owner_js/claim_owner.wasm"),
  zkeyPath = resolve(buildDir, "claim_owner-local-test.zkey"),
  verificationKeyPath = resolve(buildDir, "verification_key.json"),
}) {
  const verificationKey = await loadVerificationKey("claim-owner", verificationKeyPath);
  return createClaimOwnerProofInBrowser({
    ownerId,
    claimPayloadHash,
    spendSecret,
    wasmUrl: new Uint8Array(await readFile(wasmPath)),
    zkeyUrl: new Uint8Array(await readFile(zkeyPath)),
    verificationKey,
  });
}

export async function verifyClaimOwnerProof({
  ownerId,
  claimPayloadHash,
  proof,
  verificationKeyPath = resolve(buildDir, "verification_key.json"),
}) {
  const verificationKey = await loadVerificationKey("claim-owner", verificationKeyPath);
  try {
    const statement = { ownerId, claimPayloadHash };
    const signals = claimOwnerPublicSignals(statement);
    const proofBytes = proof instanceof Uint8Array ? proof : proof?.proof;
    if (!(proofBytes instanceof Uint8Array) || proofBytes.length !== 256) return false;
    return await verifyGroth16(verificationKey, signals, decodeGroth16Proof(proofBytes));
  } catch {
    return false;
  }
}

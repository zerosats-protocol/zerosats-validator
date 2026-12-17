import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createClaimOwnerProofInBrowser } from "./claim-owner-browser.mjs";
import { decodeGroth16Proof, verifyGroth16 } from "./groth16-proof-binary.mjs";
import { proofFilesDir, verificationKeyPathFor } from "./proof-key-files.mjs";
import { loadVerificationKey } from "./verification-keys.mjs";
import { claimOwnerPublicSignals } from "../../packages/zsat-core/src/rules/claim-owner-signals.mjs";

// The development proving files; a mainnet caller names its own.
const developmentDir = proofFilesDir("claim-owner", "regtest");

export async function createClaimOwnerProof({
  ownerId,
  claimPayloadHash,
  spendSecret,
  wasmPath = resolve(developmentDir, "claim_owner_js/claim_owner.wasm"),
  zkeyPath = resolve(developmentDir, "claim_owner-local-test.zkey"),
  network,
  verificationKeyPath = verificationKeyPathFor("claim-owner", network),
}) {
  const verificationKey = await loadVerificationKey("claim-owner", verificationKeyPath, network);
  return createClaimOwnerProofInBrowser({
    ownerId,
    claimPayloadHash,
    spendSecret,
    wasmUrl: new Uint8Array(await readFile(wasmPath)),
    zkeyUrl: new Uint8Array(await readFile(zkeyPath)),
    verificationKey,
    network,
  });
}

/** The claim_owner verifier bound to one network's pinned key. */
export function claimOwnerProofVerifierFor(network) {
  return (options) => verifyClaimOwnerProof({ ...options, network });
}

export async function verifyClaimOwnerProof({
  ownerId,
  claimPayloadHash,
  proof,
  network,
  verificationKeyPath = verificationKeyPathFor("claim-owner", network),
}) {
  const verificationKey = await loadVerificationKey("claim-owner", verificationKeyPath, network);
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

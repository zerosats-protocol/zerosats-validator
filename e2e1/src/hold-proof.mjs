import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { groth16 } from "./groth16-browser.mjs";
import { decodeGroth16Proof, encodeGroth16Proof, verifyGroth16 } from "./groth16-proof-binary.mjs";
import { holdPublicSignals } from "./hold-proof-input.mjs";
import { loadVerificationKey } from "./verification-keys.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const buildDir = resolve(root, "build/hold");
const defaultWasmPath = resolve(buildDir, "hold_js/hold.wasm");
const defaultZkeyPath = resolve(buildDir, "hold-local-test.zkey");
const defaultVerificationKeyPath = resolve(buildDir, "verification_key.json");

export async function createHoldProof({ circuitInput, wasmPath = defaultWasmPath, zkeyPath = defaultZkeyPath }) {
  const { proof, publicSignals } = await groth16.fullProve(circuitInput, wasmPath, zkeyPath);
  return { proof: encodeGroth16Proof(proof), publicSignals: publicSignals.map(String) };
}

// statement: { root, nfRoot, groupId, epoch, threshold, groupNf[4], chatPkHash }. The relay rebuilds the public
// signals from its own view of the statement instead of trusting the prover's list.
export async function verifyHoldProof({ statement, proof, verificationKeyPath = defaultVerificationKeyPath }) {
  if (!(proof instanceof Uint8Array) || proof.length !== 256) return false;
  let publicSignals;
  try {
    publicSignals = holdPublicSignals(statement);
  } catch (error) {
    // A malformed statement is an invalid proof, not a relay failure.
    if (error instanceof TypeError || error instanceof RangeError || error instanceof SyntaxError) return false;
    throw error;
  }
  let decodedProof;
  try {
    decodedProof = decodeGroth16Proof(proof);
  } catch (error) {
    // Non-canonical or off-curve proof bytes are an invalid proof, not a relay failure.
    if (error instanceof TypeError || error instanceof RangeError) return false;
    throw error;
  }
  // The key file must match the hash pinned in params/consensus.mjs.
  const verificationKey = await loadVerificationKey("hold", verificationKeyPath);
  return verifyGroth16(verificationKey, publicSignals, decodedProof);
}

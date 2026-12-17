import {
  canonicalFieldText as field,
  claimOwnerSignalsMatch,
} from "../../packages/zsat-core/src/rules/claim-owner-signals.mjs";
import { walletNetworkSetting } from "../wallet-api/wallet-network.mjs";

// The wallet's network decides which proving files are accepted; the Node prover names its network itself.
export async function createClaimOwnerProofInBrowser({
  ownerId,
  claimPayloadHash,
  spendSecret,
  wasmUrl,
  zkeyUrl,
  verificationKey,
  network = walletNetworkSetting(),
}) {
  const { groth16 } = await import("./groth16-browser.mjs");
  const { loadPinnedProofArtifact } = await import("./proof-artifacts-browser.mjs");
  const { encodeGroth16Proof, verifyGroth16 } = await import("./groth16-proof-binary.mjs");
  const input = {
    ownerId: field(ownerId, "ownerId"),
    claimPayloadHash: field(claimPayloadHash, "claimPayloadHash"),
    spendSecret: field(spendSecret, "spendSecret"),
  };
  // Both files are checked against their pinned SHA-256 before snarkjs reads them.
  const wasm = await loadPinnedProofArtifact("claimOwner", "wasm", wasmUrl, network);
  const zkey = await loadPinnedProofArtifact("claimOwner", "zkey", zkeyUrl, network);
  const { proof, publicSignals } = await groth16.fullProve(input, wasm, zkey);
  const signals = publicSignals.map(String);
  if (!claimOwnerSignalsMatch(signals, input)) {
    throw new Error("claim_owner proof does not bind the requested owner and claim statement");
  }
  if (!(await verifyGroth16(verificationKey, signals, proof)))
    throw new Error("claim_owner proof failed local verification");
  return { proof: encodeGroth16Proof(proof), publicSignals: signals };
}

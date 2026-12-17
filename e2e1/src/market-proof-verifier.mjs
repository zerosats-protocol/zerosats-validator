import {
  verifyListingProof as verifyListingProofCore,
  verifyStakeProof as verifyStakeProofCore,
  verifyTransferProof as verifyTransferProofCore,
} from "../../packages/zsat-core/src/rules/proof-verifier.mjs";
import { loadVerificationKey } from "./verification-keys.mjs";

const CORE_VERIFIERS = Object.freeze({
  LIST: verifyListingProofCore,
  STAKE: verifyStakeProofCore,
  TRANSFER: verifyTransferProofCore,
});

// Verifies one market proof with the pinned verification key object loaded below.
async function verifyMarketProofWithKey(type, verificationKey, options) {
  try {
    return await CORE_VERIFIERS[type]({ ...options, verificationKey });
  } catch (error) {
    return { valid: false, reason: error.message };
  }
}

// `network` names whose pinned key applies; callers that pass the validator config need not repeat it.
async function verifyWithFileKey(
  type,
  { verificationKeyPath, config, network = config?.protocol?.network, ...options },
) {
  if (!verificationKeyPath) throw new TypeError("verificationKeyPath is required");
  // A key mismatch is a deployment failure and must escape instead of becoming a transaction rejection.
  const verificationKey = await loadVerificationKey("transfer2x2-referral", verificationKeyPath, network);
  return verifyMarketProofWithKey(type, verificationKey, options);
}

export function verifyListingProof(options) {
  return verifyWithFileKey("LIST", options);
}

export function verifyStakeProof(options) {
  return verifyWithFileKey("STAKE", options);
}

export function verifyTransferProof(options) {
  return verifyWithFileKey("TRANSFER", options);
}

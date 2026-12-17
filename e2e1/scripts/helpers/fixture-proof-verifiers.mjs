// LIST/STAKE/TRANSFER verifiers for the regenerated fixture chains, all proven with the current transfer key. A missing
// key or one whose hash differs from the pinned value throws (the market proof verifier lets key errors escape), so a
// broken build stops the replay instead of turning every proof invalid.
import { resolve } from "node:path";
import { verifyListingProof, verifyStakeProof, verifyTransferProof } from "../../src/market-listing-verifier.mjs";

export const FIXTURE_VERIFICATION_KEY_PATH = resolve(
  import.meta.dirname,
  "../../build/transfer2x2-referral/verification_key.json",
);

export function verifyFixtureListingProof(options) {
  return verifyListingProof({ network: "regtest", ...options, verificationKeyPath: FIXTURE_VERIFICATION_KEY_PATH });
}

export function verifyFixtureStakeProof(options) {
  return verifyStakeProof({ network: "regtest", ...options, verificationKeyPath: FIXTURE_VERIFICATION_KEY_PATH });
}

export function verifyFixtureTransferProof(options) {
  return verifyTransferProof({ network: "regtest", ...options, verificationKeyPath: FIXTURE_VERIFICATION_KEY_PATH });
}

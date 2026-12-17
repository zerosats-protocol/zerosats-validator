// SHA-256 of each verification key file, which nodes and provers check when they read one. The hashes wallets compare a
// node's status with are in consensus.mjs: the website needs those on its first page, and these not.
import { assertSupportedNetwork, NETWORK_PROOF_KEY_SET } from "./consensus.mjs";

// The development keys of regtest and signet.
export const VERIFICATION_KEY_SHA256 = Object.freeze({
  claimOwner: "de394b7123c289c5104a8ee9ff4b38746d926ba83abec8b706f1b1a8c7537582",
  transfer2x2Referral: "d4064181ea5a3a04f996b75e7fc416c4607abfc70de23d5cbe190e30d7a20bbe",
  // chat-01 hold.circom, depth-32 trees, local test ceremony on a 2^17 ptau (not consensus; used by the chat relay).
  hold: "5c839fc31865cd602c4c14b9323f78b7861ea41e5bd98c4ec1eb2691933f70eb",
});

// Mainnet's, filled in by the launch ceremony's pin step (ceremony/pin.mjs); empty until then. hold is not in that
// ceremony and stays empty.
export const MAINNET_VERIFICATION_KEY_SHA256 = Object.freeze({
  claimOwner: "",
  transfer2x2Referral: "",
  hold: "",
});

// The rehearsal's own keys, which the project made alone. Never for mainnet.
export const REHEARSAL_VERIFICATION_KEY_SHA256 = Object.freeze({
  claimOwner: "836179b72ef1864c4aaaa3d0a4bec2f81578cab0fc7014eacd1f11528cca0274",
  transfer2x2Referral: "7136eab76b45b4b12c0a01b3c4e8c4ded2dc2ac0a85ebd89bcdd0ca5c8c9de4d",
  hold: "",
});

const VERIFICATION_KEY_SHA256_BY_SET = Object.freeze({
  development: VERIFICATION_KEY_SHA256,
  rehearsal: REHEARSAL_VERIFICATION_KEY_SHA256,
  mainnet: MAINNET_VERIFICATION_KEY_SHA256,
});

/** SHA-256 of each verification key file, for one network. */
export function verificationKeySha256For(network) {
  return VERIFICATION_KEY_SHA256_BY_SET[NETWORK_PROOF_KEY_SET[assertSupportedNetwork(network)]];
}

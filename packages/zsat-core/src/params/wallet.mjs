// Wallet-only construction guard; it does not affect transaction consensus validity.
export const MAX_WALLET_CONSTRUCTION_FEE_SATS = 100_000n;
// Highest fee rate a node's /fees answer may report and a wallet will build with (sat/vB); a guard against a
// misbehaving estimator, not a consensus rule.
export const MAX_FEE_RATE_SAT_VB = 1_000;
// BIP125 opt-in for wallet-owned funding inputs, without a relative locktime.
export const WALLET_RBF_SEQUENCE = 0xfffffffd;
// Final, non-signalling sequence: LIST inputs, whose replacement would void every anchor presignature.
export const WALLET_FINAL_SEQUENCE = 0xffffffff;
export const FEE_TARGET_BLOCKS = Object.freeze([1, 3, 6]);
export const DEADLINE_TIGHT_BLOCKS = 3;
// A rate that meets only a slower fee target is "tight" while at most this many blocks remain; with more blocks left
// the slower target still leaves at least one full six-block target period of slack (Fable R2).
export const DEADLINE_SLOWER_TARGET_TIGHT_BLOCKS = 12;
// DIGEST automation wallet policy defaults; operators may tighten either value through node environment settings.
export const DEFAULT_DIGEST_SAFETY_MARGIN_BLOCKS = 24;
export const DEFAULT_DIGEST_MAX_FEE_RATE_SAT_VB = 50;
// Within this many blocks of its DIGEST deadline a node may bump up to the operator's emergency fee cap, when one is
// configured; outside it the normal cap applies.
export const DEFAULT_DIGEST_EMERGENCY_BLOCKS = 6;

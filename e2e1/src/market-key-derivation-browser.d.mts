/** Domain labels of the W8 derivation; changing one changes every user's keys. */
export const SIGNATURE_KEY_DOMAIN: string;
export const SEED_DOMAIN: string;
export const PASSPHRASE_SEED_DOMAIN: string;
export const WALLET_IDENTITY_KEY_DOMAIN: string;
export const VIEW_KEY_DOMAIN: string;
/** The 65 bytes of a BIP-137 compact signature given as base64 or bytes. */
export function compactSignatureBytes(signature: string | Uint8Array): Uint8Array;
/** r || s: the 64 bytes after the header, which must be 27 to 42. */
export function compactSignatureRs(signature: string | Uint8Array): Uint8Array;
/** W8: sigKey = SHA-256("ZSAT-SIG-v1" || r || s) and the seed every key follows from. */
export function deriveSeedFromSignature(params: {
  readonly signature: string | Uint8Array;
  readonly passphrase?: string;
}): Promise<{ readonly sigKey: Uint8Array; readonly seed: Uint8Array; readonly kdf: "none" | "scrypt-v1" }>;
/** The W8 seed (hex, no passphrase) from a 65-byte compact Bitcoin signed-message signature (base64). */
export function seedHexFromSignature(signatureBase64: string): Promise<string>;
/** W3 viewing secret (hex) for a u32 index. */
export function deriveViewSecretFromSeed(params: { readonly seedHex: string; readonly keyIndex: number }): string;
/** W3 operational view secret; index 0 stays reserved for the wallet identity key. */
export function deriveOperationalViewSecretFromSeed(params: {
  readonly seedHex: string;
  readonly keyIndex: number;
  readonly purpose: string;
}): string;
/** The wallet's long-term spend secret, in its own domain. */
export function deriveWalletIdentitySpendSecret(params: {
  readonly seedHex: string;
}): Promise<{ readonly spendSecret: string }>;
/** Buyer spend secret for `keyIndex`, derived from the wallet's signed message. */
export function deriveBuyerSpendSecretFromSignature(params: {
  readonly signatureBase64: string;
  readonly keyIndex: number | bigint | string;
}): Promise<{ readonly buyerKeyIndex: string; readonly buyerSpendSecret: string }>;
/** Buyer spend secret for `keyIndex`, derived from a 16-64 byte hex seed. */
export function deriveBuyerSpendSecretFromSeed(params: {
  readonly seedHex: string;
  readonly keyIndex: number | bigint | string;
}): Promise<{ readonly buyerKeyIndex: string; readonly buyerSpendSecret: string }>;
/** Domain labels are distinct so BUY and MINT never derive the same one-time key at the same index. */
export const BUY_ONE_TIME_KEY_DOMAIN: string;
export const MINT_ONE_TIME_KEY_DOMAIN: string;
export const MINT_VIEW_KEY_DOMAIN: string;
export const VOUCHER_BUY_ONE_TIME_KEY_DOMAIN: string;
export const REFUND_SPEND_KEY_DOMAIN: string;
export const REFERRAL_VIEW_KEY_DOMAIN: string;
/** The X25519 viewing secret (hex) of one MINT or BUY key's referral code; for networks paying referrals in BTC. */
export function deriveReferralViewSecretFromSeed(params: {
  readonly seedHex: string;
  readonly keySource: "mint" | "buy";
  readonly keyIndex: number | bigint | string;
}): string;
/** M6: node signing key domain, FROZEN_BEFORE_MINT (activation code version 0x01). */
export const NODE_SIGN_KEY_DOMAIN: "ZSAT-NODE-SIGN-v1\0";
/** Highest node index (2^31 - 1). */
export const MAX_NODE_SIGN_KEY_INDEX: 2147483647;
export const NODE_SIGN_KEY_NETWORKS: readonly ["mainnet", "signet", "regtest", "rehearsal"];
/** M6: the node signing secret at an index, 64 lowercase hex (node-sign.key format); its public key is the STAKE nodeSignPk. */
export function deriveNodeSigningSecretFromSeed(params: {
  seedHex: string;
  network: "mainnet" | "signet" | "regtest" | "rehearsal";
  nodeIndex: number;
}): string;
export function validateOperationalViewKeyIndex(keyIndex: number, purpose?: string): number;
export function validateViewKeyScanRange(firstViewKeyIndex: number, lastViewKeyIndex: number, purpose?: string): void;
export function deriveRefundSpendSecretFromSeed(params: {
  readonly seedHex: string;
  readonly keyIndex: number;
}): Promise<{ readonly refundKeyIndex: string; readonly refundSpendSecret: string }>;
/** MINT spend secret for `keyIndex`, derived from a 16-64 byte hex seed. */
export function deriveMintSpendSecretFromSeed(params: {
  readonly seedHex: string;
  readonly keyIndex: number | bigint | string;
}): Promise<{ readonly buyerKeyIndex: string; readonly buyerSpendSecret: string }>;
export function deriveVoucherBuySpendSecretFromSeed(params: {
  readonly seedHex: string;
  readonly keyIndex: number | bigint | string;
}): Promise<{ readonly buyerKeyIndex: string; readonly buyerSpendSecret: string }>;
/** Deterministic MINT viewing key, derived from its seed-derived spend secret with a separate domain. */
export function deriveMintViewSecretFromSpendSecret(params: {
  readonly buyerSpendSecret: string | bigint;
}): Promise<string>;

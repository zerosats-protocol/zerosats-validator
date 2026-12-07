type Network = "mainnet" | "signet" | "regtest";
/** A BIP-137 compact signature: base64 text or its 65 bytes. */
type CompactSignature = string | Uint8Array;

export function buildDerivationMessage(params: { network: Network; purpose: "spend-key-v1" }): string;
export function isOfficialOrigin(
  origin: string,
  network: Network,
  options?: { extraSignetOrigins?: readonly string[] },
): boolean;
/** W8 first step: seed and identity keys from the wallet's signature. ownerPk and the address come from
 * deriveSpendKeyIdentity in ./market-settlement-browser. */
export function deriveSpendKeys(params: { signature: CompactSignature; passphrase?: string }): Promise<{
  sigKey: string;
  seed: string;
  kdf: "none" | "scrypt-v1";
  spendSecret: string;
  viewSecret: string;
  viewPk: string;
}>;
export function estimatePassphraseKdfMs(): Promise<number>;
export function verifyDeterministicSignatures(
  first: CompactSignature,
  second: CompactSignature,
): { ok: boolean; code?: "SIGNATURE_BYTES_INVALID" | "WALLET_SIGNATURE_NOT_DETERMINISTIC" };
export function signDerivationMessageTwice(params: {
  signMessage: (message: string, algorithm: "ecdsa") => CompactSignature | Promise<CompactSignature>;
  network: Network;
  purpose?: "spend-key-v1";
}): Promise<{
  ok: boolean;
  code?: "WALLET_SIGNATURE_FAILED" | "SIGNATURE_BYTES_INVALID" | "WALLET_SIGNATURE_NOT_DETERMINISTIC";
  message?: string;
  signature?: CompactSignature;
}>;
/** derivedMintBuyerPk: buyerPk of deriveMintOneTimeKeyFromSeed at the MINT's key index. */
export function compareMintBuyerPk(
  derivedMintBuyerPk: string,
  mintBuyerPk: string,
): { matches: boolean; warning?: string };
export function planKeyMigration(
  oldKeys: unknown,
  newKeys: unknown,
  notes?: Record<string, number>,
  feeRateSatVb?: number,
): {
  steps: Array<Record<string, unknown>>;
  transactionCount: number;
  estimatedFeeSats: bigint;
  passphraseChangesUseSameMigration: true;
  oldKeyAvailable: boolean;
  newKeyAvailable: boolean;
};

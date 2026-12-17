import { scryptAsync } from "@noble/hashes/scrypt.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import {
  PASSPHRASE_KDF_PARAMS,
  DERIVATION_SIGNING_MESSAGE_V1,
  OFFICIAL_ORIGINS,
} from "../../packages/zsat-core/src/params/address.mjs";
import { estimateTxFeeSats } from "../wallet-api/tx-estimates.mjs";
import {
  compactSignatureRs,
  deriveReferralViewSecretFromSeed,
  deriveSeedFromSignature,
  deriveViewSecretFromSeed,
  deriveWalletIdentitySpendSecret,
} from "./market-key-derivation-primitives-browser.mjs";
import {
  ACCOUNT_CHECKED_NETWORKS,
  derivationAccountError,
  isSignatureByAccount,
  lowSSignature,
} from "./wallet-root-signature-browser.mjs";

export function buildDerivationMessage({ network, purpose }) {
  if (purpose !== "spend-key-v1") throw new RangeError("unsupported derivation signing purpose");
  if (!Object.hasOwn(DERIVATION_SIGNING_MESSAGE_V1, network)) throw new RangeError("unknown network");
  return DERIVATION_SIGNING_MESSAGE_V1[network];
}

function isCanonicalOrigin(origin, { httpsOnly = false } = {}) {
  if (typeof origin !== "string") return false;
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (
    parsed.origin !== origin ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash ||
    (httpsOnly && parsed.protocol !== "https:")
  ) {
    return false;
  }
  return parsed;
}

function isPrivateRegtestHost(hostname) {
  if (hostname === "localhost" || hostname === "[::1]") return true;
  const octets = hostname.split(".");
  if (octets.length !== 4 || octets.some((part) => !/^(0|[1-9][0-9]{0,2})$/.test(part))) return false;
  const [first, second, third, fourth] = octets.map(Number);
  if ([first, second, third, fourth].some((octet) => octet > 255)) return false;
  return (
    first === 10 ||
    first === 127 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168)
  );
}

export function isOfficialOrigin(origin, network, { extraSignetOrigins = Object.freeze([]) } = {}) {
  if (!Object.hasOwn(OFFICIAL_ORIGINS, network) || typeof origin !== "string") return false;
  const parsed = isCanonicalOrigin(origin);
  if (!parsed) return false;
  if (OFFICIAL_ORIGINS[network].includes(parsed.origin)) return true;
  if ((network === "signet" || network === "rehearsal") && Array.isArray(extraSignetOrigins)) {
    const frozenExtras = Object.freeze([...extraSignetOrigins]);
    return frozenExtras.some((extraOrigin) => {
      const normalizedExtra = isCanonicalOrigin(extraOrigin, { httpsOnly: true });
      return normalizedExtra !== false && normalizedExtra.origin === parsed.origin;
    });
  }
  return network === "regtest" && parsed.protocol === "http:" && isPrivateRegtestHost(parsed.hostname);
}

// W8: the wallet's seed and identity keys from its signature of buildDerivationMessage. ownerPk and the ZSAT address
// need Poseidon, which this entry may not load; deriveSpendKeyIdentity (market-settlement-browser) adds them.
export async function deriveSpendKeys({ signature, passphrase = "" }) {
  const { sigKey, seed, kdf } = await deriveSeedFromSignature({ signature, passphrase });
  // sigKey gives the seed of every passphrase. Nothing after this step needs it, so it does not leave this function.
  sigKey.fill(0);
  const seedHex = bytesToHex(seed);
  const { spendSecret } = await deriveWalletIdentitySpendSecret({ seedHex });
  const viewSecret = deriveViewSecretFromSeed({ seedHex, keyIndex: 0 });
  const viewPk = x25519.getPublicKey(hexToBytes(viewSecret));
  return { seed: seedHex, kdf, spendSecret, viewSecret, viewPk: bytesToHex(viewPk) };
}

/** The public viewing key a referral code carries on networks that pay referrals in bitcoin; one per code. */
export function deriveReferralViewPk({ seedHex, keySource, keyIndex }) {
  const secret = hexToBytes(deriveReferralViewSecretFromSeed({ seedHex, keySource, keyIndex }));
  return bytesToHex(x25519.getPublicKey(secret));
}

export async function estimatePassphraseKdfMs() {
  const start = globalThis.performance.now();
  await scryptAsync(new Uint8Array([1]), new Uint8Array(32), PASSPHRASE_KDF_PARAMS);
  return globalThis.performance.now() - start;
}

// W2: a wallet that signs the same message twice with a different r || s would give a different key each time. The
// header byte does not enter the seed, so only r || s is compared.
export function verifyDeterministicSignatures(firstSignature, secondSignature) {
  let first;
  let second;
  try {
    first = compactSignatureRs(firstSignature);
    second = compactSignatureRs(secondSignature);
  } catch {
    return { ok: false, code: "SIGNATURE_BYTES_INVALID" };
  }
  let difference = 0;
  for (let index = 0; index < first.length; index += 1) difference |= first[index] ^ second[index];
  if (difference !== 0) return { ok: false, code: "WALLET_SIGNATURE_NOT_DETERMINISTIC" };
  return { ok: true };
}

/**
 * Two signatures of the derivation text, and the one to derive from. `account` is the connected account's Taproot
 * address and public key. On ACCOUNT_CHECKED_NETWORKS the key must be the address's, the signature must be by it, and
 * its low-S form is returned; on the other networks a failure is only named in `accountWarning`, and the signature
 * returned is the wallet's own, unchanged.
 */
export async function signDerivationMessageTwice({ signMessage, network, purpose = "spend-key-v1", account }) {
  if (typeof signMessage !== "function") throw new TypeError("signMessage callback is required");
  const message = buildDerivationMessage({ network, purpose });
  const checked = ACCOUNT_CHECKED_NETWORKS.includes(network);
  let accountWarning = checked || account !== undefined ? derivationAccountError(account, network) : null;
  if (checked && accountWarning) return { ok: false, code: accountWarning };
  let first;
  let second;
  try {
    first = await signMessage(message, "ecdsa");
    second = await signMessage(message, "ecdsa");
  } catch {
    return { ok: false, code: "WALLET_SIGNATURE_FAILED" };
  }
  if (checked) {
    try {
      first = lowSSignature(first);
      second = lowSSignature(second);
    } catch {
      return { ok: false, code: "SIGNATURE_BYTES_INVALID" };
    }
  }
  const verification = verifyDeterministicSignatures(first, second);
  if (!verification.ok) return verification;
  if (account !== undefined && !accountWarning) {
    const byAccount = isSignatureByAccount({ message, signature: first, publicKeyHex: account.publicKeyHex });
    if (!byAccount) accountWarning = "WALLET_SIGNATURE_NOT_BY_ACCOUNT";
  }
  if (checked && accountWarning) return { ok: false, code: accountWarning };
  return { ok: true, message, signature: first, ...(accountWarning ? { accountWarning } : {}) };
}

// W2: a MINT's buyerPk is the seed's MINT one-time key at that MINT's index (deriveMintOneTimeKeyFromSeed in
// market-settlement-browser), not the identity ownerPk; a difference means the wallet signed with another key.
export function compareMintBuyerPk(derivedMintBuyerPk, mintBuyerPk) {
  return String(derivedMintBuyerPk) === String(mintBuyerPk)
    ? { matches: true }
    : { matches: false, warning: "DERIVED_OWNER_PK_DIFFERS_FROM_MINT_BUYER_PK" };
}

export function planKeyMigration(oldKeys, newKeys, notes = {}, feeRateSatVb = 1) {
  for (const [name, value] of Object.entries(notes)) {
    if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${name} must be a nonnegative integer`);
  }
  const steps = [];
  if (notes.unclaimedMintCount > 0)
    steps.push({ action: "claim-to-new-address", fallback: "claim-then-transfer", count: notes.unclaimedMintCount });
  if (notes.zsatNoteCount > 0) steps.push({ action: "transfer-zsat-notes", count: notes.zsatNoteCount });
  if (notes.privacyNoteCount > 0) steps.push({ action: "transfer-privacy-notes", count: notes.privacyNoteCount });
  if (notes.activeStakeCount > 0) steps.push({ action: "unstake-then-migrate", count: notes.activeStakeCount });
  if (notes.openListingCount > 0)
    steps.push({ action: "cancel-listings-or-wait-for-settlement", count: notes.openListingCount });
  steps.push({ action: "load-both-keys-and-scan", oldKeyAvailableWithoutPassphrase: true });
  steps.push({
    action: "referrer-identity",
    migratable: false,
    note: "Keep the old key; it can be derived without a passphrase.",
  });
  // Each position takes the transactions below, priced with estimateTxFeeSats. tx-estimates has no UNSTAKE size,
  // so an UNSTAKE is priced as a TRANSFER of the same shape.
  const transfer = { type: "TRANSFER", params: { inputCount: 2, outputCount: 2 } };
  const transactionsByAction = {
    "claim-to-new-address": [{ type: "CLAIM", params: { recordCount: 1 } }],
    "transfer-zsat-notes": [transfer],
    "transfer-privacy-notes": [transfer],
    "unstake-then-migrate": [transfer, transfer],
    "cancel-listings-or-wait-for-settlement": [{ type: "CANCEL", params: {} }],
  };
  let transactionCount = 0;
  let estimatedFeeSats = 0n;
  for (const step of steps) {
    for (const transaction of transactionsByAction[step.action] ?? []) {
      const { totalFeeSats } = estimateTxFeeSats(transaction.type, transaction.params, feeRateSatVb);
      transactionCount += step.count;
      estimatedFeeSats += totalFeeSats * BigInt(step.count);
    }
  }
  return {
    steps,
    transactionCount,
    estimatedFeeSats,
    passphraseChangesUseSameMigration: true,
    oldKeyAvailable: Boolean(oldKeys),
    newKeyAvailable: Boolean(newKeys),
  };
}

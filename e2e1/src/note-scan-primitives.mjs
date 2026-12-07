import {
  computeNoteCommitment,
  decryptNote,
  deriveViewPublicKey,
  NoteAuthenticationError,
} from "./exp2/note-encryption.mjs";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { BN254_SCALAR_MODULUS } from "../../packages/zsat-core/src/params/consensus.mjs";

function isCanonicalField(value) {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,77})$/.test(value)) return false;
  return BigInt(value) < BN254_SCALAR_MODULUS;
}

// Shared browser and Node primitive: malformed or unrelated chain ciphertexts are ordinary scan misses.
export async function tryDecryptCommittedNote({
  poseidon,
  viewSecret,
  ciphertext,
  ownerPk,
  commitment,
  assetId = "0",
  rho,
}) {
  const note = decryptNoteFields({ viewSecret, ciphertext, rho });
  if (note === null) return null;
  return await matchDecryptedNoteToOwner({ poseidon, note, ownerPk, commitment, assetId });
}

export function decryptNoteFields({ viewSecret, ciphertext, rho }) {
  if (!(viewSecret instanceof Uint8Array) || viewSecret.length !== 32) return null;
  if (!(ciphertext instanceof Uint8Array) || ciphertext.length !== 176) return null;
  try {
    // A caller that knows the rho from the chain (a VOUCHER_BUY note, whose rho follows from its txid) passes it.
    const decrypted = decryptNote(viewSecret, ciphertext);
    return rho === undefined ? decrypted : { ...decrypted, rho: String(rho) };
  } catch (error) {
    if (error instanceof NoteAuthenticationError) return null;
    if (error instanceof RangeError || error instanceof TypeError) return null;
    throw error;
  }
}

export async function matchDecryptedNoteToOwner({ poseidon, note, ownerPk, commitment, assetId = "0" }) {
  if (
    !isCanonicalField(String(ownerPk)) ||
    !isCanonicalField(String(assetId)) ||
    !isCanonicalField(String(commitment))
  ) {
    return null;
  }
  try {
    const derivedCommitment = await computeNoteCommitment(
      poseidon,
      { assetId: String(assetId), value: note.value, credits: note.credits, rho: note.rho, s: note.s },
      String(ownerPk),
    );
    if (derivedCommitment !== String(commitment)) return null;
    return { ...note, assetId: String(assetId), ownerPk: String(ownerPk), commitment: derivedCommitment };
  } catch (error) {
    if (error instanceof RangeError || error instanceof TypeError) return null;
    throw error;
  }
}

export function tryDecryptRefundRecognition({ viewSecret, ciphertext, expectedViewPublicKeyHex }) {
  if (!(viewSecret instanceof Uint8Array) || viewSecret.length !== 32) return null;
  if (!(ciphertext instanceof Uint8Array) || ciphertext.length !== 176) return null;
  try {
    const actualViewPublicKeyHex = bytesToHex(deriveViewPublicKey(viewSecret));
    if (actualViewPublicKeyHex !== String(expectedViewPublicKeyHex).toLowerCase()) return null;
    const note = decryptNote(viewSecret, ciphertext);
    if (note.value !== "0" || note.credits !== "0") return null;
    return note;
  } catch (error) {
    if (error instanceof NoteAuthenticationError || error instanceof RangeError || error instanceof TypeError) {
      return null;
    }
    throw error;
  }
}

export async function deriveRecognizedRefundNote({
  listing,
  viewSecret,
  lotIndex,
  spendingTxid,
  commitment,
  refundRhoDomain,
}) {
  if (listing?.sellerRefundPk === undefined || !Array.isArray(listing.shareTableAtomic)) {
    return { ok: false, reason: "REFUND_LISTING_INVALID" };
  }
  if (!Number.isSafeInteger(lotIndex) || lotIndex < 0 || lotIndex >= listing.shareTableAtomic.length) {
    return { ok: false, reason: "REFUND_LOT_INDEX_INVALID" };
  }
  if (!isCanonicalField(String(commitment))) return { ok: false, reason: "REFUND_COMMITMENT_INVALID" };
  const recognitionCiphertext = parseHexBytes(listing.sellerRecognitionCiphertextHex);
  if (recognitionCiphertext === null) return { ok: false, reason: "REFUND_RECOGNITION_INVALID" };
  const recognition = tryDecryptRefundRecognition({
    viewSecret,
    ciphertext: recognitionCiphertext,
    expectedViewPublicKeyHex: listing.sellerRefundViewPkHex,
  });
  if (recognition === null) return { ok: false, reason: "REFUND_VIEW_KEY_MISMATCH" };
  const { deriveMarketNote } = await import("../../packages/zsat-core/src/rules/market-note.mjs");
  let note;
  try {
    note = await deriveMarketNote({
      txid: spendingTxid,
      lotIndex,
      valueAtomic: listing.shareTableAtomic[lotIndex],
      ownerPk: listing.sellerRefundPk,
      domain: refundRhoDomain,
      listingTxid: listing.listingTxid,
    });
  } catch (error) {
    if (error instanceof RangeError || error instanceof TypeError) {
      return { ok: false, reason: "REFUND_DERIVATION_INVALID" };
    }
    throw error;
  }
  if (BigInt(note.commitment) !== BigInt(commitment)) return { ok: false, reason: "REFUND_COMMITMENT_MISMATCH" };
  return {
    ok: true,
    note: { ...note, value: note.valueAtomic, credits: "0", s: "0", memoHash: new Uint8Array(32) },
  };
}

function parseHexBytes(hex) {
  if (typeof hex !== "string" || hex.length !== 352 || !/^(?:[0-9a-f]{2}){176}$/i.test(hex)) return null;
  try {
    return hexToBytes(hex);
  } catch (error) {
    if (error instanceof RangeError || error instanceof TypeError) return null;
    throw error;
  }
}

import { BN254_SCALAR_MODULUS, REFUND_RHO_DOMAIN } from "../../packages/zsat-core/src/params/consensus.mjs";
const FIELD = BN254_SCALAR_MODULUS;
import { deriveViewPublicKey, encryptNote } from "./exp2/note-encryption.mjs";
import { deriveBuyerOneTimeKeyFromSeed } from "./market-settlement-browser.mjs";
import {
  deriveOperationalViewSecretFromSeed,
  deriveRefundSpendSecretFromSeed,
  validateViewKeyScanRange,
} from "./market-key-derivation-primitives-browser.mjs";
import { normalizeBuyerKeyIndex, rememberBuyerKeyIndex } from "./buyer-index-wallet.mjs";
import { deriveMarketNote } from "../../packages/zsat-core/src/rules/market-note.mjs";
import { MAX_REFUND_KEY_SCAN_RANGE } from "../../packages/zsat-core/src/params/consensus.mjs";
import { VIEW_KEY_PURPOSES } from "./view-key-purposes.mjs";
import {
  createMarketLedger,
  registerMarketListing,
  refundLot,
  settleMarketAnchorSpend,
} from "../../packages/zsat-core/src/state/market-ledger.mjs";
export { createMarketLedger, registerMarketListing, refundLot, settleMarketAnchorSpend, deriveMarketNote };

import { canonicalField, poseidonHash } from "../../packages/zsat-core/src/rules/note-primitives.mjs";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { deriveRecognizedRefundNote } from "./note-scan-primitives.mjs";
const P = poseidonHash;

export async function deriveBuyerOneTimeKey({ seedHex, keyIndex }) {
  return deriveBuyerOneTimeKeyFromSeed({ seedHex, keyIndex });
}

export async function createRefundRecognition({ seedHex, viewKeyIndex }) {
  if (seedHex === undefined || viewKeyIndex === undefined) {
    throw new RangeError("seedHex and a seed-derived refund viewKeyIndex are required");
  }
  const refundSpend = await deriveRefundSpendSecretFromSeed({ seedHex, keyIndex: viewKeyIndex });
  const spend = canonicalField(refundSpend.refundSpendSecret, "refund spend secret").toString();
  const viewSecretHex = deriveOperationalViewSecretFromSeed({
    seedHex,
    keyIndex: viewKeyIndex,
    purpose: VIEW_KEY_PURPOSES.refundRecognition,
  });
  const viewSecret = hexToBytes(viewSecretHex);
  if (viewSecret.length !== 32) throw new RangeError("seller view secret must be 32 bytes");
  const sellerRefundPk = await P([spend]);
  const sellerRefundViewPk = deriveViewPublicKey(viewSecret);
  const recognition = {
    assetId: 0,
    value: "0",
    credits: "0",
    rho: "0",
    s: "0",
    memoHash: new Uint8Array(32),
  };
  const ciphertext = encryptNote(sellerRefundViewPk, recognition);
  if (ciphertext.length !== 176) throw new Error("seller refund recognition ciphertext must be 176 bytes");
  return {
    sellerRefundPk,
    sellerRefundViewPkHex: bytesToHex(sellerRefundViewPk),
    ciphertextHex: bytesToHex(ciphertext),
    spendSecret: spend,
    viewSecretHex: bytesToHex(viewSecret),
    viewKeyIndex,
  };
}

const REFUND_VIEW_KEY_MISMATCH = "seller refund view key mismatch";

export async function scanRefundNote({ listing, terms, lotIndex, spendingTxid, commitment, config }) {
  try {
    const viewSecret = hexToBytes(terms.viewSecretHex);
    if (BigInt(listing.sellerRefundPk) !== BigInt(terms.sellerRefundPk)) {
      return { ok: false, reason: "seller refund key mismatch" };
    }
    const result = await deriveRecognizedRefundNote({
      listing: {
        ...listing,
        listingTxid: listing.id,
        shareTableAtomic: listing.lots.map((lot) => String(lot.valueAtomic)),
      },
      viewSecret,
      lotIndex,
      spendingTxid,
      commitment,
      refundRhoDomain: REFUND_RHO_DOMAIN.toString(),
    });
    if (!result.ok) {
      const reason = result.reason === "REFUND_VIEW_KEY_MISMATCH" ? REFUND_VIEW_KEY_MISMATCH : result.reason;
      return { ok: false, reason };
    }
    return { ok: true, note: result.note };
  } catch (error) {
    return { ok: false, reason: `cannot scan seller refund note: ${error.message}` };
  }
}

/** Scan refund recognition with seed-derived view keys in ascending index order (08e2 W3). */
export async function scanRefundNoteFromSeed({
  seedHex,
  firstViewKeyIndex = 1,
  lastViewKeyIndex,
  listing,
  lotIndex,
  spendingTxid,
  commitment,
  config,
}) {
  validateViewKeyScanRange(firstViewKeyIndex, lastViewKeyIndex, VIEW_KEY_PURPOSES.refundScan);
  if (lastViewKeyIndex - firstViewKeyIndex + 1 > MAX_REFUND_KEY_SCAN_RANGE) {
    throw new RangeError(`refund scan exceeds ${MAX_REFUND_KEY_SCAN_RANGE} viewing keys`);
  }
  for (let keyIndex = firstViewKeyIndex; keyIndex <= lastViewKeyIndex; keyIndex++) {
    const viewSecretHex = deriveOperationalViewSecretFromSeed({
      seedHex,
      keyIndex,
      purpose: VIEW_KEY_PURPOSES.refundRecognitionScan,
    });
    // The refund key this index derives must be the listing's, not merely the listing's own claim of it.
    const { refundSpendSecret } = await deriveRefundSpendSecretFromSeed({ seedHex, keyIndex });
    const sellerRefundPk = await P([refundSpendSecret]);
    if (sellerRefundPk !== String(listing.sellerRefundPk)) continue;
    const result = await scanRefundNote({
      listing,
      terms: { sellerRefundPk, viewSecretHex },
      lotIndex,
      spendingTxid,
      commitment,
      config,
    });
    if (result.ok) return { ...result, viewKeyIndex: keyIndex };
    // Another index's key is the expected miss; any other failure is reported instead of reading as "not found".
    if (result.reason !== REFUND_VIEW_KEY_MISMATCH) return { ...result, viewKeyIndex: keyIndex };
  }
  return { ok: false, reason: "refund recognition was not found in the requested seed-derived index range" };
}

export async function scanBuyerNoteFromSeed({
  seedHex,
  buyerKeyIndex,
  buyerPk,
  lotIndex,
  listingTxid,
  spendingTxid,
  valueAtomic,
  commitment,
  config,
}) {
  try {
    const derived = await deriveBuyerOneTimeKey({ seedHex, keyIndex: buyerKeyIndex });
    if (derived.buyerPk !== canonicalField(buyerPk, "buyerPk").toString())
      return { ok: false, reason: "S3 buyer one-time public key does not match seed and index" };
    const note = await deriveMarketNote({
      txid: spendingTxid,
      lotIndex,
      listingTxid,
      valueAtomic,
      ownerPk: derived.buyerPk,
      domain: config.market.buy_rho_domain,
    });
    if (BigInt(note.commitment) !== BigInt(commitment))
      return { ok: false, reason: "S3 buyer note commitment mismatch" };
    return { ok: true, note };
  } catch (error) {
    return { ok: false, reason: `cannot recover S3 buyer note from seed: ${error.message}` };
  }
}

export async function recoverBuyerNotesFromChain({ seedHex, records, config }) {
  if (!Array.isArray(records)) throw new TypeError("BUY chain records must be an array");
  const seenIndexes = new Set();
  const notes = [];
  for (const record of records) {
    let buyerKeyIndex;
    try {
      buyerKeyIndex = normalizeBuyerKeyIndex(record.buyerKeyIndex);
    } catch {
      continue;
    }
    const key = await deriveBuyerOneTimeKey({ seedHex, keyIndex: buyerKeyIndex });
    if (key.buyerPk !== canonicalField(record.buyerPk, "buyerPk").toString()) continue;
    rememberBuyerKeyIndex(buyerKeyIndex);
    if (seenIndexes.has(buyerKeyIndex)) throw new Error(`duplicate buyerKeyIndex ${buyerKeyIndex}`);
    seenIndexes.add(buyerKeyIndex);
    for (const anchor of record.anchors ?? []) {
      if (anchor.noteCommitment === undefined || anchor.valueAtomic === undefined) continue;
      const scan = await scanBuyerNoteFromSeed({
        seedHex,
        buyerKeyIndex,
        buyerPk: record.buyerPk,
        lotIndex: anchor.lotIndex,
        listingTxid: anchor.listingTxid,
        spendingTxid: record.spendingTxid,
        valueAtomic: anchor.valueAtomic,
        commitment: anchor.noteCommitment,
        config,
      });
      if (scan.ok)
        notes.push({
          ...scan.note,
          buyerKeyIndex,
          listingTxid: String(anchor.listingTxid).toLowerCase(),
          lotIndex: anchor.lotIndex,
          spendingTxid: String(record.spendingTxid).toLowerCase(),
        });
    }
  }
  return { notes };
}

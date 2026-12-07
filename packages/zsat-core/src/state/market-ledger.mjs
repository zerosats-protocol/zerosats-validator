import { Bytes } from "../encoding/bytes.mjs";
import { deriveMarketNote } from "../rules/market-note.mjs";
import { appendNoteCommitments } from "./note-tree-state.mjs";
import { BUY_RHO_DOMAIN, MAX_LIST_LOTS, REFUND_RHO_DOMAIN } from "../params/consensus.mjs";
import { canonicalField } from "../rules/note-primitives.mjs";
import { appendStateMmrValue } from "./state-root-v2.mjs";
import { markLedgerStateKeyDirty } from "./state-root-v2-cache.mjs";
import { listingSparseKey, lotSparseKey } from "./state-root-projection.mjs";
import { captureMarketUndoMap } from "./market-undo.mjs";

function txidBytes(txid) {
  const value = String(txid).toLowerCase().replace(/^0x/, "");
  if (!/^[0-9a-f]{64}$/.test(value)) {
    throw new TypeError("spending txid must be 32-byte displayed hex");
  }
  return Bytes.from(value, "hex");
}

// A lot can be bought while open, or after an upgrade expired its listing (A5: it then sells at the listed price).
export function isBuyableLotStatus(status) {
  return status === "open" || status === "upgrade_expired";
}

export function createMarketLedger() {
  return {
    listings: new Map(),
    anchorIndex: new Map(),
    rawUtxos: new Map(),
    referralBindings: new Map(),
    referrers: new Map(),
    referrerPayoutScriptIndex: new Map(),
    noteCommitments: [],
    spentNullifiers: new Set(),
    knownNoteRoots: new Set(),
    knownNoteRootHistory: [],
    knownNoteRootHeights: new Map(),
    sales: [],
    currentPrice: null,
    mintSoldAtomic: 0n,
    resetHeight: null,
    priceHistory: [],
    priceEvents: [],
    priceDownshifts: [],
    roundSales: [],
    refundLedger: [],
    invalidSaleLedger: [],
    shieldedPoolAtomic: 0n,
  };
}

export function registerMarketListing(
  ledger,
  {
    listingTxid,
    lots,
    sellerRefundPk,
    sellerRefundViewPkHex,
    sellerRecognitionCiphertextHex,
    rulesVersion = 1,
    ruleSnapshot = null,
    assignedStakeTxid = null,
    nodePayoutScriptHex = null,
  },
) {
  const id = String(listingTxid).toLowerCase();
  txidBytes(id);
  if (ledger.listings.has(id)) throw new Error("duplicate market listing txid");
  if (!Array.isArray(lots) || lots.length < 1 || lots.length > MAX_LIST_LOTS) {
    throw new RangeError(`market listing must contain 1 to ${MAX_LIST_LOTS} lots`);
  }
  canonicalField(sellerRefundPk, "sellerRefundPk");
  if (Bytes.from(sellerRefundViewPkHex, "hex").length !== 32) {
    throw new RangeError("sellerRefundViewPk must be 32 bytes");
  }
  if (Bytes.from(sellerRecognitionCiphertextHex, "hex").length !== 176) {
    throw new RangeError("seller recognition ciphertext must be 176 bytes");
  }
  if (assignedStakeTxid !== null && !/^[0-9a-f]{64}$/.test(String(assignedStakeTxid))) {
    throw new TypeError("assignedStakeTxid must be null or a canonical lowercase 32-byte hex txid");
  }
  const normalizedLots = lots.map((lot, lotIndex) => normalizeLot(ledger, lot, lotIndex, id));
  const listing = {
    id,
    lots: normalizedLots,
    sellerRefundPk: canonicalField(sellerRefundPk, "sellerRefundPk").toString(),
    sellerRefundViewPkHex: sellerRefundViewPkHex.toLowerCase(),
    sellerRecognitionCiphertextHex: sellerRecognitionCiphertextHex.toLowerCase(),
    // ENCODING.md "LIST node assignment": the assigned stake (or null) and the payout script BUY pays.
    assignedStakeTxid,
    nodePayoutScriptHex: nodePayoutScriptHex === null ? null : String(nodePayoutScriptHex).toLowerCase(),
    rulesVersion,
    ruleSnapshot: ruleSnapshot ? { ...ruleSnapshot } : null,
  };
  markLedgerStateKeyDirty(ledger, "lots", listingSparseKey(id));
  ledger.listings.set(id, listing);
  for (const lot of normalizedLots) {
    markLedgerStateKeyDirty(ledger, "lots", lotSparseKey(id, lot.lotIndex));
    const outpoint = `${lot.anchorOutpoint.txid}:${lot.anchorOutpoint.vout}`;
    captureMarketUndoMap(ledger, ledger.anchorIndex, outpoint);
    ledger.anchorIndex.set(outpoint, { listingId: id, lotIndex: lot.lotIndex });
  }
  return { ledger, listing };
}

function normalizeLot(ledger, lot, lotIndex, listingId) {
  const valueAtomic = BigInt(lot.valueAtomic);
  if (valueAtomic <= 0n || valueAtomic > 0xffffffffffffffffn) {
    throw new RangeError(`lot ${lotIndex} value must be in u64 range`);
  }
  const anchor = lot.anchorOutpoint ?? { txid: listingId, vout: lotIndex };
  const anchorTxid = String(anchor.txid).toLowerCase();
  const outpoint = `${anchorTxid}:${anchor.vout}`;
  if (ledger.anchorIndex.has(outpoint)) throw new Error(`duplicate listing anchor ${outpoint}`);
  const priceSats = lot.priceSats === undefined ? null : BigInt(lot.priceSats);
  if (priceSats !== null && (priceSats < 0n || priceSats > BigInt(Number.MAX_SAFE_INTEGER))) {
    throw new RangeError(`lot ${lotIndex} priceSats must be in the legacy safe-integer range`);
  }
  // Unit prices are consensus tick labels below 2^53, so Number represents them exactly.
  const unitPriceSats =
    lot.unitPriceSats === undefined ? (priceSats === null ? null : Number(priceSats)) : Number(lot.unitPriceSats);
  if (unitPriceSats !== null && (!Number.isSafeInteger(unitPriceSats) || unitPriceSats < 0)) {
    throw new RangeError(`lot ${lotIndex} unitPriceSats must be a non-negative safe integer`);
  }
  const anchorScriptHex = lot.anchorScriptHex === undefined ? null : String(lot.anchorScriptHex).toLowerCase();
  if (anchorScriptHex !== null && !/^(?:[0-9a-f]{2})+$/.test(anchorScriptHex)) {
    throw new TypeError(`lot ${lotIndex} anchor script must be even-length hex`);
  }
  return {
    lotIndex,
    valueAtomic: valueAtomic.toString(),
    priceSats,
    unitPriceSats,
    anchorScriptHex,
    anchorOutpoint: { txid: anchorTxid, vout: anchor.vout },
    status: "open",
  };
}

export async function refundLot(ledger, listingId, lotIndex, spendingTxid, cause, config) {
  const listing = ledger.listings.get(String(listingId).toLowerCase());
  if (!listing) throw new Error("unknown market listing");
  const lot = listing.lots[lotIndex];
  if (!lot) throw new RangeError("unknown lot index");
  if (!isBuyableLotStatus(lot.status)) {
    return {
      accepted: false,
      reason: `lot already ${lot.status}`,
      outcome: lot.status,
    };
  }
  const note = await deriveMarketNote({
    txid: spendingTxid,
    lotIndex,
    valueAtomic: lot.valueAtomic,
    ownerPk: listing.sellerRefundPk,
    domain: REFUND_RHO_DOMAIN.toString(),
    listingTxid: listing.id,
  });
  markLedgerStateKeyDirty(ledger, "lots", lotSparseKey(listing.id, lotIndex));
  lot.status = "refunded";
  lot.spendingTxid = String(spendingTxid).toLowerCase();
  lot.noteCommitment = note.commitment;
  lot.refundCause = cause;
  ledger.shieldedPoolAtomic = BigInt(ledger.shieldedPoolAtomic ?? 0n) + BigInt(lot.valueAtomic);
  await appendNoteCommitments(ledger, [note.commitment]);
  appendStateMmrValue("refunds", ledger.refundLedger, {
    listingId: listing.id,
    lotIndex,
    spendingTxid: lot.spendingTxid,
    cause,
    valueAtomic: lot.valueAtomic,
    commitment: note.commitment,
  });
  return { accepted: true, outcome: "refunded", note };
}

export async function settleMarketAnchorSpend(ledger, options) {
  const {
    listingId,
    lotIndex,
    spendingTxid,
    kind,
    valid,
    buyerPk = null,
    buyerPaidSats = 0,
    buyerNoteListingTxid = null,
    config,
    reason = null,
  } = options;
  const listing = ledger.listings.get(String(listingId).toLowerCase());
  if (!listing) throw new Error("unknown market listing");
  const lot = listing.lots[lotIndex];
  if (!lot) throw new RangeError("unknown lot index");
  if (kind === "BUY" && !valid && isBuyableLotStatus(lot.status) && BigInt(buyerPaidSats) > 0n) {
    const paidSats = BigInt(buyerPaidSats);
    const paidSatsNumber = Number(paidSats);
    if (!Number.isSafeInteger(paidSatsNumber))
      throw new RangeError("invalid BUY paid amount exceeds the safe state-root number range");
    appendStateMmrValue("invalid-sales", ledger.invalidSaleLedger, {
      listingId: listing.id,
      lotIndex,
      spendingTxid: String(spendingTxid).toLowerCase(),
      buyerPaidSats: paidSatsNumber,
      reason: reason ?? "invalid BUY transaction confirmed",
    });
  }
  if (lot.status === "upgrade_expired" && !(kind === "BUY" && valid)) {
    const cause = kind === "CANCEL" ? "CANCEL" : kind === "BUY" ? "INVALID_BUY" : "SPEND_WITHOUT_VALID_BUY";
    return refundLot(ledger, listing.id, lotIndex, spendingTxid, cause, config);
  }
  if (lot.status !== "open" && !(lot.status === "upgrade_expired" && kind === "BUY" && valid)) {
    return {
      accepted: false,
      outcome: lot.status,
      reason: `lot already ${lot.status}`,
    };
  }
  if (kind === "BUY" && valid) {
    const note = await deriveMarketNote({
      txid: spendingTxid,
      lotIndex,
      listingTxid: buyerNoteListingTxid,
      valueAtomic: lot.valueAtomic,
      ownerPk: canonicalField(buyerPk, "buyerPk").toString(),
      domain: BUY_RHO_DOMAIN,
    });
    markLedgerStateKeyDirty(ledger, "lots", lotSparseKey(listing.id, lotIndex));
    lot.status = "sold";
    lot.spendingTxid = String(spendingTxid).toLowerCase();
    lot.noteCommitment = note.commitment;
    ledger.shieldedPoolAtomic = BigInt(ledger.shieldedPoolAtomic ?? 0n) + BigInt(lot.valueAtomic);
    await appendNoteCommitments(ledger, [note.commitment]);
    return { accepted: true, outcome: "sold", note };
  }
  const cause = kind === "CANCEL" ? "CANCEL" : kind === "BUY" ? "INVALID_BUY" : "SPEND_WITHOUT_VALID_BUY";
  return refundLot(ledger, listing.id, lotIndex, spendingTxid, cause, config);
}

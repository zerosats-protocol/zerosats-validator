import {
  MAX_LIST_LOTS,
  MIN_VALID_NODES_TO_OPEN,
  OPEN_WARMUP_BLOCKS,
} from "../../../packages/zsat-core/src/params/consensus.mjs";

const bps = (amount, rate) => (BigInt(amount) * BigInt(rate)) / 10_000n;

export function createListing({ id, sellerPk, grossSatsPerShare, parts, shareTable, rules, mode = "semi_private" }) {
  if (!Array.isArray(shareTable) || shareTable.length !== parts)
    throw new RangeError("share table must contain one price per anchor");
  if (!Number.isInteger(parts) || parts < 1 || parts > MAX_LIST_LOTS)
    throw new RangeError(`listing parts must be 1 to ${MAX_LIST_LOTS}`);
  const frozenRules = Object.freeze({ ...rules });
  return Object.freeze({
    id,
    sellerPk,
    grossSatsPerShare,
    parts,
    mode,
    shareTable: Object.freeze([...shareTable]),
    rules: frozenRules,
    anchors: Object.freeze(
      Array.from({ length: parts }, (_, index) =>
        Object.freeze({
          index,
          sighash: "SIGHASH_SINGLE|ANYONECANPAY",
          payoutSats: Number(bps(grossSatsPerShare, frozenRules.sellerPayoutBps)),
          presignRequired: true,
        }),
      ),
    ),
  });
}

export class MarketState {
  constructor({ minValidNodes = MIN_VALID_NODES_TO_OPEN, warmupBlocks = OPEN_WARMUP_BLOCKS } = {}) {
    this.minValidNodes = minValidNodes;
    this.warmupBlocks = warmupBlocks;
    this.qualifyingSince = null;
    this.openedAt = null;
    this.listings = new Map();
    this.consumedAnchors = new Set();
    this.cancelledListings = new Set();
    this.events = [];
  }

  isOpen(height, validNodes) {
    if (this.openedAt !== null) return true;
    if (validNodes < this.minValidNodes) {
      this.qualifyingSince = null;
      return false;
    }
    if (this.qualifyingSince === null) this.qualifyingSince = height;
    if (height - this.qualifyingSince >= this.warmupBlocks) this.openedAt = height;
    return this.openedAt !== null;
  }

  requireOpen(height, validNodes) {
    if (!this.isOpen(height, validNodes))
      throw new Error(`market closed: node threshold or ${OPEN_WARMUP_BLOCKS}-block warmup not satisfied`);
  }

  addListing(listing, height, validNodes) {
    this.requireOpen(height, validNodes);
    if (this.listings.has(listing.id)) throw new Error("duplicate listing id");
    this.listings.set(listing.id, listing);
    this.events.push({ type: "listing", id: listing.id, height });
  }

  cancel(listingId, height, validNodes) {
    this.requireOpen(height, validNodes);
    if (!this.listings.has(listingId) || this.cancelledListings.has(listingId)) return false;
    this.cancelledListings.add(listingId);
    this.events.push({ type: "cancel", id: listingId, height });
    return true;
  }

  buy(listingId, anchorIndex, txid, height, validNodes) {
    this.requireOpen(height, validNodes);
    if (this.cancelledListings.has(listingId)) return { accepted: false, reason: "listing cancelled" };
    const key = `${listingId}:${anchorIndex}`;
    if (this.consumedAnchors.has(key)) return { accepted: false, reason: "anchor already consumed" };
    this.consumedAnchors.add(key);
    this.events.push({ type: "buy", id: listingId, anchorIndex, txid, height });
    return { accepted: true, winner: txid };
  }
}

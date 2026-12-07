// Relayed LIST anchor presignatures (project decision: the node relays them). A presignature is verified against the
// lot as this node's chain state records it before it is stored; one per lot, idempotent; dropped once the lot is no
// longer open. The store is in memory and keeps nothing about who sent or asked for a presignature.
import {
  ANCHOR_PRESIGN_INVALID,
  MAX_PRESIGN_PSBT_CHARS,
  LISTING_CLOSED,
  LISTING_NOT_YET_CONFIRMED,
  PRESIGN_RATE_LIMITED,
  verifyAnchorPresign,
} from "../src/anchor-presign.mjs";
import { isBuyableLotStatus } from "../../packages/zsat-core/src/state/market-ledger.mjs";

export const PRESIGN_SUBMISSIONS_PER_MINUTE = 600;
// M22: presignatures other nodes forward (POST /peer/presigs) have their own budget, counted per item, so forwarding
// cannot use up the sellers' budget above and a flood of forwards cannot block sellers either.
export const PEER_PRESIGN_ITEMS_PER_MINUTE = 6_000;
// At most this many presignatures in one POST /peer/presigs, and the largest body accepted there (a full batch at the
// PSBT size limit is about 130 KB).
export const PEER_PRESIGN_BATCH = 32;
export const MAX_PEER_PRESIGN_JSON_BYTES = 256 * 1024;
// storePulled verifies at most this many items per call, so a catch-up answer is verified in small synchronous steps.
export const PULLED_ITEMS_PER_CALL = 8;
// At most this many presignatures are held (about 40 MB at the PSBT size limit). When full, entries of lots that are
// no longer open are swept first; if every held lot is still open, the submission is refused with PRESIGN_STORE_FULL.
export const MAX_STORED_PRESIGNS = 10_000;
export const PRESIGN_STORE_FULL = "PRESIGN_STORE_FULL";

const coded = (code, message) => Object.assign(new Error(message), { code });

const presignKey = (listingTxid, lotIndex) => `${listingTxid}:${lotIndex}`;

// onChange() is called after every addition or removal, so a persistence layer can snapshot the store.
export function createPresignStore({
  now = Date.now,
  maxStoredPresigns = MAX_STORED_PRESIGNS,
  onChange = () => {},
} = {}) {
  const presigns = new Map();
  let windowStart = now();
  let submissionsInWindow = 0;
  let peerWindowStart = now();
  let peerItemsInWindow = 0;

  const listingLot = (listing, lotIndex) => listing?.lots?.find((lot) => lot.lotIndex === lotIndex) ?? null;

  // A held presignature stays only while its lot can still be bought (open, or upgrade_expired at the listed price).
  function lotStillBuyable(snapshot, listingTxid, lotIndex) {
    const lot = listingLot(snapshot.ledger.listings.get(listingTxid), lotIndex);
    return lot !== null && isBuyableLotStatus(lot.status);
  }

  // The chain's lot for a submission, or the reason there is none to verify against. A LIST the node rejected is
  // never in the ledger either, so it is also answered LISTING_NOT_YET_CONFIRMED.
  function submittedLot(snapshot, listingTxid, lotIndex) {
    const listing = snapshot.ledger.listings.get(listingTxid);
    if (!listing) throw coded(LISTING_NOT_YET_CONFIRMED, "the node has no confirmed LIST with this reveal txid yet");
    const lot = listingLot(listing, lotIndex);
    if (!lot) throw coded(ANCHOR_PRESIGN_INVALID, `the listing has no lot ${lotIndex}`);
    if (!isBuyableLotStatus(lot.status)) throw coded(LISTING_CLOSED, `lot ${lotIndex} is ${lot.status}`);
    return lot;
  }

  // Global rate limit: no client identity is kept, so the limit is per node.
  function admitSubmission() {
    const current = now();
    if (current - windowStart >= 60_000) {
      windowStart = current;
      submissionsInWindow = 0;
    }
    submissionsInWindow += 1;
    if (submissionsInWindow > PRESIGN_SUBMISSIONS_PER_MINUTE) {
      throw coded(PRESIGN_RATE_LIMITED, "presignature submissions are rate limited");
    }
  }

  // The peer budget, per item: false once this minute's items are used up.
  function admitPeerItem() {
    const current = now();
    if (current - peerWindowStart >= 60_000) {
      peerWindowStart = current;
      peerItemsInWindow = 0;
    }
    if (peerItemsInWindow >= PEER_PRESIGN_ITEMS_PER_MINUTE) return false;
    peerItemsInWindow += 1;
    return true;
  }

  function sweepClosedLots(snapshot) {
    let removed = false;
    for (const [key, entry] of presigns) {
      const listingTxid = key.slice(0, key.indexOf(":"));
      if (!lotStillBuyable(snapshot, listingTxid, entry.lotIndex)) {
        presigns.delete(key);
        removed = true;
      }
    }
    if (removed) onChange();
  }

  /** Verifies and stores; returns { stored: true } or { stored: false, duplicate: true }. */
  function submit(snapshot, body) {
    admitSubmission();
    return verifyAndStore(snapshot, body);
  }

  // The one verification path for submitted and restored presignatures.
  function verifyAndStore(snapshot, { revealTxid, lotIndex, psbt }) {
    const listingTxid = String(revealTxid ?? "").toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(listingTxid) || !Number.isSafeInteger(lotIndex) || lotIndex < 0) {
      throw coded(ANCHOR_PRESIGN_INVALID, "revealTxid and lotIndex are required");
    }
    if (typeof psbt !== "string" || psbt.length === 0 || psbt.length > MAX_PRESIGN_PSBT_CHARS) {
      throw coded(ANCHOR_PRESIGN_INVALID, "psbt must be a base64 PSBT");
    }
    const lot = submittedLot(snapshot, listingTxid, lotIndex);
    // A lot already held answers duplicate before any signature check (Fable M-2): repeats cost no verification.
    const key = presignKey(listingTxid, lotIndex);
    if (presigns.has(key)) return { stored: false, duplicate: true };
    const verified = verifyAnchorPresign({ psbtBase64: psbt, lot });
    if (presigns.size >= maxStoredPresigns) sweepClosedLots(snapshot);
    if (presigns.size >= maxStoredPresigns) {
      throw coded(PRESIGN_STORE_FULL, "the node holds the most presignatures it keeps");
    }
    presigns.set(key, { lotIndex, psbt: verified.psbt });
    onChange();
    return { stored: true };
  }

  // One item's answer as data: { stored: true }, { stored: false, duplicate: true } or { error: code }. Errors
  // without a string code are bugs or operator faults and are thrown.
  function itemResult(snapshot, item) {
    try {
      return verifyAndStore(snapshot, item ?? {});
    } catch (error) {
      if (typeof error?.code !== "string") throw error;
      return { error: error.code };
    }
  }

  /**
   * M22: presignatures another node forwarded, each verified as a seller's submission would be. Returns one result per
   * item, in order; items past the peer budget are answered RATE_LIMITED without being verified.
   */
  function submitFromPeer(snapshot, items) {
    return items.map((item) => (admitPeerItem() ? itemResult(snapshot, item) : { error: PRESIGN_RATE_LIMITED }));
  }

  /**
   * M22: presignatures this node fetched from a peer (catch-up); verified, no budget (the fetching is limited). At most
   * PULLED_ITEMS_PER_CALL items are looked at per call (Fable M-3); the caller yields between calls.
   */
  function storePulled(snapshot, items) {
    let stored = 0;
    for (const item of items.slice(0, PULLED_ITEMS_PER_CALL)) {
      if (itemResult(snapshot, item).stored === true) stored += 1;
    }
    return stored;
  }

  /** The held presignature PSBT of one lot, or null. */
  function presignFor(listingTxid, lotIndex) {
    return presigns.get(presignKey(String(listingTxid).toLowerCase(), lotIndex))?.psbt ?? null;
  }

  /** Every held presignature, for a persistence snapshot. */
  function entries() {
    return [...presigns].map(([key, entry]) => ({
      revealTxid: key.slice(0, key.indexOf(":")),
      lotIndex: entry.lotIndex,
      psbt: entry.psbt,
    }));
  }

  /**
   * Re-verifies saved presignatures against the chain's lots, as a submission would, without the rate limit. Entries
   * for closed lots or that no longer verify are dropped and counted by error code, for the caller to log. Entries
   * whose LIST this node has not replayed yet are returned in `retry`, to try again once the node has synced further.
   */
  function restore(snapshot, saved) {
    let restored = 0;
    const dropped = {};
    const retry = [];
    for (const entry of saved) {
      try {
        if (verifyAndStore(snapshot, entry).stored) restored += 1;
      } catch (error) {
        if (error?.code === LISTING_NOT_YET_CONFIRMED) {
          retry.push(entry);
          continue;
        }
        const code = typeof error?.code === "string" ? error.code : "RESTORE_FAILED";
        dropped[code] = (dropped[code] ?? 0) + 1;
      }
    }
    return { restored, dropped, retry };
  }

  /** Verified presignatures of a listing's lots that are still open; closed lots' entries are dropped. */
  function listingPresigns(snapshot, revealTxid) {
    const listingTxid = String(revealTxid).toLowerCase();
    const result = [];
    for (const [key, entry] of presigns) {
      if (!key.startsWith(`${listingTxid}:`)) continue;
      if (!lotStillBuyable(snapshot, listingTxid, entry.lotIndex)) {
        presigns.delete(key);
        onChange();
        continue;
      }
      result.push({ lotIndex: entry.lotIndex, psbt: entry.psbt });
    }
    return result.sort((left, right) => left.lotIndex - right.lotIndex);
  }

  function hasPresign(listingTxid, lotIndex) {
    return presigns.has(presignKey(String(listingTxid).toLowerCase(), lotIndex));
  }

  return Object.freeze({
    submit,
    submitFromPeer,
    storePulled,
    presignFor,
    listingPresigns,
    hasPresign,
    entries,
    restore,
  });
}

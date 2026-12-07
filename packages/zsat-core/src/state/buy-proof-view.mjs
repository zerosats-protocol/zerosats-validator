// BUY local verification (W1): turns a verified state proof into the statusView rows buildBuy reads and into the
// listings and referral context the consensus BUY validator takes. Both go through the inverse state-root
// projections and the same status-view functions the node uses, so a proof-built BUY equals a statusView-built one.
import { Bytes } from "../encoding/bytes.mjs";
import { createHash } from "../encoding/hash.mjs";
import { STATE_PROOF_CONTENT_KEY, stateProofItemText } from "./state-proof.mjs";
import { serializeState } from "./state-root.mjs";
import {
  decodeLotsSparseKey,
  ledgerLotFromStateRootLeaf,
  ledgerReferrerFromStateRootLeaf,
  listingSparseKey,
  lotSparseKey,
} from "./state-root-projection.mjs";
import { jsonSafe, publicListing } from "../status-view-raw.mjs";
import { isBuyableLotStatus } from "./market-ledger.mjs";

/** The referral-bindings key of a payer script: SHA-256 of the script bytes, as consensus binds BUY referrals. */
export function referralBindingKeyForScriptHex(payerScriptHex) {
  const script = String(payerScriptHex).toLowerCase();
  if (!/^(?:[0-9a-f]{2})+$/.test(script)) throw new TypeError("payer script must be non-empty hex");
  return createHash("sha256").update(Bytes.from(script, "hex")).digest("hex");
}

/**
 * The state proof items one BUY needs: each listing header and lot, the payer's referral binding, the named
 * referrers, the assigned stakes with their deviant-stakes entries (reference only: BUY pays the listing's recorded
 * node script), and the upgrade and scalars groups. Returned as request item texts, deduplicated in order.
 */
export function buyProofItemTexts({ lots, payerScriptHex, referrerPks = [], assignedStakeTxids = [] }) {
  if (!Array.isArray(lots) || lots.length < 1) throw new TypeError("a BUY proof needs at least one lot");
  const texts = [];
  const add = (group, key) => {
    const text = stateProofItemText(group, key);
    if (!texts.includes(text)) texts.push(text);
  };
  for (const { listingTxid, lotIndex } of lots) {
    const id = String(listingTxid).toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(id)) throw new TypeError("listingTxid must be 32-byte hex");
    if (!Number.isSafeInteger(lotIndex) || lotIndex < 0) throw new TypeError("lotIndex must be a nonnegative integer");
    add("lots", listingSparseKey(id));
    add("lots", lotSparseKey(id, lotIndex));
  }
  add("referral-bindings", referralBindingKeyForScriptHex(payerScriptHex));
  for (const referrerPk of referrerPks) add("referrers", String(referrerPk));
  for (const stakeTxid of assignedStakeTxids) {
    add("stakes", String(stakeTxid).toLowerCase());
    add("deviant-stakes", String(stakeTxid).toLowerCase());
  }
  add("upgrade", STATE_PROOF_CONTENT_KEY);
  add("scalars", STATE_PROOF_CONTENT_KEY);
  return texts;
}

function requireVerified(verifiedProof) {
  if (!verifiedProof || verifiedProof.ok !== true || !Array.isArray(verifiedProof.items)) {
    throw new TypeError("a verified state proof (verifyStateProof ok: true) is required");
  }
}

// Ledger-shaped listings with only the proven lots, placed at their lot index as the ledger stores them.
function provenLedgerListings(items) {
  const listings = new Map();
  const lotsById = new Map();
  for (const item of items) {
    if (item.group !== "lots" || !item.present) continue;
    const decoded = decodeLotsSparseKey(item.key);
    if (!decoded) throw new RangeError("state proof lots key is malformed");
    if (decoded.kind === "listing") {
      if (item.value.id !== decoded.listingId) throw new RangeError("proven listing id differs from its key");
      listings.set(decoded.listingId, { ...item.value, lots: [] });
    } else {
      const lot = ledgerLotFromStateRootLeaf(item.value);
      if (lot.lotIndex !== decoded.lotIndex) throw new RangeError("proven lot index differs from its key");
      if (!lotsById.has(decoded.listingId)) lotsById.set(decoded.listingId, []);
      lotsById.get(decoded.listingId).push(lot);
    }
  }
  for (const [listingId, lots] of lotsById) {
    const listing = listings.get(listingId);
    if (!listing) throw new RangeError(`proven lot of listing ${listingId} has no proven listing header`);
    for (const lot of lots.sort((left, right) => left.lotIndex - right.lotIndex)) listing.lots[lot.lotIndex] = lot;
  }
  return listings;
}

function provenMap(items, group, toLedger = (value) => value) {
  const entries = new Map();
  for (const item of items) {
    if (item.group === group && item.present) entries.set(item.key, toLedger(item.value));
  }
  return entries;
}

// Keys compare by their canonical serializeState bytes, the same bytes the state root hashes.
function canonicalKeyHex(key) {
  return Bytes.from(serializeState(key)).toString("hex");
}

function provenItem(items, group, key) {
  const keyHex = canonicalKeyHex(key);
  return items.find((item) => item.group === group && canonicalKeyHex(item.key) === keyHex);
}

function incomplete(message) {
  return Object.assign(new Error(message), { code: "BUY_PROOF_INCOMPLETE" });
}

/**
 * W1-1: a verified proof is only usable for a BUY when it covers everything the BUY depends on. Each chosen lot's
 * exact key ["lot", txid, lotIndex] is present and open (upgrade_expired only with allowUpgradeExpired: true, else
 * BUY_LOT_UPGRADE_EXPIRED) and its listing header is present; the payer's binding key
 * is covered (present, or proven absent); the bound referrer and the referrer the user names are covered. Keys are
 * compared by canonical value, so a lot index given as the string "1" is a different key. Throws
 * BUY_PROOF_INCOMPLETE otherwise; returns the payer binding key and the bound referrer (undefined when unbound).
 */
function requireBuyCoverage(items, { lots, payerScriptHex, referrerPk = "0", allowUpgradeExpired = false }) {
  if (!Array.isArray(lots) || lots.length < 1) throw new TypeError("lots must name at least one lot to buy");
  if (typeof allowUpgradeExpired !== "boolean") throw new TypeError("allowUpgradeExpired must be a boolean");
  if (!/^(?:0|[1-9][0-9]*)$/.test(String(referrerPk))) throw new TypeError("referrerPk must be a decimal string");
  for (const { listingTxid, lotIndex } of lots) {
    const id = String(listingTxid).toLowerCase();
    if (!Number.isSafeInteger(lotIndex) || lotIndex < 0) throw new TypeError("lotIndex must be a nonnegative integer");
    if (!provenItem(items, "lots", listingSparseKey(id))?.present) {
      throw incomplete(`state proof does not show listing ${id}`);
    }
    const lot = provenItem(items, "lots", lotSparseKey(id, lotIndex));
    if (!lot?.present) throw incomplete(`state proof does not show lot ${id}:${lotIndex}`);
    if (!isBuyableLotStatus(lot.value.status)) {
      throw incomplete(`proven lot ${id}:${lotIndex} is ${lot.value.status}, not open for sale`);
    }
    // Consensus still accepts a BUY of an upgrade_expired lot (A5), but the rules no longer offer it for sale: the
    // caller has to opt in, as with buildBuy.
    if (lot.value.status === "upgrade_expired" && !allowUpgradeExpired) {
      throw Object.assign(
        new Error(`proven lot ${id}:${lotIndex} is upgrade_expired; pass allowUpgradeExpired: true to buy it`),
        { code: "BUY_LOT_UPGRADE_EXPIRED" },
      );
    }
  }
  const payerBindingKey = referralBindingKeyForScriptHex(payerScriptHex);
  const binding = provenItem(items, "referral-bindings", payerBindingKey);
  if (!binding) throw incomplete("state proof does not cover the payer referral binding");
  const boundReferrerPk = binding.present ? binding.value : undefined;
  for (const pk of [boundReferrerPk, String(referrerPk) === "0" ? undefined : String(referrerPk)]) {
    if (pk !== undefined && !provenItem(items, "referrers", String(pk))) {
      throw incomplete(`state proof does not cover referrer ${pk}`);
    }
  }
  return { payerBindingKey, boundReferrerPk };
}

/**
 * The statusView rows a BUY needs, built only from proven leaves: { height, blockHash, stateRoot, market: { listings },
 * referrers, referralBindings }. `lots`, `payerScriptHex` and `referrerPk` name what the BUY depends on; a proof that
 * does not cover them throws BUY_PROOF_INCOMPLETE. Without `allowUpgradeExpired: true` an upgrade_expired lot throws
 * BUY_LOT_UPGRADE_EXPIRED when requested and is left out of the rows when the proof only carries it. The wallet
 * replaces (does not merge) its statusView's listings, referrers and referralBindings with these rows (config stays
 * its own), and only then attaches each lot's presignature, which is checked against the proven lot row.
 */
export function provenLeavesToBuyView(
  verifiedProof,
  { lots, payerScriptHex, referrerPk = "0", allowUpgradeExpired = false } = {},
) {
  requireVerified(verifiedProof);
  const { items } = verifiedProof;
  requireBuyCoverage(items, { lots, payerScriptHex, referrerPk, allowUpgradeExpired });
  // Without the opt-in no expired lot was requested (requireBuyCoverage refused it), so expired rows the proof also
  // carries are left out, as the order book leaves them out.
  const listings = [...provenLedgerListings(items).values()].map((listing) =>
    publicListing({
      ...listing,
      lots: listing.lots.filter((lot) => lot && (allowUpgradeExpired || lot.status !== "upgrade_expired")),
    }),
  );
  return {
    height: verifiedProof.height,
    blockHash: verifiedProof.blockHash,
    stateRoot: verifiedProof.stateRoot,
    market: { listings: listings.filter(Boolean) },
    referrers: new Map(
      [...provenMap(items, "referrers", ledgerReferrerFromStateRootLeaf)].map(([key, value]) => [key, jsonSafe(value)]),
    ),
    referralBindings: new Map([...provenMap(items, "referral-bindings")].map(([key, value]) => [key, jsonSafe(value)])),
  };
}

/**
 * The listings and referralContext validateMultiListingBuyPayment takes, built from a verified proof the same way
 * replay builds them from the ledger. The proof must cover the same items provenLeavesToBuyView requires, including
 * each lot being open for sale (W1-4); otherwise this throws BUY_PROOF_INCOMPLETE.
 */
export function buyValidationContextFromProof(
  verifiedProof,
  { lots, payerScriptHex, inclusionHeight, referrerPk = "0", allowUpgradeExpired = false } = {},
) {
  requireVerified(verifiedProof);
  if (!Number.isSafeInteger(inclusionHeight) || inclusionHeight < 0) {
    throw new TypeError("inclusionHeight must be a nonnegative integer");
  }
  const { items } = verifiedProof;
  const { payerBindingKey, boundReferrerPk } = requireBuyCoverage(items, {
    lots,
    payerScriptHex,
    referrerPk,
    allowUpgradeExpired,
  });
  return {
    listings: provenLedgerListings(items),
    referralContext: {
      payerScriptHex: String(payerScriptHex).toLowerCase(),
      payerBindingKey,
      boundReferrerPk,
      referrers: provenMap(items, "referrers", ledgerReferrerFromStateRootLeaf),
      inclusionHeight,
    },
  };
}

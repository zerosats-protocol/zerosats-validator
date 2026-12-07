// Wallet scan v2 (DESIGN-SCAN-V2-20261130 §2.4, M20): a digest over every lot a /market/lots query matches, so a
// wallet that read all pages from one node can compare one value with the other nodes at the same (height, blockHash).
// It shows a node left out, added or changed a lot; it is not in the state root (lot fairness, not funds).
//
//   SHA256(UTF8("ZSAT-LOTS-DIGEST-v1\0") || lp(network) || lp(height) || lp(blockHash) || lp(minPrice) || lp(maxPrice)
//          || lp(count) || for each lot in /market/lots order:
//             lp(listingTxid) || lp(lotIndex) || lp(listedHeight) || lp(status) || lp(unitPriceSats)
//             || lp(valueAtomic) || lp(assignedStakeTxid) || lp(nodePayoutScriptHex))
//
// lp(x) = 0x00 for null (an absent value or price bound), else 0x01 || u32le(byte length) || UTF-8 bytes of x as text:
// integers in decimal, hashes and scripts as the hex the API sends. null and the empty string differ (Fable L-2). Lots
// are in /market/lots order (unit price, listing txid, lot index) and include every page: the digest covers the
// query's matches before offset and limit.
// Left out: anchorSpentInMempool and anchorSpendingTxid (each node's own mempool) and priceSats (from the unit price).
import { sha256 } from "@noble/hashes/sha2.js";

export const LOTS_DIGEST_VERSION = 1;
export const LOTS_DIGEST_DOMAIN = "ZSAT-LOTS-DIGEST-v1\0";
const utf8 = new TextEncoder();

const NULL_MARKER = Uint8Array.of(0);
const VALUE_MARKER = Uint8Array.of(1);

function text(value) {
  if (typeof value === "bigint" || typeof value === "number") return String(value);
  if (typeof value === "string") return value;
  throw new TypeError(`lots digest fields must be strings, integers or null, not ${typeof value}`);
}

function lengthPrefixed(value) {
  if (value === null || value === undefined) return [NULL_MARKER];
  const bytes = utf8.encode(text(value));
  const prefix = new Uint8Array(4);
  new DataView(prefix.buffer).setUint32(0, bytes.length, true);
  return [VALUE_MARKER, prefix, bytes];
}

/**
 * The digest of `lots` (every lot of the query, in /market/lots order) as 64 lowercase hex. `height` and `blockHash`
 * name the view; `minPriceSats` and `maxPriceSats` are the query's bounds (null when not given).
 */
export function lotsDigest({ network, height, blockHash, minPriceSats = null, maxPriceSats = null, lots }) {
  if (typeof network !== "string" || network.length === 0) throw new TypeError("network is required");
  if (!Number.isSafeInteger(height)) throw new TypeError("height must be a safe integer");
  if (!Array.isArray(lots)) throw new TypeError("lots must be an array");
  const parts = [
    utf8.encode(LOTS_DIGEST_DOMAIN),
    ...lengthPrefixed(network),
    ...lengthPrefixed(height),
    ...lengthPrefixed(blockHash),
    ...lengthPrefixed(minPriceSats),
    ...lengthPrefixed(maxPriceSats),
    ...lengthPrefixed(lots.length),
  ];
  for (const lot of lots) {
    for (const field of [
      "listingTxid",
      "lotIndex",
      "listedHeight",
      "status",
      "unitPriceSats",
      "valueAtomic",
      "assignedStakeTxid",
      "nodePayoutScriptHex",
    ]) {
      parts.push(...lengthPrefixed(lot?.[field]));
    }
  }
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const message = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    message.set(part, offset);
    offset += part.length;
  }
  return Array.from(sha256(message), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

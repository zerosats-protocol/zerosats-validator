import { sha256 } from "@noble/hashes/sha2.js";
import { NODE_ASSIGNMENT_DOMAIN } from "../params/consensus.mjs";

function requireHashHex(value, label, code) {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) {
    const error = new TypeError(`${label} must be canonical lowercase 32-byte hex`);
    error.code = code;
    throw error;
  }
  return value;
}

function internalHashBytes(displayHex) {
  const bytes = new Uint8Array(32);
  let hexOffset = 0;
  for (let byteIndex = 0; byteIndex < bytes.length; byteIndex += 1) {
    bytes[byteIndex] = Number.parseInt(displayHex.slice(hexOffset, hexOffset + 2), 16);
    hexOffset += 2;
  }
  bytes.reverse();
  return bytes;
}

// Brief 10 rules 2–4; ENCODING.md "LIST node assignment" fixes displayed-hash and seed byte order.
// With no candidates the result is { index: null, node: null }; the LIST stays valid and replay applies the
// no-node fallback (signet reset rule, ENCODING.md change log 2026-11-12).
export function assignListingNode({ candidates, blockHash, listingTxid }) {
  requireHashHex(blockHash, "blockHash", "INVALID_NODE_ASSIGNMENT_HASH");
  requireHashHex(listingTxid, "listingTxid", "INVALID_NODE_ASSIGNMENT_HASH");
  if (!Array.isArray(candidates)) {
    throw new TypeError("candidates must be an array");
  }
  const sorted = [...candidates];
  for (const node of sorted) {
    requireHashHex(node?.stakeTxid, "stakeTxid", "INVALID_NODE_ASSIGNMENT_STAKE_TXID");
  }
  sorted.sort((left, right) => {
    if (left.stakeTxid < right.stakeTxid) return -1;
    if (left.stakeTxid > right.stakeTxid) return 1;
    return 0;
  });
  if (sorted.length === 0) {
    return { index: null, node: null };
  }
  for (let index = 1; index < sorted.length; index += 1) {
    if (sorted[index - 1].stakeTxid === sorted[index].stakeTxid) {
      const error = new TypeError("duplicate stakeTxid in node candidates");
      error.code = "DUPLICATE_NODE_ASSIGNMENT_STAKE_TXID";
      throw error;
    }
  }
  const domain = new TextEncoder().encode(NODE_ASSIGNMENT_DOMAIN);
  const preimage = new Uint8Array(domain.length + 64);
  preimage.set(domain);
  preimage.set(internalHashBytes(blockHash), domain.length);
  preimage.set(internalHashBytes(listingTxid), domain.length + 32);
  const seed = sha256(preimage);
  let seedInteger = 0n;
  for (const byte of seed) {
    seedInteger = (seedInteger << 8n) | BigInt(byte);
  }
  // Remainder selects the zero-based candidate; BigInt division truncates toward zero (all operands are positive).
  const index = Number(seedInteger % BigInt(sorted.length));
  return { index, node: sorted[index] };
}

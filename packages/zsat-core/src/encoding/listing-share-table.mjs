import { MAX_LIST_LOTS } from "../params/consensus.mjs";

// ENCODING.md: LIST shareTableAtomic is a bounded array of canonical atomic amounts.
export function validateListingShareTableAtomic(value) {
  if (!Array.isArray(value)) {
    throw new TypeError("INVALID_LIST_SHARE_TABLE: LIST.shareTableAtomic must be an array");
  }
  if (value.length < 1 || value.length > MAX_LIST_LOTS) {
    throw new RangeError(`INVALID_LIST_SHARE_TABLE: LIST.shareTableAtomic must contain 1 to ${MAX_LIST_LOTS} lots`);
  }
  if (value.some((amount) => typeof amount !== "string" || !/^(0|[1-9][0-9]*)$/.test(amount))) {
    throw new TypeError("INVALID_LIST_SHARE_TABLE: LIST.shareTableAtomic must contain canonical decimal strings");
  }
}

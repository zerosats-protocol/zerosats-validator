import { markLedgerStateKeyDirty } from "./state-root-v2-cache.mjs";

// The rejection reason each spend type has always published; replay reports and fixtures compare these strings.
const REUSE_REASON_BY_TYPE = Object.freeze({
  TRANSFER: "TRANSFER reuses a spent note nullifier",
  LIST: "LIST proof reuses a spent note nullifier",
  STAKE: "STAKE proof reuses a spent note nullifier",
});

/**
 * Refuses a spend whose nullifier is already in the ledger. This is the same rule as before the shared writer:
 * only the ledger is consulted (a nullifier repeated inside one proof is not a separate rule here).
 */
export function assertNullifiersAvailable(ledger, nullifiers, spendType) {
  if (!(ledger?.spentNullifiers instanceof Set)) throw new TypeError("ledger spent nullifiers must be a Set");
  if (!Array.isArray(nullifiers)) throw new TypeError("spent nullifiers must be an array");
  const reason = REUSE_REASON_BY_TYPE[spendType];
  if (!reason) throw new TypeError(`unknown spend type ${spendType}`);
  const normalizedNullifiers = nullifiers.map(String);
  if (normalizedNullifiers.some((nullifier) => ledger.spentNullifiers.has(nullifier))) throw new Error(reason);
  return normalizedNullifiers;
}

// One accepted-spend path updates the root-backed ledger and emits the ordered public event consumed by /notes/scan.
export function markNullifiersSpent({ ledger, nullifiers, events, event }) {
  if (!Array.isArray(nullifiers) || !Array.isArray(events) || !event || typeof event !== "object") {
    throw new TypeError("spent nullifier marking requires nullifiers, events, and an event record");
  }
  const normalizedNullifiers = assertNullifiersAvailable(ledger, nullifiers, event.type);
  for (const nullifier of normalizedNullifiers) {
    markLedgerStateKeyDirty(ledger, "nullifiers", nullifier);
    ledger.spentNullifiers.add(nullifier);
  }
  events.push({ ...event, nullifiers: normalizedNullifiers });
}

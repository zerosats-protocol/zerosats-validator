// Node operations only; this cap does not alter transaction validity or consensus replay.
export const RELAY_MAX_ADVANCE_SATS = 50_000n;
export const RELAY_ADVANCE_LEDGER_MAX_ENTRIES = 999;
// Stop-loss defaults (FIX-NODE-API-20261211 H-2), overridable per node. Outstanding: advances promised or broadcast and
// not yet credited. Budget: advances lost in the rolling window (relay-loss-guard.mjs) plus the outstanding ones.
export const RELAY_DEFAULT_MAX_OUTSTANDING_SATS = 200_000n;
export const RELAY_DEFAULT_LOSS_BUDGET_SATS = 200_000n;

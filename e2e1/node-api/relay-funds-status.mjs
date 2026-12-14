// A coarse public view of whether this node's relay wallet can fund quotes, for /status. It never publishes the
// wallet's balance, UTXO count or addresses. A relay quote needs two unlocked confirmed UTXOs (one per phase), so fewer
// than two is reported as insufficient; so is a wallet whose last quote failed for funds and that has not received more
// since. A failed wallet query is reported as unknown.

export const RELAY_FUNDS_STATES = Object.freeze({
  disabled: "disabled",
  unknown: "unknown",
  ready: "ready",
  insufficientFunds: "insufficient_funds",
  // The stop-loss (relay-loss-guard.mjs) refuses new quotes; the operator log has the amounts.
  paused: "paused",
});

// A relay quote spends one wallet UTXO in the commit phase and at least one in the reveal phase.
const MINIMUM_RELAY_UTXOS = 2;

/** readFunding() resolves to { utxoCount, totalSats } (totalSats a bigint); null when the relay is disabled. */
export function createRelayFundsStatus({ readFunding = null, isPaused = () => false, log = () => {} } = {}) {
  let snapshot = null;
  let failedAtTotalSats = null;
  let queryFailed = false;
  return {
    async refresh() {
      if (readFunding === null) return;
      try {
        snapshot = await readFunding();
        queryFailed = false;
      } catch (error) {
        if (!queryFailed) log(`zerosats relay: funding check failed: ${error?.message ?? error}`);
        queryFailed = true;
      }
    },
    /** A quote failed with INSUFFICIENT_NODE_FUNDS: report insufficient until the wallet's total grows. */
    recordFundingFailure() {
      failedAtTotalSats = snapshot?.totalSats ?? 0n;
    },
    recordFundingSuccess() {
      failedAtTotalSats = null;
    },
    /** The /status relay field. */
    get state() {
      if (readFunding === null) return { state: RELAY_FUNDS_STATES.disabled };
      if (isPaused()) return { state: RELAY_FUNDS_STATES.paused };
      if (queryFailed || snapshot === null) return { state: RELAY_FUNDS_STATES.unknown };
      const tooFewUtxos = snapshot.utxoCount < MINIMUM_RELAY_UTXOS;
      const stillShort = failedAtTotalSats !== null && snapshot.totalSats <= failedAtTotalSats;
      return { state: tooFewUtxos || stillShort ? RELAY_FUNDS_STATES.insufficientFunds : RELAY_FUNDS_STATES.ready };
    },
  };
}

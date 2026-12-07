// Consensus needs the commit transaction itself mined at or after the replay start, because replay records a carrier's
// payer only when it processes the commit. The UTXO the commit spends may be older or still unconfirmed, and a commit
// broadcast now can only enter a block after the current tip, so the tip height alone decides this.
export function requireCommitAfterMintStart(currentHeight, mintStartHeight, label) {
  if (!Number.isSafeInteger(mintStartHeight) || mintStartHeight < 0) {
    throw new TypeError("mintStartHeight must be a nonnegative safe integer");
  }
  if (currentHeight + 1 < mintStartHeight) {
    throw new RangeError(`${label}_before_mint_start`);
  }
}

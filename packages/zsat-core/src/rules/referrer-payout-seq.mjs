/** Read the canonical payout sequence; eligible MINT records have no sequence until first registration. */
export function referrerPayoutSeq(referrer) {
  const payoutSeq = referrer?.payoutSeq;
  if (payoutSeq === undefined || payoutSeq === null) return 0n;
  if (typeof payoutSeq !== "string" && typeof payoutSeq !== "number" && typeof payoutSeq !== "bigint") {
    throw new TypeError("referrer payoutSeq must be a nonnegative decimal integer");
  }
  if (!/^(0|[1-9]\d*)$/.test(String(payoutSeq))) {
    throw new TypeError("referrer payoutSeq must be a nonnegative decimal integer");
  }
  return BigInt(payoutSeq);
}

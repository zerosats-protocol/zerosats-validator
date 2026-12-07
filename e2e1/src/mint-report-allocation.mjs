const CANONICAL_ATOMIC = /^(0|[1-9][0-9]*)$/;

export function mintReportAllocation(transaction) {
  const allocatedAtomic = transaction?.allocatedAtomic;
  const mintSoldBeforeAtomic = transaction?.mintSoldBeforeAtomic;
  if (
    typeof allocatedAtomic !== "string" ||
    typeof mintSoldBeforeAtomic !== "string" ||
    !CANONICAL_ATOMIC.test(allocatedAtomic) ||
    !CANONICAL_ATOMIC.test(mintSoldBeforeAtomic) ||
    BigInt(allocatedAtomic) === 0n
  ) {
    throw new TypeError("MINT chain report lacks canonical exact allocation and prior sold amount");
  }
  return { allocatedAtomic, mintSoldAtomic: mintSoldBeforeAtomic };
}

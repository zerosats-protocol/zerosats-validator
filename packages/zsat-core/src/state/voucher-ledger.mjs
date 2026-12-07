export function issueVouchers(ledger, { mintTxid, count, height }) {
  if (!mintTxid || !Number.isSafeInteger(count) || count <= 0 || !Number.isSafeInteger(height) || height < 0)
    throw new TypeError("voucher issuance fields are invalid");
  if (ledger.voucherBatches.has(mintTxid)) throw new Error("voucher batch already exists");
  const batch = {
    mintTxid,
    issuedCount: count,
    remainingCount: count,
    issuedAtHeight: height,
  };
  ledger.voucherBatches.set(mintTxid, batch);
  return batch;
}

export function buildVoucherSettlement() {
  throw new Error("voucher settlement is not active before M5");
}

export function verifySettlementPayout(settlement, actualPayouts) {
  void settlement;
  void actualPayouts;
  throw new Error("voucher settlement verification is not active before M5");
}

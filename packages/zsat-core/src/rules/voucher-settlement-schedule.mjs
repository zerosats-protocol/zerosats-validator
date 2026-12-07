import { VOUCHER_SETTLEMENT_CONFIRMATIONS, VOUCHER_SETTLEMENT_PERIOD_BLOCKS } from "../params/consensus.mjs";

// M5 settlement schedule (logs/m5-impl-design.md "期号与高度"; ENCODING.md "M5 voucher settlement schedule"):
// period k >= 1 seals at S_k = mintStartHeight + k x P and snapshots at T_k = S_k - (C - 1), so a voucher credited
// at or before T_k has at least C confirmations at S_k. Heights are block heights and stay Number safe integers.
const SNAPSHOT_LEAD_BLOCKS = VOUCHER_SETTLEMENT_CONFIRMATIONS - 1;

function assertHeight(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${name} must be a nonnegative block height`);
}

function assertPeriod(period) {
  if (!Number.isSafeInteger(period) || period < 1) throw new RangeError("settlement period must be an integer >= 1");
}

export function voucherSettlementSealHeight(mintStartHeight, period) {
  assertHeight(mintStartHeight, "mintStartHeight");
  assertPeriod(period);
  const sealHeight = mintStartHeight + period * VOUCHER_SETTLEMENT_PERIOD_BLOCKS;
  if (!Number.isSafeInteger(sealHeight)) throw new RangeError("settlement seal height exceeds the safe integer range");
  return sealHeight;
}

export function voucherSettlementSnapshotHeight(mintStartHeight, period) {
  return voucherSettlementSealHeight(mintStartHeight, period) - SNAPSHOT_LEAD_BLOCKS;
}

// The period whose boundary falls exactly at `height`, measured `offsetBlocks` after the seal grid; null otherwise.
function periodOnGrid(mintStartHeight, height, offsetBlocks) {
  const blocksFromGrid = height - mintStartHeight + offsetBlocks;
  if (blocksFromGrid < VOUCHER_SETTLEMENT_PERIOD_BLOCKS) return null;
  if (blocksFromGrid % VOUCHER_SETTLEMENT_PERIOD_BLOCKS !== 0) return null;
  // Exact division: the remainder was checked to be zero above.
  return blocksFromGrid / VOUCHER_SETTLEMENT_PERIOD_BLOCKS;
}

// Which period block `height` seals and which period it snapshots (each null when none).
export function voucherSettlementEventsAtHeight(mintStartHeight, height) {
  assertHeight(mintStartHeight, "mintStartHeight");
  assertHeight(height, "height");
  return {
    sealPeriod: periodOnGrid(mintStartHeight, height, 0),
    snapshotPeriod: periodOnGrid(mintStartHeight, height, SNAPSHOT_LEAD_BLOCKS),
  };
}

import { MAX_BUY_LOTS, MAX_LIST_LOTS } from "../../packages/zsat-core/src/params/consensus.mjs";

const COMMIT_VSIZE = 153;
// Inline leaf estimates calibrated from the canonical 80-byte-per-record-bucket carrier skeleton.
const CLAIM_REVEAL_VSIZE = new Map([
  [1, 494],
  [5, 775],
  [20, 1_419],
  [50, 1_902],
]);
const BUY_REVEAL_VSIZE = new Map([
  [1, 492],
  [5, 571],
  [20, 865],
]);
const LIST_REVEAL_VSIZE = new Map([
  [1, 528],
  [8, 955],
]);
const MULTI_SELLER_BUY_REVEAL_VSIZE = new Map([["3:2", 663]]);
// TRANSFER reveal vsize by "inputs:outputs", measured on the 13 TRANSFERs of fixtures/m3-strict-mini-final-v9
// (2:1 -> 405 vB eleven times plus twice more, 3:1 -> 452 vB). The 2x2 proof is fixed-size, so a voucher-only
// TRANSFER has the same size. Other shapes add a conservative 91 vB per extra input (P2SH-P2WPKH, the largest
// single-key witness spend the wallet's witnessUtxo inputs allow) and 43 vB per
// extra output (P2TR), which is not below any measured shape.
const TRANSFER_REVEAL_VSIZE = new Map([
  ["2:1", 405],
  ["3:1", 452],
]);
const TRANSFER_BASE_INPUTS = 2;
const TRANSFER_BASE_OUTPUTS = 1;
const TRANSFER_EXTRA_INPUT_VSIZE = 91;
const TRANSFER_EXTRA_OUTPUT_VSIZE = 43;
const TRANSFER_MAX_INPUTS = 20;
const TRANSFER_MAX_OUTPUTS = 20;

function safeCount(value, name, maximum) {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum)
    throw new RangeError(`${name} must be an integer in [1, ${maximum}]`);
  return value;
}

function estimateRevealVsize(type, params) {
  if (type === "MINT") return 347;
  if (type === "CLAIM") {
    const records = safeCount(params.recordCount, "CLAIM recordCount", 50);
    const bucket = [1, 5, 20, 50].find((size) => records <= size);
    return CLAIM_REVEAL_VSIZE.get(bucket);
  }
  if (type === "LIST") {
    const lots = safeCount(params.lotCount, "LIST lotCount", MAX_LIST_LOTS);
    const measured = LIST_REVEAL_VSIZE.get(lots);
    if (measured !== undefined) return measured;
    // Conservative per-lot payload, anchor-output and witness reserve; the estimate is not below actual vsize.
    // The 62-vB reserve exceeds the 61-vB/lot measured average.
    const baseLots = lots < 8 ? 1 : 8;
    const baseVsize = LIST_REVEAL_VSIZE.get(baseLots);
    return baseVsize + (lots - baseLots) * 62;
  }
  if (type === "BUY") {
    const lots = safeCount(params.lotCount, "BUY lotCount", MAX_BUY_LOTS);
    const sellers = safeCount(params.sellerCount ?? 1, "BUY sellerCount", lots);
    const multiSellerMeasured = MULTI_SELLER_BUY_REVEAL_VSIZE.get(`${lots}:${sellers}`);
    if (multiSellerMeasured !== undefined) return multiSellerMeasured;
    const measured = BUY_REVEAL_VSIZE.get(lots);
    if (sellers === 1 && measured !== undefined) return measured;
    // Conservative upper-bound model: the estimate is not below actual vsize for the supported transaction shell.
    // Use 20 vB per lot and reserve 50 vB per additional seller payout output.
    const baseLots = lots < 5 ? 1 : 5;
    const baseVsize = BUY_REVEAL_VSIZE.get(baseLots);
    return baseVsize + (lots - baseLots) * 20 + (sellers - 1) * 50;
  }
  if (type === "CANCEL") return 267;
  if (type === "TRANSFER") {
    const inputs = safeCount(params.inputCount ?? TRANSFER_BASE_INPUTS, "TRANSFER inputCount", TRANSFER_MAX_INPUTS);
    const outputs = safeCount(
      params.outputCount ?? TRANSFER_BASE_OUTPUTS,
      "TRANSFER outputCount",
      TRANSFER_MAX_OUTPUTS,
    );
    if (inputs < TRANSFER_BASE_INPUTS)
      throw new RangeError("TRANSFER reveal spends the carrier and at least one funding input");
    const measured = TRANSFER_REVEAL_VSIZE.get(`${inputs}:${outputs}`);
    if (measured !== undefined) return measured;
    return (
      TRANSFER_REVEAL_VSIZE.get("2:1") +
      (inputs - TRANSFER_BASE_INPUTS) * TRANSFER_EXTRA_INPUT_VSIZE +
      (outputs - TRANSFER_BASE_OUTPUTS) * TRANSFER_EXTRA_OUTPUT_VSIZE
    );
  }
  throw new TypeError(`unsupported transaction type: ${String(type)}`);
}

export function estimateTxVsize(type, params = {}) {
  if (!params || typeof params !== "object" || Array.isArray(params)) throw new TypeError("params must be an object");
  const commitVsize = COMMIT_VSIZE;
  const revealVsize = estimateRevealVsize(type, params);
  return Object.freeze({ commitVsize, revealVsize, totalVsize: commitVsize + revealVsize });
}

export function estimateTxFeeSats(type, params = {}, feeRateSatPerVb) {
  const rateText = String(feeRateSatPerVb);
  const match = /^(\d+)(?:\.(\d{1,8}))?$/.exec(rateText);
  if (!match) throw new TypeError("feeRateSatPerVb must be a positive decimal or BigInt");
  const denominator = 10n ** BigInt(match[2]?.length ?? 0);
  const numerator = BigInt(match[1]) * denominator + BigInt(match[2] ?? "0");
  if (numerator <= 0n) throw new RangeError("feeRateSatPerVb must be positive");
  const sizes = estimateTxVsize(type, params);
  const feeFor = (vsize) => {
    const product = BigInt(vsize) * numerator;
    // Fees round up: even a fractional satoshi must be paid to meet the requested sat/vB rate.
    return ((product + denominator - 1n) / denominator).toString();
  };
  const commitFeeSats = feeFor(sizes.commitVsize);
  const revealFeeSats = feeFor(sizes.revealVsize);
  return Object.freeze({
    commitFeeSats: BigInt(commitFeeSats),
    revealFeeSats: BigInt(revealFeeSats),
    totalFeeSats: BigInt(commitFeeSats) + BigInt(revealFeeSats),
  });
}

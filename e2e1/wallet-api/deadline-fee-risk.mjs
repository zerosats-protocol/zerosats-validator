import {
  DEADLINE_SLOWER_TARGET_TIGHT_BLOCKS,
  DEADLINE_TIGHT_BLOCKS,
  FEE_TARGET_BLOCKS,
} from "../../packages/zsat-core/src/params/wallet.mjs";

/** Advisory for the last block in which an operation may confirm; no chain state is read or changed. */
export function assessDeadlineFeeRisk({ operation, tipHeight, deadlineHeight, feeRateSatVb, feeEstimates }) {
  if (typeof operation !== "string" || operation.length === 0) {
    throw new TypeError("operation must be a nonempty string");
  }
  if (!Number.isSafeInteger(tipHeight) || tipHeight < 0) {
    throw new RangeError("tipHeight must be a nonnegative safe integer");
  }
  if (!Number.isSafeInteger(deadlineHeight) || deadlineHeight < 0) {
    throw new RangeError("deadlineHeight must be a nonnegative safe integer");
  }
  if (!Number.isSafeInteger(feeRateSatVb) || feeRateSatVb < 1) {
    throw new RangeError("feeRateSatVb must be a positive integer");
  }
  const blocksLeft = deadlineHeight - tipHeight;
  if (!Number.isSafeInteger(blocksLeft)) throw new RangeError("height distance exceeds safe integer range");
  if (blocksLeft <= 0) {
    return { blocksLeft, recommendedFeeRateSatVb: null, estimated: null, risk: "likely_late" };
  }
  const targets = feeEstimates?.targets;
  for (const targetBlocks of FEE_TARGET_BLOCKS) {
    const estimate = targets?.[targetBlocks]?.feeRateSatPerVb;
    if (!Number.isSafeInteger(estimate) || estimate < 1) {
      throw new TypeError(`feeEstimates.targets[${targetBlocks}].feeRateSatPerVb must be a positive integer`);
    }
  }
  const applicableTargets = FEE_TARGET_BLOCKS.filter((targetBlocks) => targetBlocks <= blocksLeft);
  const targetBlocks = applicableTargets.at(-1) ?? FEE_TARGET_BLOCKS[0];
  const recommendedFeeRateSatVb = targets[targetBlocks].feeRateSatPerVb;
  // Fable R3: false when the node had no estimate and fell back to its relay minimum; the advice is then weaker.
  const estimated = targets[targetBlocks].estimated !== false;
  if (feeRateSatVb < recommendedFeeRateSatVb) {
    return { blocksLeft, recommendedFeeRateSatVb, estimated, risk: "likely_late" };
  }
  const fasterTarget = FEE_TARGET_BLOCKS.filter((target) => target < targetBlocks).at(-1);
  const onlyMeetsLongerTarget =
    fasterTarget !== undefined &&
    feeRateSatVb < targets[fasterTarget].feeRateSatPerVb &&
    blocksLeft <= DEADLINE_SLOWER_TARGET_TIGHT_BLOCKS;
  const risk = blocksLeft <= DEADLINE_TIGHT_BLOCKS || onlyMeetsLongerTarget ? "tight" : "ok";
  return { blocksLeft, recommendedFeeRateSatVb, estimated, risk };
}

import test from "node:test";
import assert from "node:assert/strict";
import { assessDeadlineFeeRisk } from "../wallet-api/index.mjs";

const feeEstimates = {
  targets: {
    1: { feeRateSatPerVb: 8, exactSatPerVb: "8", estimated: true },
    3: { feeRateSatPerVb: 5, exactSatPerVb: "5", estimated: true },
    6: { feeRateSatPerVb: 2, exactSatPerVb: "2", estimated: true },
  },
  maxFeeRateSatPerVb: 1000,
};

function assess(blocksLeft, feeRateSatVb) {
  return assessDeadlineFeeRisk({
    operation: "MINT",
    tipHeight: 100,
    deadlineHeight: 100 + blocksLeft,
    feeRateSatVb,
    feeEstimates,
  });
}

test("deadline fee risk marks a rate below the fitting target likely late", () => {
  assert.deepEqual(assess(1, 7), { blocksLeft: 1, recommendedFeeRateSatVb: 8, estimated: true, risk: "likely_late" });
  assert.deepEqual(assess(4, 4), { blocksLeft: 4, recommendedFeeRateSatVb: 5, estimated: true, risk: "likely_late" });
  assert.deepEqual(assess(6, 1), { blocksLeft: 6, recommendedFeeRateSatVb: 2, estimated: true, risk: "likely_late" });
});

test("deadline fee risk is tight at three blocks or when only a longer target is affordable", () => {
  assert.deepEqual(assess(3, 8), { blocksLeft: 3, recommendedFeeRateSatVb: 5, estimated: true, risk: "tight" });
  assert.deepEqual(assess(4, 5), { blocksLeft: 4, recommendedFeeRateSatVb: 5, estimated: true, risk: "tight" });
  assert.deepEqual(assess(6, 2), { blocksLeft: 6, recommendedFeeRateSatVb: 2, estimated: true, risk: "tight" });
});

test("deadline fee risk is ok with more than three blocks and a faster target rate", () => {
  assert.deepEqual(assess(4, 8), { blocksLeft: 4, recommendedFeeRateSatVb: 5, estimated: true, risk: "ok" });
  assert.deepEqual(assess(6, 5), { blocksLeft: 6, recommendedFeeRateSatVb: 2, estimated: true, risk: "ok" });
});

test("a rate that meets only a slower target is tight up to twelve blocks left, ok beyond (Fable R2)", () => {
  assert.deepEqual(assess(12, 2), { blocksLeft: 12, recommendedFeeRateSatVb: 2, estimated: true, risk: "tight" });
  assert.deepEqual(assess(13, 2), { blocksLeft: 13, recommendedFeeRateSatVb: 2, estimated: true, risk: "ok" });
  assert.deepEqual(assess(100, 2), { blocksLeft: 100, recommendedFeeRateSatVb: 2, estimated: true, risk: "ok" });
});

test("a fallback rate without a bitcoind estimate is reported as estimated: false (Fable R3)", () => {
  const fallback = {
    targets: {
      1: { feeRateSatPerVb: 1, exactSatPerVb: "1", estimated: false },
      3: { feeRateSatPerVb: 1, exactSatPerVb: "1", estimated: false },
      6: { feeRateSatPerVb: 1, exactSatPerVb: "1", estimated: false },
    },
    maxFeeRateSatPerVb: 1000,
  };
  assert.deepEqual(
    assessDeadlineFeeRisk({
      operation: "LIST",
      tipHeight: 100,
      deadlineHeight: 110,
      feeRateSatVb: 1,
      feeEstimates: fallback,
    }),
    { blocksLeft: 10, recommendedFeeRateSatVb: 1, estimated: false, risk: "ok" },
  );
});

test("passed deadline returns zero or negative blocks and no recommended fee", () => {
  assert.deepEqual(assess(0, 8), {
    blocksLeft: 0,
    recommendedFeeRateSatVb: null,
    estimated: null,
    risk: "likely_late",
  });
  assert.deepEqual(assess(-1, 8), {
    blocksLeft: -1,
    recommendedFeeRateSatVb: null,
    estimated: null,
    risk: "likely_late",
  });
});

test("deadline fee risk rejects malformed heights and fee views", () => {
  assert.throws(() => assess(1, 0), { name: "RangeError", message: "feeRateSatVb must be a positive integer" });
  assert.throws(
    () =>
      assessDeadlineFeeRisk({
        operation: "MINT",
        tipHeight: 100,
        deadlineHeight: 101,
        feeRateSatVb: 8,
        feeEstimates: { targets: { ...feeEstimates.targets, 1: { feeRateSatPerVb: 0 } } },
      }),
    { name: "TypeError", message: "feeEstimates.targets[1].feeRateSatPerVb must be a positive integer" },
  );
});

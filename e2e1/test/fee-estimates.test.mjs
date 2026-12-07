import test from "node:test";
import assert from "node:assert/strict";
import { estimateFeeRate, feesView } from "../node-api/fee-estimates.mjs";
import { MAX_FEE_RATE_SAT_VB } from "../../packages/zsat-core/src/params/wallet.mjs";

const rpcAnswering = ({ estimates = {}, relayfee = "0.00001" } = {}) => ({
  calls: [],
  async call(method, params) {
    this.calls.push([method, params]);
    if (method === "estimatesmartfee")
      return estimates[params[0]] ?? { errors: ["Insufficient data or no feerate found"] };
    if (method === "getnetworkinfo") return { relayfee };
    throw new Error(`unexpected ${method}`);
  },
});

test("an estimate keeps bitcoind's exact rate and rounds it up for builders", async () => {
  const rpc = rpcAnswering({ estimates: { 1: { feerate: "0.0000125" } } });
  assert.deepEqual(await estimateFeeRate(rpc, 1), { feeRateSatPerVb: 2, exactSatPerVb: "1.25", estimated: true });
});

test("without an estimate the rate is max(relay minimum, 1 sat/vB), marked estimated:false", async () => {
  assert.deepEqual(await estimateFeeRate(rpcAnswering({ relayfee: "0.000001" }), 3), {
    feeRateSatPerVb: 1,
    exactSatPerVb: "1",
    estimated: false,
  });
  assert.deepEqual(await estimateFeeRate(rpcAnswering({ relayfee: "0.00002" }), 3), {
    feeRateSatPerVb: 2,
    exactSatPerVb: "2",
    estimated: false,
  });
});

test("an estimate above the wallet ceiling is capped at MAX_FEE_RATE_SAT_VB", async () => {
  const rpc = rpcAnswering({ estimates: { 6: { feerate: "5" } } });
  assert.deepEqual(await estimateFeeRate(rpc, 6), {
    feeRateSatPerVb: MAX_FEE_RATE_SAT_VB,
    exactSatPerVb: String(MAX_FEE_RATE_SAT_VB),
    estimated: true,
  });
});

test("GET /fees reports the 1, 3 and 6 block targets and reads nothing about the caller", async () => {
  const rpc = rpcAnswering({ estimates: { 1: { feerate: "0.00003" }, 3: { feerate: "0.00002" } } });
  const view = await feesView(rpc);
  assert.deepEqual(view, {
    targets: {
      1: { feeRateSatPerVb: 3, exactSatPerVb: "3", estimated: true },
      3: { feeRateSatPerVb: 2, exactSatPerVb: "2", estimated: true },
      6: { feeRateSatPerVb: 1, exactSatPerVb: "1", estimated: false },
    },
    maxFeeRateSatPerVb: MAX_FEE_RATE_SAT_VB,
  });
  assert.deepEqual(
    rpc.calls.map(([method]) => method),
    ["estimatesmartfee", "estimatesmartfee", "estimatesmartfee", "getnetworkinfo"],
  );
});

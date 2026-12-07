// Fee-rate estimates from the node's own bitcoind: one function for GET /fees and the relay wallet. Signet often
// has no estimate, so the fallback is the larger of the minimum relay rate and 1 sat/vB.
import { FEE_TARGET_BLOCKS, MAX_FEE_RATE_SAT_VB } from "../../packages/zsat-core/src/params/wallet.mjs";

export { FEE_TARGET_BLOCKS };
const SAT_PER_VB_PER_BTC_PER_KVB = 100_000n;

// bitcoind reports BTC per kvB as a decimal: as an exact fraction in sat/vB.
function satPerVbFraction(decimal) {
  const text = String(decimal);
  if (!/^(0|[1-9][0-9]*)(?:\.([0-9]+))?$/.test(text))
    throw new TypeError("bitcoind fee rate is not a canonical decimal");
  const [whole, fraction = ""] = text.split(".");
  const denominator = 10n ** BigInt(fraction.length);
  return {
    numerator: (BigInt(whole) * denominator + BigInt(fraction || "0")) * SAT_PER_VB_PER_BTC_PER_KVB,
    denominator,
  };
}

function fractionText({ numerator, denominator }) {
  const whole = numerator / denominator;
  const remainder = numerator % denominator;
  if (remainder === 0n) return whole.toString();
  const digits = denominator.toString().length - 1;
  return `${whole}.${remainder.toString().padStart(digits, "0").replace(/0+$/, "")}`;
}

const atLeast = (rate, minimum) =>
  rate.numerator < minimum * rate.denominator ? { numerator: minimum, denominator: 1n } : rate;
const atMost = (rate, maximum) =>
  rate.numerator > maximum * rate.denominator ? { numerator: maximum, denominator: 1n } : rate;

/**
 * The fee rate for confirmation within `targetBlocks`: `exactSatPerVb` (decimal string, as bitcoind gives it) and
 * `feeRateSatPerVb` (that rate rounded up to a whole sat/vB, for builders that take integers), both at least 1 and at
 * most MAX_FEE_RATE_SAT_VB. `estimated` is false when bitcoind had no estimate and the relay minimum was used.
 */
export async function estimateFeeRate(rpc, targetBlocks) {
  const estimate = await rpc.call("estimatesmartfee", [targetBlocks, "CONSERVATIVE"], { exactNumbers: true });
  let rate;
  const estimated = estimate?.feerate !== undefined;
  if (estimated) {
    rate = satPerVbFraction(estimate.feerate);
  } else {
    const network = await rpc.call("getnetworkinfo", [], { exactNumbers: true });
    if (network?.relayfee === undefined) throw new Error("bitcoind returned neither a fee estimate nor relay minimum");
    rate = satPerVbFraction(network.relayfee);
  }
  const bounded = atMost(atLeast(rate, 1n), BigInt(MAX_FEE_RATE_SAT_VB));
  const roundedUp = (bounded.numerator + bounded.denominator - 1n) / bounded.denominator;
  return { feeRateSatPerVb: Number(roundedUp), exactSatPerVb: fractionText(bounded), estimated };
}

/** GET /fees: one estimate per confirmation target. Nothing about the caller is read or kept. */
export async function feesView(rpc) {
  const targets = {};
  for (const blocks of FEE_TARGET_BLOCKS) targets[blocks] = await estimateFeeRate(rpc, blocks);
  return { targets, maxFeeRateSatPerVb: MAX_FEE_RATE_SAT_VB };
}

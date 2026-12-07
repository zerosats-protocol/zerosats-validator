import { computeShareTableHash } from "../encoding/market-share-table.mjs";
import { quoteCurrentPriceListingBurn } from "./market-policy.mjs";
import { lotAmountSats } from "./price-ticks.mjs";
import { same } from "./market-validation-utils.mjs";
import { ANCHOR_REFUND_SATS_PER_SHARE, MAX_LIST_LOTS } from "../params/consensus.mjs";
import { ruleVersionTableError } from "../params/rule-version-table-error.mjs";
import { rethrowVerificationKeyError } from "./verification-key-errors.mjs";
// `ruleVersion` is the version active at the LIST's height (the replay passes it as context.ruleVersion). It is
// required: a missing version, like a version without a table entry, is a software defect that stops replay
// (params/rule-version-table-error.mjs) instead of making this LIST invalid.
export function validateListingTerms({
  payload,
  outputs,
  config,
  priceAtRefHeight = null,
  allowedRefHeights = null,
  ruleVersion,
}) {
  try {
    const values = payload.shareTableAtomic;
    const prices = payload.sharePricesSats;
    const indexes = payload.anchorOutputIndexes;
    if (!Array.isArray(values) || values.length < 1 || values.length > MAX_LIST_LOTS)
      throw new Error(`LIST lot count must be in [1, ${MAX_LIST_LOTS}]`);
    if (!Array.isArray(prices) || prices.length !== values.length)
      throw new Error("LIST price count does not match lot count");
    if (!Array.isArray(indexes) || indexes.length !== values.length || new Set(indexes).size !== values.length)
      throw new Error("LIST anchor count does not match lot count");
    if (
      !Array.isArray(outputs) ||
      indexes.some((index) => !Number.isInteger(index) || index < 0 || index >= outputs.length)
    )
      throw new Error("LIST anchor output index is missing");
    if (payload.shareTableHash !== computeShareTableHash(values, prices))
      throw new Error("LIST share table hash mismatch");

    const lots = values.map((valueAtomic, i) => {
      const price = Number(prices[i]);
      return {
        valueAtomic,
        priceSats: lotAmountSats(price, valueAtomic),
        unitPriceSats: price,
      };
    });
    if (
      !same(
        payload.unitPriceSats,
        lots.map((lot) => lot.unitPriceSats),
      ) ||
      !Array.isArray(payload.lotGrossPricesSats) ||
      payload.lotGrossPricesSats.length !== lots.length ||
      payload.lotGrossPricesSats.some((amount, index) => BigInt(amount) !== lots[index].priceSats)
    )
      throw new Error("LIST unit or rounded gross price table mismatch");
    if (
      !Number.isSafeInteger(payload.refHeight) ||
      !Array.isArray(allowedRefHeights) ||
      !allowedRefHeights.includes(payload.refHeight)
    )
      throw new Error("LIST refHeight is outside the current or previous evaluation cycle");
    if (typeof priceAtRefHeight !== "function") throw new Error("LIST reference price resolver is unavailable");
    const currentPrice = priceAtRefHeight(payload.refHeight);
    if (!Number.isSafeInteger(currentPrice)) throw new Error("LIST refHeight has no canonical current price");
    // Checked here because quoteCurrentPriceListingBurn's wallet default would turn a missing version into genesis.
    if (!Number.isSafeInteger(ruleVersion))
      throw ruleVersionTableError(`no minimum lot price for rule version ${ruleVersion}`);
    const quote = quoteCurrentPriceListingBurn({
      currentPrice,
      lots,
      ruleVersion,
    });
    if (String(payload.vPubOutAtomic) !== quote.vPubOutAtomic)
      throw new Error("LIST vPub does not equal lot principal plus seller burn");
    if (String(payload.sellerBurnAtomic) !== quote.sellerBurnAtomic)
      throw new Error("LIST seller burn does not match price penalty");
    if (!same(payload.burnsAtomic, quote.burnsAtomic)) throw new Error("LIST per-lot burn table mismatch");
    if (!same(payload.buyerLotValuesAtomic, quote.buyerLotValuesAtomic))
      throw new Error("LIST buyer values must equal full lot values");
    for (const index of indexes) {
      if (BigInt(outputs[index]?.sats ?? -1) !== ANCHOR_REFUND_SATS_PER_SHARE)
        throw new Error(`LIST anchor ${index} has wrong BTC value`);
    }
    return { valid: true, quote, lots };
  } catch (error) {
    rethrowVerificationKeyError(error);
    return { valid: false, reason: error.message };
  }
}

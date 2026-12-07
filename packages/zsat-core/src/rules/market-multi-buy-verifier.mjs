import {
  allocateMarketBuyPayouts,
  findEligibleReferrer,
  sumMarketLotPriceSats,
  validateMinimumBuyTotal,
} from "./market-policy.mjs";
import { same } from "./market-validation-utils.mjs";
import { validateReferralBinding, validateReferralPayment } from "./market-buy-verifier.mjs";
import { safeBuyerPaidSatsNumber, summarizeBuyerPaidOutputs } from "./buyer-paid-outputs.mjs";
import { isAllowedPayoutScriptHex } from "../encoding/script-validation.mjs";
import {
  ANCHOR_REFUND_SATS_PER_SHARE,
  BUYER_FIXED_FEE_SATS,
  MAX_BUY_LOTS,
  MIN_BUY_TOTAL_SATS,
  MARKET_DUST_THRESHOLD_SATS,
  NODE_FEE_BPS,
  REFERRER_FEE_BPS,
  SELLER_PAYOUT_BPS,
} from "../params/consensus.mjs";
import { ReplayContextError } from "./referral-grace.mjs";
export function validateMultiListingBuyPayment({
  payload,
  tx,
  listings,
  config,
  referralContext = null,
  grossSats: declaredGrossSats = null,
}) {
  let buyerPaidSats = 0n;
  try {
    const anchors = payload.anchors;
    if (!Array.isArray(anchors) || anchors.length < 1 || anchors.length > MAX_BUY_LOTS)
      throw new Error(`BUY anchor count must be between 1 and ${MAX_BUY_LOTS}`);
    const buyerPaid = summarizeBuyerPaidOutputs(payload.buyerPaidOutputIndexes, tx.outputs);
    buyerPaidSats = buyerPaid.amountSats;
    if (!buyerPaid.valid) throw new Error(buyerPaid.reason);
    const resolved = anchors.map((anchor, inputIndex) => {
      const id = String(anchor.listingTxid ?? "").toLowerCase();
      const listing = listings instanceof Map ? listings.get(id) : listings?.[id];
      if (!listing || listing.id !== id) throw new Error(`BUY references unknown listing ${id}`);
      if (!Number.isInteger(anchor.lotIndex) || !listing.lots[anchor.lotIndex])
        throw new Error("BUY references an unknown listing lot");
      if (listing.rulesVersion !== payload.rulesVersion) throw new Error("BUY listing rule version mismatch");
      if (anchor.sellerOutputIndex !== inputIndex)
        throw new Error("BUY seller output must match anchor input index for SINGLE|ANYONECANPAY");
      if (!Number.isInteger(anchor.anchorRefundOutputIndex))
        throw new Error("BUY anchor refund output index is missing");
      return {
        anchor,
        listing,
        lot: listing.lots[anchor.lotIndex],
        inputIndex,
      };
    });
    const outpoints = resolved.map(({ listing, anchor }) => `${listing.id}:${anchor.lotIndex}`);
    if (new Set(outpoints).size !== outpoints.length) throw new Error("multi-listing BUY contains duplicate anchors");
    if (!Number.isInteger(payload.fixedNodeFeeOutputIndex)) throw new Error("BUY fixed fee output index is missing");
    const resolvedGrossSats = sumMarketLotPriceSats(resolved.map(({ lot }) => lot));
    if (declaredGrossSats !== null && BigInt(declaredGrossSats) !== resolvedGrossSats)
      throw new Error("BUY declared gross does not match resolved lot prices");
    const grossSats = declaredGrossSats ?? resolvedGrossSats;
    validateMinimumBuyTotal(grossSats, MIN_BUY_TOTAL_SATS);
    const referralState = validateReferralBinding({ payload, referralContext });
    const hasReferrer = referralState.hasReferrer;
    if (!hasReferrer && !config.market.no_referrer_payout_script)
      throw new Error("BUY requires the configured no-referrer payout script");
    const rules = {
      sellerPayoutBps: SELLER_PAYOUT_BPS,
      referrerFeeBps: REFERRER_FEE_BPS,
      nodeFeeBps: NODE_FEE_BPS,
      fixedNodeFeeSats: BUYER_FIXED_FEE_SATS,
      anchorRefundSats: ANCHOR_REFUND_SATS_PER_SHARE,
      dustThresholdSats: MARKET_DUST_THRESHOLD_SATS,
      version: payload.rulesVersion,
    };
    // Node fee outputs, one per distinct node script in order of first appearance among the bought lots.
    const nodeGroupKeys = [];
    const nodeGroupIndexByLot = resolved.map(({ listing }) => {
      const key = String(listing.nodePayoutScriptHex ?? "").toLowerCase();
      if (!isAllowedPayoutScriptHex(key)) throw new Error("BUY listing node payout script is missing or malformed");
      if (!nodeGroupKeys.includes(key)) nodeGroupKeys.push(key);
      return nodeGroupKeys.indexOf(key);
    });
    const payout = allocateMarketBuyPayouts({
      grossSats,
      sellerGrossSats: resolved.map(({ lot }) => BigInt(lot.priceSats)),
      nodeGroupIndexByLot,
      hasReferrer,
      rules,
    });
    const referral = validateReferralPayment({
      payload,
      tx,
      referralContext,
      expectedReferralSats: payout.quote.referrerSats,
      referralState,
    });
    if (referral.hasReferrer !== hasReferrer) throw new Error("BUY referral state is inconsistent");
    if (payout.quote.referrerSats > 0 !== Number.isInteger(payload.referrerOutputIndex))
      throw new Error("BUY referrer output index does not match referral payout");
    if (
      !Array.isArray(payload.nodeFeeOutputIndexes) ||
      payload.nodeFeeOutputIndexes.length < 1 ||
      new Set(payload.nodeFeeOutputIndexes).size !== payload.nodeFeeOutputIndexes.length
    )
      throw new Error("BUY node fee output indexes are missing or duplicated");
    const settlementRoles = [
      ...resolved.flatMap(({ anchor }, inputIndex) => [
        { role: `seller-${inputIndex}`, index: anchor.sellerOutputIndex },
        {
          role: `anchor-refund-${inputIndex}`,
          index: anchor.anchorRefundOutputIndex,
        },
      ]),
      ...(payout.quote.referrerSats > 0 ? [{ role: "referrer", index: payload.referrerOutputIndex }] : []),
      ...(!hasReferrer ? [{ role: "no-referrer", index: payload.noReferrerOutputIndex }] : []),
      ...payload.nodeFeeOutputIndexes.map((index, groupIndex) => ({
        role: `node-fee-${groupIndex}`,
        index,
      })),
    ];
    const outputIndexByRole = new Map();
    for (const { role, index } of settlementRoles) {
      const existingRole = outputIndexByRole.get(index);
      if (existingRole) throw new Error(`BUY ${role} output index duplicates ${existingRole} output index`);
      outputIndexByRole.set(index, role);
    }
    const expectedBuyerIndexes = [
      ...resolved.map(({ anchor }) => anchor.sellerOutputIndex),
      ...(payout.quote.referrerSats > 0 ? [payload.referrerOutputIndex] : []),
      ...(!hasReferrer && Number.isInteger(payload.noReferrerOutputIndex) ? [payload.noReferrerOutputIndex] : []),
      ...payload.nodeFeeOutputIndexes,
      payload.fixedNodeFeeOutputIndex,
    ];
    const canonicalBuyerIndexes = [...new Set(expectedBuyerIndexes)];
    if (payload.fixedNodeFeeOutputIndex !== payload.nodeFeeOutputIndexes[0])
      throw new Error("BUY fixed fee must merge into the first node fee output");
    if (!same(payload.buyerPaidOutputIndexes, canonicalBuyerIndexes))
      throw new Error("BUY payer output index list is invalid");
    if (!hasReferrer && !Number.isInteger(payload.noReferrerOutputIndex))
      throw new Error("BUY no-referrer payout output index is missing");
    if (hasReferrer && payload.noReferrerOutputIndex !== undefined && payload.noReferrerOutputIndex !== null)
      throw new Error("BUY with a referrer must not include a no-referrer payout");
    if (
      settlementRoles.some(({ index }) => !Number.isInteger(index) || index < 0 || index >= (tx.outputs?.length ?? 0))
    )
      throw new Error("BUY settlement output index is missing");
    const expectedNodeByOutput = new Map();
    const nodeOutputByGroup = new Map();
    for (const { anchor, listing, lot, inputIndex } of resolved) {
      const seller = payout.sellerSatsByLot[inputIndex];
      const sellerOutput = tx.outputs[anchor.sellerOutputIndex];
      if (BigInt(sellerOutput.sats) !== seller) throw new Error(`BUY seller payout ${inputIndex} is incorrect`);
      if (lot.anchorScriptHex && sellerOutput.scriptHex !== lot.anchorScriptHex)
        throw new Error(`BUY seller payout ${inputIndex} script mismatch`);
      const refund = tx.outputs[anchor.anchorRefundOutputIndex];
      if (
        BigInt(refund.sats) !== ANCHOR_REFUND_SATS_PER_SHARE ||
        (lot.anchorScriptHex && refund.scriptHex !== lot.anchorScriptHex)
      )
        throw new Error(`BUY anchor refund ${inputIndex} mismatch`);
      const nodeOutputIndex = anchor.nodeFeeOutputIndex;
      if (!Number.isInteger(nodeOutputIndex) || !payload.nodeFeeOutputIndexes.includes(nodeOutputIndex))
        throw new Error(`BUY node fee output for lot ${inputIndex} is missing`);
      const script = String(listing.nodePayoutScriptHex ?? "").toLowerCase();
      const previousOutput = nodeOutputByGroup.get(script);
      if (previousOutput !== undefined && previousOutput !== nodeOutputIndex)
        throw new Error("BUY must merge each listing node fee into one output");
      nodeOutputByGroup.set(script, nodeOutputIndex);
      const prior = expectedNodeByOutput.get(nodeOutputIndex);
      if (prior && prior.nodeGroup !== script)
        throw new Error("BUY merges different listing nodes into one fee output");
      expectedNodeByOutput.set(nodeOutputIndex, { nodeGroup: script });
    }
    for (const [index, { nodeGroup }] of expectedNodeByOutput) {
      const groupIndex = nodeGroupKeys.indexOf(nodeGroup);
      const nodeAmount = payout.nodeSatsByGroup[groupIndex];
      const mergedFixed = index === payload.fixedNodeFeeOutputIndex ? BUYER_FIXED_FEE_SATS : 0n;
      const mergedAmount = nodeAmount + mergedFixed;
      if (BigInt(tx.outputs[index].sats) !== mergedAmount) throw new Error("BUY merged node fee is incorrect");
      const expectedScript = resolved.find(({ anchor }) => anchor.nodeFeeOutputIndex === index)?.listing
        .nodePayoutScriptHex;
      if (!expectedScript || tx.outputs[index].scriptHex?.toLowerCase() !== expectedScript.toLowerCase())
        throw new Error("BUY node fee script mismatch");
    }
    if (!hasReferrer) {
      const expected = BigInt(payout.quote.noReferrerSats),
        output = tx.outputs[payload.noReferrerOutputIndex];
      if (
        !output ||
        BigInt(output.sats) !== expected ||
        output.scriptHex?.toLowerCase() !== config.market.no_referrer_payout_script.toLowerCase()
      )
        throw new Error("BUY designated no-referrer payout is incorrect");
    }
    if (expectedNodeByOutput.size !== payload.nodeFeeOutputIndexes.length)
      throw new Error("BUY includes an unused node fee output");
    const allNodeSats = [...expectedNodeByOutput.keys()].reduce(
      (sum, index) => sum + BigInt(tx.outputs[index].sats),
      0n,
    );
    return {
      valid: true,
      // The replay ledger stores the JSON-safe satoshi number only after exact BigInt accumulation.
      buyerPaidSats: safeBuyerPaidSatsNumber(buyerPaidSats),
      lotCount: resolved.length,
      nodeFeeSats: Number(allNodeSats),
      bindReferrerPk: referral.bindReferrerPk,
      payerScriptHex: referral.payerScriptHex,
    };
  } catch (error) {
    if (error instanceof ReplayContextError) throw error;
    return {
      valid: false,
      reason: error.message,
      buyerPaidSats: safeBuyerPaidSatsNumber(buyerPaidSats),
    };
  }
}

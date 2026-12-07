import { compareCodePoints } from "../encoding/canonical-order.mjs";
import { isTick, lotAmountSats } from "./price-ticks.mjs";
import {
  MAX_LISTING_BURN_BPS,
  MIN_BUY_TOTAL_SATS,
  GENESIS_RULE_VERSION,
  MAX_BUY_LOTS,
  MARKET_BPS_DENOMINATOR,
  minLotPriceSatsForRuleVersion,
} from "../params/consensus.mjs";

const bps = (amount, rate) => (BigInt(amount) * BigInt(rate)) / MARKET_BPS_DENOMINATOR;

export function sumMarketLotPriceSats(lots) {
  return lots.reduce((grossSats, lot) => grossSats + BigInt(lot.priceSats), 0n);
}

// 08f: discount-based burn. Each division floors; the 50% cap is applied after converting the discount to bps.
// The floor order is consensus-defined and is shared by LIST validation, wallet quotes and price views.
export function listingBurnBps(unitPrice, currentPrice) {
  if (unitPrice >= currentPrice) return 0n;
  const discount = BigInt(currentPrice) - BigInt(unitPrice);
  const calculatedBps = (discount * MARKET_BPS_DENOMINATOR) / BigInt(currentPrice);
  const maximumBps = BigInt(MAX_LISTING_BURN_BPS);
  return calculatedBps < maximumBps ? calculatedBps : maximumBps;
}

// `ruleVersion` is the version active at the LIST's height; the replay passes it. Wallet quotes and payload builders
// omit it and get the genesis version, the only version while MAX_SUPPORTED_RULE_VERSION is 1.
export function quoteCurrentPriceListingBurn({ currentPrice, lots, ruleVersion = GENESIS_RULE_VERSION }) {
  if (!isTick(currentPrice)) throw new RangeError("current price must be a valid tick");
  if (!Array.isArray(lots) || lots.length < 1) throw new RangeError("LIST must contain at least one lot");
  const minimumLotPrice = minLotPriceSatsForRuleVersion(ruleVersion);
  const burnsAtomic = [];
  const buyerLotValuesAtomic = [];
  let totalBurn = 0n,
    totalLotValue = 0n;
  for (const [index, lot] of lots.entries()) {
    const value = BigInt(lot.valueAtomic);
    // Unit prices are bounded consensus tick labels below 2^53 and are exactly represented.
    const unitPrice = Number(lot.unitPriceSats);
    if (value <= 0n) throw new RangeError(`lot ${index} valueAtomic must be positive`);
    if (!isTick(unitPrice)) throw new RangeError(`lot ${index} unit price is not on a tick`);
    const calculatedGross = lotAmountSats(unitPrice, value);
    if (lot.priceSats !== undefined && BigInt(lot.priceSats) !== calculatedGross)
      throw new RangeError(`lot ${index} gross price does not match rounded unit price`);
    if (calculatedGross < minimumLotPrice) throw new RangeError(`lot ${index} is below the minimum lot price`);
    const burnBps = listingBurnBps(unitPrice, currentPrice);
    // bigint-division: value, burnBps and MARKET_BPS_DENOMINATOR are BigInt; the quotient floors.
    const burn = (value * burnBps) / MARKET_BPS_DENOMINATOR;
    burnsAtomic.push(burn.toString());
    buyerLotValuesAtomic.push(value.toString());
    totalBurn += burn;
    totalLotValue += value;
  }
  return {
    currentPrice,
    burnsAtomic,
    sellerBurnAtomic: totalBurn.toString(),
    totalBurnAtomic: totalBurn.toString(),
    buyerLotValuesAtomic,
    vPubOutAtomic: (totalLotValue + totalBurn).toString(),
    circulatingValueAtomic: totalLotValue.toString(),
  };
}

// The one minimum-buy rule: used by BUY validation and by price evaluation (A7 Q2) to decide which trades count.
export function meetsMinimumBuyTotal(grossSats, minBuyTotalSats = MIN_BUY_TOTAL_SATS) {
  let gross, minimum;
  try {
    gross = BigInt(grossSats);
    minimum = BigInt(minBuyTotalSats);
  } catch {
    throw new TypeError("BUY total and minimum must be integer satoshi amounts");
  }
  if (gross < 0n || minimum < 0n) throw new RangeError("BUY total and minimum must be non-negative");
  return gross >= minimum;
}

export function validateMinimumBuyTotal(grossSats, minBuyTotalSats = MIN_BUY_TOTAL_SATS) {
  if (!meetsMinimumBuyTotal(grossSats, minBuyTotalSats)) throw new RangeError("buy_below_minimum_total");
  return true;
}

function assertAmount(value, name) {
  let amount;
  try {
    amount = BigInt(value);
  } catch {
    throw new RangeError(`${name} must be a non-negative integer`);
  }
  if (amount < 0n) throw new RangeError(`${name} must be a non-negative integer`);
  return amount;
}

// V2 (audit 2026-10-31): the one split of a lot's gross price. Referral and node shares each round down in sats;
// the seller of that lot receives everything else. Every BUY form (single, multi-lot, quote, presign) sums these.
export function splitLotGross(lotGrossSats, rules) {
  const gross = assertAmount(lotGrossSats, "lot grossSats");
  const referralShareSats = bps(gross, rules.referrerFeeBps);
  const nodeShareSats = bps(gross, rules.nodeFeeBps);
  return { grossSats: gross, sellerSats: gross - referralShareSats - nodeShareSats, referralShareSats, nodeShareSats };
}

function lotGrossList({ grossSats, k, lotGrossSats }) {
  if (lotGrossSats === undefined) {
    // A single lot's gross is the BUY gross; several lots must state each lot because shares round per lot.
    if (k !== 1) throw new RangeError("quoteMarketBuy needs lotGrossSats for a BUY of more than one lot");
    return [assertAmount(grossSats, "grossSats")];
  }
  if (!Array.isArray(lotGrossSats) || lotGrossSats.length !== k) {
    throw new RangeError("lotGrossSats must list one gross price per lot");
  }
  const lots = lotGrossSats.map((gross, index) => assertAmount(gross, `lotGrossSats[${index}]`));
  const total = lots.reduce((sum, gross) => sum + gross, 0n);
  if (grossSats !== undefined && assertAmount(grossSats, "grossSats") !== total) {
    throw new RangeError("grossSats must equal the sum of lotGrossSats");
  }
  return lots;
}

export function quoteMarketBuy({ grossSats, k, lotGrossSats, hasReferrer, rules }) {
  if (!Number.isInteger(k) || k < 1 || k > MAX_BUY_LOTS) throw new RangeError(`k must be in [1, ${MAX_BUY_LOTS}]`);
  const splits = lotGrossList({ grossSats, k, lotGrossSats }).map((gross) => splitLotGross(gross, rules));
  const sum = (field) => splits.reduce((total, split) => total + split[field], 0n);
  const referralShares = sum("referralShareSats");
  const requestedReferral = hasReferrer ? referralShares : 0n;
  const designatedNoReferrer = !hasReferrer ? referralShares : 0n;
  // BUY node fees are direct BTC outputs chosen by the buyer; consensus validates the amount and script but
  // cannot prevent a payment after broadcast. Wallet node selection must avoid DEVIANT nodes per spec R6b/M7.
  const mergedReferralDust =
    hasReferrer && requestedReferral > 0n && requestedReferral < BigInt(rules.dustThresholdSats)
      ? requestedReferral
      : 0n;
  const referrer = requestedReferral === 0n || mergedReferralDust > 0n ? 0n : requestedReferral;
  const noReferrer = designatedNoReferrer;
  const node = sum("nodeShareSats") + mergedReferralDust;
  const seller = sum("sellerSats");
  const sellerSats = Number(seller);
  const referrerSats = Number(referrer);
  const noReferrerSats = Number(noReferrer);
  const nodeSats = Number(node);
  const mergedReferralDustSats = Number(mergedReferralDust);
  // The snapshot may carry the fee as a bigint constant or a config number; the quote reports sats as numbers.
  const fixedNodeFeeSats = Number(assertAmount(rules.fixedNodeFeeSats, "fixedNodeFeeSats"));
  const anchorRefunds = Array(k).fill(Number(rules.anchorRefundSats));
  const outputs = [
    { role: "seller", sats: sellerSats },
    ...anchorRefunds.map((sats, index) => ({
      role: "anchor_refund",
      index,
      sats,
    })),
    ...(referrerSats ? [{ role: "referrer", sats: referrerSats }] : []),
    ...(noReferrerSats ? [{ role: "no_referrer", sats: noReferrerSats }] : []),
    { role: "node_fee", sats: nodeSats },
    { role: "node_fixed_fee", sats: fixedNodeFeeSats },
  ];
  return {
    sellerSats,
    referrerSats,
    noReferrerSats,
    nodeSats,
    fixedNodeFeeSats,
    anchorRefunds,
    mergedReferralDustSats,
    rulesVersion: rules.version,
    outputs,
  };
}

// Per-lot seller payouts and per-node fee outputs from the same per-lot split. nodeGroupIndexByLot[i] names the node
// fee output lot i pays into; groups are numbered in order of first appearance, so group 0 is lot 0's node. Merged
// referral dust goes to group 0.
export function allocateMarketBuyPayouts({ grossSats, sellerGrossSats, nodeGroupIndexByLot, hasReferrer, rules }) {
  const quote = quoteMarketBuy({
    grossSats,
    k: sellerGrossSats.length,
    lotGrossSats: sellerGrossSats,
    hasReferrer,
    rules,
  });
  if (!Array.isArray(nodeGroupIndexByLot) || nodeGroupIndexByLot.length !== sellerGrossSats.length) {
    throw new RangeError("nodeGroupIndexByLot must name one node group per lot");
  }
  const splits = sellerGrossSats.map((gross) => splitLotGross(gross, rules));
  const nodeSatsByGroup = [];
  nodeGroupIndexByLot.forEach((groupIndex, lotIndex) => {
    // A lot either joins an earlier group or opens the next one, so groups 0..n-1 all exist and are in lot order.
    if (!Number.isInteger(groupIndex) || groupIndex < 0 || groupIndex > nodeSatsByGroup.length) {
      throw new RangeError("node groups must be numbered by first appearance");
    }
    if (groupIndex === nodeSatsByGroup.length) nodeSatsByGroup.push(0n);
    nodeSatsByGroup[groupIndex] += splits[lotIndex].nodeShareSats;
  });
  nodeSatsByGroup[0] += BigInt(quote.mergedReferralDustSats);
  return { quote, sellerSatsByLot: splits.map((split) => split.sellerSats), nodeSatsByGroup };
}

export function validateMarketBuy(expected, actualOutputs, context) {
  let quote;
  try {
    quote = quoteMarketBuy(context);
  } catch (error) {
    return { ok: false, reason: error.message };
  }
  if (!Array.isArray(actualOutputs)) return { ok: false, reason: "outputs must be an array" };
  const normalize = (rows) =>
    rows
      .map(({ role, index = -1, sats }) => ({ role, index, sats }))
      .sort((a, b) => compareCodePoints(a.role, b.role) || a.index - b.index);
  const actual = normalize(actualOutputs);
  const wanted = normalize(quote.outputs);
  if (actual.length !== wanted.length)
    return {
      ok: false,
      reason: "market outputs are missing, extra, or duplicated",
    };
  for (let i = 0; i < wanted.length; i++) {
    const got = actual[i],
      want = wanted[i];
    if (got.role !== want.role || got.index !== want.index || BigInt(got.sats) !== BigInt(want.sats))
      return {
        ok: false,
        reason: `market output mismatch at ${want.role}${want.index >= 0 ? ` ${want.index}` : ""}`,
      };
  }
  if (expected && expected.rulesVersion !== quote.rulesVersion)
    return { ok: false, reason: "listing rule version mismatch" };
  return { ok: true, quote };
}

export function extractBuyerPayerInput(inputs, listingAnchorOutpoints) {
  const anchors = new Set(listingAnchorOutpoints.map((x) => `${x.txid.toLowerCase()}:${x.vout}`));
  const input = inputs.find((x) => !anchors.has(`${x.txid.toLowerCase()}:${x.vout}`));
  return input ? { ...input } : null;
}

export function validateMarketReferralBinding({ payerAddress, referrerId, previouslyBoundReferrer }) {
  if (!payerAddress) return { ok: false, reason: "buyer payer address is required" };
  if (previouslyBoundReferrer !== undefined && previouslyBoundReferrer !== referrerId)
    return {
      ok: false,
      reason: "buyer payer address is already bound to a different referrer or no-referrer choice",
    };
  return {
    ok: true,
    bind: previouslyBoundReferrer === undefined && referrerId !== null,
    payerAddress,
    referrerId,
  };
}

// A BUY pays a referrer only once it is eligible (has minted) and has registered a payout script at CLAIM.
export function findEligibleReferrer(referrers, referrerPk) {
  const referrer = referrers instanceof Map ? referrers.get(String(referrerPk)) : referrers?.[String(referrerPk)];
  return referrer?.eligible === true && typeof referrer.payoutScriptHex === "string" ? referrer : null;
}

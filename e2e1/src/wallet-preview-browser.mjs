// Browser entry for fee previews and the wallet helpers they share with wallet-api: pure functions only (no Buffer,
// no proof libraries, no Node modules). wallet-api re-exports everything here, so each rule has one implementation.
import { referralBindingKeyForScriptHex } from "../../packages/zsat-core/src/state/buy-proof-view.mjs";
import {
  ATOMIC_PER_SHARE,
  MINT_REFERRAL_MODES,
  mintEconomicsFor,
  mintReferralSats,
  MIN_MINT_SHARES_PER_TX,
  BN254_SCALAR_MODULUS,
  MAX_BUY_LOTS,
  MAX_LIST_LOTS,
  MAX_VOUCHERS_PER_BUY,
  FULL_PRIVACY_LIST_ENABLED,
  FULL_PRIVACY_LIST_COVERS_ANCHORS,
  ANCHOR_REFUND_SATS_PER_SHARE,
  VOUCHER_PRICE_SATS,
  REFERRER_REGISTRATION_GRACE_BLOCKS,
  NETWORK_MARKET_PARAMETERS,
  assertSupportedNetwork,
  requiredVouchers,
  requiredFullPrivateListVouchers,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { assertMainnetLaunchParameters } from "../../packages/zsat-core/src/params/mainnet-launch-guard.mjs";
import { decodeReferralCode } from "../../packages/zsat-core/src/encoding/address.mjs";
import { feeSatsForVsize } from "../../packages/zsat-core/src/rules/fee-rate.mjs";
import {
  findEligibleReferrer,
  quoteCurrentPriceListingBurn,
  quoteMarketBuy,
} from "../../packages/zsat-core/src/rules/market-policy.mjs";
import { isWithinReferrerRegistrationGrace } from "../../packages/zsat-core/src/rules/referral-grace.mjs";
import { isSelfReferral } from "../../packages/zsat-core/src/rules/referral-self.mjs";
import {
  assertStatusViewMatchesProtocol,
  protocolDestinations,
  requireProtocolDestination,
} from "../../packages/zsat-core/src/rules/protocol-destinations.mjs";
import { isTick, lotAmountSats } from "./price-ticks.mjs";
import { getMintAtomicStageQuote } from "./mint-pricing.mjs";
import { walletNetworkSetting } from "../wallet-api/wallet-network.mjs";

// Wallet-only safety margin for transactions that may confirm later than their first eligible block.
export const REFERRER_GRACE_WALLET_MARGIN_BLOCKS = 6;

export const fromHex = (value, label) => {
  if (typeof value !== "string" || value.length % 2 || !/^(?:[0-9a-f]{2})*$/i.test(value)) {
    throw new TypeError(`${label} must be even-length hex`);
  }
  return Uint8Array.from(value.match(/.{2}/g)?.map((byte) => Number.parseInt(byte, 16)) ?? []);
};
export const amount = (value, label) => {
  let result;
  try {
    result = BigInt(value);
  } catch {
    throw new TypeError(`${label} must be an integer number of satoshis`);
  }
  if (result < 0n || result > 0xffffffffffffffffn) throw new RangeError(`${label} must fit u64`);
  return result;
};
export const fieldElement = (value, label) => {
  let result;
  try {
    result = BigInt(value);
  } catch {
    throw new TypeError(`${label} must be a canonical field element`);
  }
  if (result < 0n || result >= BN254_SCALAR_MODULUS) {
    throw new RangeError(`${label} must be a canonical field element`);
  }
  return result;
};

// W4: every builder starts here. The status view must agree with the built-in protocol values (field-by-field
// STATUS_VIEW_MISMATCH otherwise); destinations are then taken from the protocol table, never from the view.
export function checkedProtocol(statusView) {
  const network = walletNetworkSetting();
  assertMainnetLaunchParameters(statusView?.config);
  assertStatusViewMatchesProtocol(statusView, network);
  return {
    network,
    destinations: protocolDestinations(network),
    require: (field) => requireProtocolDestination(network, field),
  };
}

// The referrer entry a status view holds for ownerPk; status views carry referrers as a Map or a plain object.
export function statusViewReferrer(statusView, ownerPk) {
  const referrers = statusView.referrers;
  return referrers instanceof Map ? referrers.get(String(ownerPk)) : referrers?.[String(ownerPk)];
}

// JSON with sorted keys, so the same entry reads the same from every node whatever its field order.
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(typeof value === "bigint" ? value.toString() : (value ?? null));
}

/**
 * The status-view facts a "btc-10pct" MINT's referrer output is built from (review 23 M-1): the payer's binding key,
 * the referrer it is bound to, and the entries of that referrer and of the one the referral code names. One canonical
 * string, so the views of several nodes and the builder's own view compare exactly.
 */
export function mintReferralFacts(statusView, { payerScriptHex, referrerPk = null }) {
  const payerBindingKey = referralBindingKeyFromScriptHex(payerScriptHex);
  const bindings = statusView?.referralBindings;
  const bound = (bindings instanceof Map ? bindings.get(payerBindingKey) : bindings?.[payerBindingKey]) ?? null;
  const named = (ownerPk) => ownerPk !== null && ownerPk !== undefined && BigInt(ownerPk) !== 0n;
  const owners = [...new Set([bound, referrerPk].filter(named).map(String))].sort();
  return canonicalJson({
    payerBindingKey,
    boundReferrerPk: bound === null ? null : String(bound),
    referrers: owners.map((ownerPk) => [ownerPk, statusViewReferrer(statusView, ownerPk) ?? null]),
  });
}

export function minimumStakeAtomicForStatus(statusView) {
  const network = statusView?.network ?? statusView?.config?.protocol?.network;
  assertSupportedNetwork(network);
  const parameters = NETWORK_MARKET_PARAMETERS[network];
  return BigInt(parameters.minimumStakeAtomic);
}

// BUY referral binding uses the payer script's SHA-256 bytes; the one definition lives in core buy-proof-view.
export function referralBindingKeyFromScriptHex(payerScriptHex) {
  fromHex(payerScriptHex, "payer script");
  return referralBindingKeyForScriptHex(String(payerScriptHex).toLowerCase());
}

export function resolveReferral({ statusView, payerScriptHex, referralCode, buyerPk }) {
  const hasReferralCode = Boolean(referralCode) && String(referralCode) !== "0";
  const decodedReferral = hasReferralCode ? decodeReferralCode(referralCode, walletNetworkSetting()) : null;
  const referrerPk = decodedReferral?.ownerPk ?? null;
  const normalizedBuyerPk =
    buyerPk === undefined || buyerPk === null ? null : fieldElement(buyerPk, "buyerPk").toString();
  const bindings = statusView.referralBindings;
  const payerBindingKey = referralBindingKeyFromScriptHex(payerScriptHex);
  const bound = bindings instanceof Map ? bindings.get(payerBindingKey) : bindings?.[payerBindingKey];
  if (bound !== undefined && bound !== null) {
    const registered = findEligibleReferrer(statusView.referrers, bound);
    const selfReferral =
      registered !== null &&
      isSelfReferral({
        referrerPk: bound,
        buyerPk: normalizedBuyerPk,
        payerBindingKey,
        payerScriptHex,
        referrer: registered,
      });
    if (referralCode === "0") {
      if (!registered || selfReferral) return null;
      const registrationHeight = registered?.registrationHeight;
      const currentHeight = statusView.height;
      if (!Number.isInteger(registrationHeight))
        throw new Error("BUY no-referrer form requires the referrer registration height in statusView");
      if (!Number.isInteger(currentHeight))
        throw new Error("BUY no-referrer form requires the chain height in statusView");
      const earliestInclusionHeight = nextBuyInclusionHeight(currentHeight);
      if (
        !isWithinReferrerRegistrationGrace(
          registrationHeight,
          earliestInclusionHeight + REFERRER_GRACE_WALLET_MARGIN_BLOCKS,
        )
      ) {
        const gracePeriod = `${REFERRER_REGISTRATION_GRACE_BLOCKS}-block registration grace period`;
        const margin = `${REFERRER_GRACE_WALLET_MARGIN_BLOCKS}-block wallet safety margin`;
        throw new Error(
          `BUY no-referrer form is unsafe within the ${margin} of the ${gracePeriod}; include the referrer`,
        );
      }
      return null;
    }
    if (referrerPk && String(referrerPk) !== String(bound))
      throw new Error("referrer code differs from the payer binding in statusView");
    // A SELF bound referrer counts as unavailable (08c1): the no-referrer form is valid, naming the referrer is not.
    if (selfReferral) {
      if (referrerPk) throw new Error("self-referral is not allowed");
      return null;
    }
    // A bound referrer that has not yet registered a payout script at CLAIM is paid nothing; the BUY uses the
    // no-referrer payout and keeps the binding (audit H1, 08a1).
    if (!registered) return null;
    return {
      ownerPk: String(bound),
      scriptHex: registered.payoutScriptHex.toLowerCase(),
    };
  }
  if (!referrerPk) return null;
  const item = statusViewReferrer(statusView, referrerPk);
  if (!item?.eligible || !item.payoutScriptHex) throw new Error("referrer code is not eligible in statusView");
  if (
    isSelfReferral({
      referrerPk,
      buyerPk: normalizedBuyerPk,
      payerBindingKey,
      payerScriptHex,
      referrer: item,
    })
  )
    throw new Error("self-referral is not allowed");
  return {
    ownerPk: String(referrerPk),
    scriptHex: item.payoutScriptHex.toLowerCase(),
  };
}
// A transaction assembled at the current tip can first confirm in the next block.
function nextBuyInclusionHeight(chainTipHeight) {
  return chainTipHeight + 1;
}

export const asSafeInt = (value, label) => {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${label} must be a non-negative safe integer`);
  return value;
};

// LIST reserves this many extra vbytes of fee because its carrier script is fixed only after the proof binds the
// payload; a full-privacy LIST covers the same reserve with vouchers.
export const LIST_FEE_MARGIN_VSIZE = 32;

export function listVoucherCount(estimatedVsize, feeRateSatVb) {
  return requiredVouchers(estimatedVsize + LIST_FEE_MARGIN_VSIZE, feeRateSatVb);
}

export function feeSatsNumberForVsize(feeRateSatVb, estimatedVsize) {
  const feeSats = feeSatsForVsize(feeRateSatVb, estimatedVsize);
  if (feeSats > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError("network fee exceeds the safe integer output range");
  }
  return Number(feeSats);
}

/** Preview protocol and network fees without constructing a transaction. Current price,
 * referral binding and payout scripts are read only from statusView. */
// Before a node quote exists: the voucher count the node would charge for this estimated size and rate, from the
// same functions the node's /relay/quote uses. The build still requires the quote (RELAY_QUOTE_REQUIRED there).
function estimateRelayedVouchers({ operation, rate, vsize, lots }) {
  let vouchers;
  if (operation === "TRANSFER") {
    vouchers = requiredVouchers(vsize, rate);
  } else {
    if (!Array.isArray(lots) || lots.length < 1 || lots.length > MAX_LIST_LOTS) {
      throw new RangeError(`LIST must contain 1 to ${MAX_LIST_LOTS} lots`);
    }
    vouchers = requiredFullPrivateListVouchers(vsize, rate, lots.length);
  }
  if (vouchers > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError("required voucher count exceeds the safe range");
  return {
    operation,
    networkFeeSats: feeSatsNumberForVsize(rate, vsize),
    requiredVouchers: Number(vouchers),
    requiredVouchersEstimated: true,
    relayQuoteRequired: true,
    ...(operation === "LIST"
      ? {
          nodeFundedAnchorSats: Number(BigInt(lots.length) * ANCHOR_REFUND_SATS_PER_SHARE),
        }
      : {}),
    downgraded: false,
  };
}

export function previewFees({
  operation,
  feeRateSatVb,
  estimatedVsize,
  statusView,
  lots = [],
  payerScriptHex,
  buyerPk,
  referralCode,
  requestedShares = 1,
  voucherCount = 5,
  privacyMode = "semi_private",
  availableCredits = 0,
  relayQuote = null,
}) {
  let rate = feeRateSatVb;
  if (typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0)
    throw new RangeError("feeRateSatVb must be positive");
  let vsize = asSafeInt(estimatedVsize, "estimatedVsize");
  let networkFeeSats;
  if (privacyMode === "full_private" && (operation === "TRANSFER" || operation === "LIST") && !relayQuote) {
    return estimateRelayedVouchers({ operation, rate, vsize, lots });
  }
  if (privacyMode === "full_private" && (operation === "TRANSFER" || operation === "LIST")) {
    if (
      relayQuote.operation !== operation ||
      !Number.isSafeInteger(relayQuote.totalVsize) ||
      relayQuote.totalVsize < 1 ||
      relayQuote.totalVsize !== relayQuote.commit?.vsize + relayQuote.reveal?.vsize ||
      typeof relayQuote.feeRateSatPerVb !== "string"
    ) {
      throw new TypeError("relay quote is malformed or belongs to another operation");
    }
    rate = Number(relayQuote.feeRateSatPerVb);
    if (!Number.isFinite(rate) || rate <= 0) throw new TypeError("relay quote fee rate is invalid");
    vsize = relayQuote.totalVsize;
    const phaseFees = BigInt(relayQuote.commit?.feeSats) + BigInt(relayQuote.reveal?.feeSats);
    if (
      BigInt(relayQuote.commit?.feeSats) !== feeSatsForVsize(relayQuote.feeRateSatPerVb, relayQuote.commit?.vsize) ||
      BigInt(relayQuote.reveal?.feeSats) !== feeSatsForVsize(relayQuote.feeRateSatPerVb, relayQuote.reveal?.vsize)
    ) {
      throw new TypeError("relay quote phase fees do not match their vsize and rate");
    }
    networkFeeSats = Number(phaseFees);
    if (!Number.isSafeInteger(networkFeeSats)) throw new RangeError("relay quote network fee exceeds the safe range");
  } else {
    networkFeeSats = feeSatsNumberForVsize(rate, vsize);
  }
  // LIST counts its fee reserve the same way prepareList does, so the preview and the build agree.
  let voucherCountBigInt = 0n;
  if (operation === "TRANSFER") voucherCountBigInt = requiredVouchers(vsize, rate);
  if (operation === "LIST" && privacyMode === "full_private" && FULL_PRIVACY_LIST_ENABLED) {
    if (!Array.isArray(lots) || lots.length < 1 || lots.length > MAX_LIST_LOTS) {
      throw new RangeError(`LIST must contain 1 to ${MAX_LIST_LOTS} lots`);
    }
    voucherCountBigInt = requiredFullPrivateListVouchers(vsize, rate, lots.length);
  }
  if (voucherCountBigInt > BigInt(Number.MAX_SAFE_INTEGER))
    throw new RangeError("required voucher count exceeds the safe wallet range");
  const feeVoucherCount = Number(voucherCountBigInt);
  if (operation === "TRANSFER") {
    if (privacyMode !== "full_private") return { operation, networkFeeSats, requiredVouchers: feeVoucherCount };
    if (!Number.isSafeInteger(availableCredits) || availableCredits < 0) {
      throw new RangeError("availableCredits must be a nonnegative safe integer");
    }
    if (BigInt(availableCredits) < voucherCountBigInt) {
      const error = new RangeError("VOUCHERS_INSUFFICIENT");
      error.code = "VOUCHERS_INSUFFICIENT";
      throw error;
    }
    if (String(relayQuote.requiredVouchers) !== voucherCountBigInt.toString()) {
      throw new TypeError("TRANSFER relay quote voucher count is inconsistent");
    }
    return {
      operation,
      networkFeeSats,
      requiredVouchers: feeVoucherCount,
      nodeFeeSats: networkFeeSats,
      downgraded: false,
    };
  }
  if (operation === "CLAIM")
    return {
      operation,
      networkFeeSats,
      sellerFeeSats: 0,
      referrerFeeSats: 0,
      nodeFeeSats: 0,
      fixedFeeSats: 0,
      burnAtomic: "0",
      anchorSats: "0",
    };
  if (operation === "VOUCHER_BUY") {
    if (!Number.isSafeInteger(voucherCount) || voucherCount < 1 || voucherCount > MAX_VOUCHERS_PER_BUY) {
      throw new RangeError(`VOUCHER_BUY voucherCount must be between 1 and ${MAX_VOUCHERS_PER_BUY}`);
    }
    const destinations = checkedProtocol(statusView);
    return {
      operation,
      networkFeeSats,
      voucherCount,
      voucherPaymentSats: (BigInt(voucherCount) * VOUCHER_PRICE_SATS).toString(),
      voucherPayoutScriptHex: destinations.require("voucherPayoutScriptHex"),
      voucherHotPayoutScriptHex: destinations.require("voucherHotPayoutScriptHex"),
    };
  }
  if (operation === "MINT") {
    const mint = statusView?.config?.mint;
    if (!mint || !Number.isSafeInteger(requestedShares) || requestedShares < MIN_MINT_SHARES_PER_TX)
      throw new TypeError("MINT requires configured mint terms and a positive requestedShares");
    // A share is 10,000 ZSAT under "btc-10pct" and 9,000 under the original rule (mintEconomicsFor).
    const economics = mintEconomicsFor(statusView.config);
    const btcReferral = economics.mode === MINT_REFERRAL_MODES.BTC_10PCT;
    const atomicPerShare = btcReferral ? economics.atomicPerShare : ATOMIC_PER_SHARE;
    const pricing = btcReferral ? { ...mint, zsat_atomic_per_share: atomicPerShare } : mint;
    const mintPosition = statusView?.mint?.mintSoldAtomic;
    const legacyShares = statusView?.mint?.mintedShares ?? statusView?.mint?.soldShares ?? 0;
    const mintSoldAtomic = mintPosition === undefined ? BigInt(legacyShares) * atomicPerShare : BigInt(mintPosition);
    // bigint-division: mintedShares is the floored compatibility display value.
    const mintedShares = Number(mintSoldAtomic / atomicPerShare);
    const requestedMintAtomic = BigInt(requestedShares) * atomicPerShare;
    const stageQuote = mint.stage_unit_prices
      ? getMintAtomicStageQuote(requestedMintAtomic, mintSoldAtomic, pricing)
      : null;
    const price = stageQuote?.currentPaymentSats ?? BigInt(requestedShares) * BigInt(mint.sats_per_share);
    const voucherSats = BigInt(mint.voucher_count_per_mint) * BigInt(mint.voucher_price_sats);
    const buffered = stageQuote?.nextStagePaymentSats ?? price;
    const crossStageSharesBigInt = stageQuote?.crossingAtomic ?? 0n;
    const crossStageWholeShares = crossStageSharesBigInt / atomicPerShare;
    const hasCrossStageFraction = crossStageSharesBigInt % atomicPerShare !== 0n;
    return {
      operation,
      networkFeeSats,
      requestedShares,
      mintedShares,
      treasuryPaymentSats: price.toString(),
      nextStageBufferedTreasuryPaymentSats: buffered.toString(),
      voucherPayoutSats: voucherSats.toString(),
      voucherPayoutScriptHex: checkedProtocol(statusView).require("voucherPayoutScriptHex"),
      referralMode: economics.mode,
      // "btc-10pct": of the payment P, r goes to a payable referrer and P - r to the treasury (the treasury takes P
      // when there is none); both amounts per payment choice.
      ...(btcReferral
        ? {
            referralSatsIfReferred: mintReferralSats(price).effectiveReferralSats.toString(),
            nextStageBufferedReferralSatsIfReferred: mintReferralSats(buffered).effectiveReferralSats.toString(),
          }
        : {}),
      ...(crossStageSharesBigInt > 0n
        ? {
            stageNotice: `本笔跨段，后 ${crossStageWholeShares}${hasCrossStageFraction ? " 份及零头" : " 份"}按下一段价格`,
          }
        : {}),
    };
  }
  const market = statusView?.config?.market;
  if (!market) throw new TypeError("statusView.config.market is required");
  if (operation === "LIST") {
    if (privacyMode === "full_private" && (!Number.isSafeInteger(availableCredits) || availableCredits < 0))
      throw new RangeError("availableCredits must be a nonnegative safe integer");
    if (privacyMode === "full_private" && availableCredits < feeVoucherCount) {
      throw Object.assign(new RangeError("full-private LIST requires more vouchers than the wallet has"), {
        code: "VOUCHERS_INSUFFICIENT",
      });
    }
    const currentPrice = statusView?.market?.currentPrice;
    if (!Number.isSafeInteger(currentPrice)) throw new TypeError("current price is required from statusView.market");
    if (!Array.isArray(lots)) throw new TypeError("lots must be an array");
    if (!isTick(currentPrice)) throw new RangeError("status current price is not a valid tick");
    if (!Array.isArray(lots) || lots.length < 1 || lots.length > MAX_LIST_LOTS)
      throw new RangeError(`LIST must contain 1 to ${MAX_LIST_LOTS} lots`);
    // Input shape only, with the lot named in the error; the consensus quote applies the LIST rules.
    for (const [index, lot] of lots.entries()) {
      amount(lot.valueAtomic, `LIST lot ${index} valueAtomic`);
      if (!Number.isSafeInteger(lot.unitPriceSats)) throw new RangeError(`LIST lot ${index} unit price is invalid`);
    }
    const burnQuote = quoteCurrentPriceListingBurn({ currentPrice, lots });
    const fullPrivateDisabled = privacyMode === "full_private" && !FULL_PRIVACY_LIST_ENABLED;
    const requiredCredits = BigInt(feeVoucherCount);
    if (privacyMode === "full_private" && String(relayQuote.requiredVouchers) !== requiredCredits.toString()) {
      throw new TypeError("LIST relay quote voucher count is inconsistent");
    }
    const vouchersInvalid =
      privacyMode === "full_private" &&
      (!Number.isSafeInteger(availableCredits) || availableCredits < 0 || BigInt(availableCredits) < requiredCredits);
    if (privacyMode === "full_private" && (fullPrivateDisabled || vouchersInvalid)) {
      const error = new RangeError(fullPrivateDisabled ? "FULL_PRIVATE_LIST_DISABLED" : "VOUCHERS_INSUFFICIENT");
      error.code = fullPrivateDisabled ? "FULL_PRIVATE_LIST_DISABLED" : "VOUCHERS_INSUFFICIENT";
      throw error;
    }
    const anchorCount = FULL_PRIVACY_LIST_COVERS_ANCHORS && !fullPrivateDisabled ? BigInt(lots.length) : 0n;
    const nodeFundedAnchorSats = Number(anchorCount * ANCHOR_REFUND_SATS_PER_SHARE);
    return {
      operation,
      networkFeeSats,
      ...(privacyMode === "full_private"
        ? {
            requiredVouchers: feeVoucherCount,
            nodeFundedAnchorSats,
            downgraded: false,
          }
        : {}),
      sellerFeeSats: 0,
      referrerFeeSats: 0,
      nodeFeeSats: privacyMode === "full_private" ? networkFeeSats : 0,
      fixedFeeSats: 0,
      burnAtomic: burnQuote.sellerBurnAtomic,
      anchorSats: String(BigInt(market.anchor_refund_sats_per_share) * BigInt(lots.length)),
      currentPrice,
      vPubOutAtomic: burnQuote.vPubOutAtomic,
    };
  }
  if (operation === "BUY") {
    if (!Array.isArray(lots) || lots.length < 1 || lots.length > MAX_BUY_LOTS)
      throw new RangeError(`BUY must contain 1 to ${MAX_BUY_LOTS} selected lots`);
    const referrer = resolveReferral({
      statusView,
      payerScriptHex,
      referralCode,
      buyerPk,
    });
    const noReferrerScript = referrer ? null : checkedProtocol(statusView).require("noReferrerPayoutScriptHex");
    const grossSats = lots.reduce((sum, lot, index) => {
      if (!Number.isSafeInteger(lot.unitPriceSats) || lot.unitPriceSats <= 0)
        throw new RangeError(`BUY lot ${index} unitPriceSats is invalid`);
      return sum + lotAmountSats(lot.unitPriceSats, lot.valueAtomic);
    }, 0n);
    const quote = quoteMarketBuy({
      grossSats,
      k: lots.length,
      hasReferrer: Boolean(referrer),
      rules: {
        sellerPayoutBps: market.seller_payout_bps,
        referrerFeeBps: market.referrer_fee_bps,
        nodeFeeBps: market.node_fee_bps,
        fixedNodeFeeSats: market.buyer_fixed_fee_sats,
        anchorRefundSats: market.anchor_refund_sats_per_share,
        dustThresholdSats: market.dust_threshold_sats,
        version: market.rules_version ?? 1,
      },
    });
    const sellerFeeSats = quote.sellerSats;
    const referrerFeeSats = quote.referrerSats;
    const noReferrerSats = quote.noReferrerSats;
    const nodeFeeSats = quote.nodeSats;
    const mergedDust = quote.mergedReferralDustSats;
    const fixedFeeSats = Number(market.buyer_fixed_fee_sats);
    return {
      operation,
      grossSats: grossSats.toString(),
      networkFeeSats,
      sellerFeeSats,
      referrerFeeSats,
      nodeFeeSats,
      fixedFeeSats,
      anchorSats: String(BigInt(market.anchor_refund_sats_per_share) * BigInt(lots.length)),
      mergedReferralDustSats: mergedDust,
      noReferrerPayoutSats: noReferrerSats,
      noReferrerPayoutScriptHex: noReferrerSats ? noReferrerScript : null,
      referrerPk: referrer?.ownerPk ?? referrer?.referrerPk ?? null,
    };
  }
  if (operation === "CANCEL") {
    if (!Array.isArray(lots) || lots.length < 1 || lots.length > MAX_LIST_LOTS)
      throw new RangeError(`CANCEL must contain 1 to ${MAX_LIST_LOTS} lots`);
    return {
      operation,
      networkFeeSats,
      sellerFeeSats: 0,
      referrerFeeSats: 0,
      nodeFeeSats: 0,
      fixedFeeSats: 0,
      burnAtomic: "0",
      anchorSats: String(BigInt(market.anchor_refund_sats_per_share) * BigInt(lots.length)),
    };
  }
  throw new TypeError("operation must be CLAIM, LIST, BUY, or CANCEL");
}

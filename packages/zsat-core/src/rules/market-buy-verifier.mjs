import { validateMultiListingBuyPayment } from "./market-multi-buy-verifier.mjs";
import { isAllowedPayoutScriptHex } from "../encoding/script-validation.mjs";
import { MAX_BUY_LOTS } from "../params/consensus.mjs";
import { findEligibleReferrer } from "./market-policy.mjs";
import { acceptedReferrerPayoutScripts, validateBoundReferrerGrace } from "./referral-grace.mjs";
import { isSelfReferral } from "./referral-self.mjs";
export function validateReferralBinding({ payload, referralContext }) {
  const referrerPk = String(payload.referrerPk ?? "0");
  const hasReferrer = BigInt(referrerPk) !== 0n;
  const boundReferrerPk = referralContext?.boundReferrerPk == null ? null : String(referralContext.boundReferrerPk);
  const registeredBoundReferrer =
    boundReferrerPk === null ? null : findEligibleReferrer(referralContext?.referrers, boundReferrerPk);
  const boundReferrerSelf =
    registeredBoundReferrer !== null &&
    isSelfReferral({
      referrerPk: boundReferrerPk,
      buyerPk: payload.buyerPk,
      payerBindingKey: referralContext?.payerBindingKey,
      payerScriptHex: referralContext?.payerScriptHex,
      referrer: registeredBoundReferrer,
    });
  if (boundReferrerSelf && hasReferrer) throw new Error("BUY self-referral is not allowed");
  if (boundReferrerPk !== null && (registeredBoundReferrer === null || boundReferrerSelf)) {
    if (hasReferrer && referrerPk !== boundReferrerPk)
      throw new Error("BUY referrer differs from the payer address binding");
    return { hasReferrer: false, bindReferrerPk: null };
  }
  validateBoundReferrerGrace({
    boundReferrerPk,
    hasReferrer,
    referrer: registeredBoundReferrer,
    inclusionHeight: referralContext?.inclusionHeight,
  });
  if (boundReferrerPk !== null && hasReferrer && referrerPk !== boundReferrerPk)
    throw new Error("BUY referrer differs from the payer address binding");
  if (!hasReferrer) return { hasReferrer: false, bindReferrerPk: null };

  const referrer = findEligibleReferrer(referralContext?.referrers, referrerPk);
  if (!referrer) throw new Error("BUY referral code is unknown or unqualified");
  const acceptedScripts = acceptedReferrerPayoutScripts(referrer, referralContext?.inclusionHeight);
  if (!isAllowedPayoutScriptHex(acceptedScripts[0]))
    throw new Error("BUY registered referrer payout script is missing or malformed");
  const payerScriptHex = String(referralContext?.payerScriptHex ?? "").toLowerCase();
  if (!payerScriptHex) throw new Error("BUY payer address is unavailable from raw prevouts");
  // A referrer paying itself back through its previous script during the R3 grace period is still SELF.
  const isSelf = acceptedScripts.some((scriptHex) =>
    isSelfReferral({
      referrerPk,
      buyerPk: payload.buyerPk,
      payerBindingKey: referralContext?.payerBindingKey,
      payerScriptHex,
      referrer: { ...referrer, payoutScriptHex: scriptHex },
    }),
  );
  if (isSelf) throw new Error("BUY self-referral is not allowed");
  // The BUY names the script it pays: the registered one, or the previous one inside the change grace period (R3).
  const payoutScriptHex = String(payload.referrerScriptHex ?? "").toLowerCase();
  if (!acceptedScripts.includes(payoutScriptHex))
    throw new Error("BUY referrer script differs from the registered payout script");
  const state = {
    hasReferrer: true,
    bindReferrerPk: boundReferrerPk ?? referrerPk,
    payerScriptHex,
    payoutScriptHex,
  };
  return state;
}

export function validateReferralPayment({ payload, tx, referralContext, expectedReferralSats, referralState = null }) {
  const state = referralState ?? validateReferralBinding({ payload, referralContext });
  if (!state.hasReferrer) return state;
  const expectedSats = BigInt(expectedReferralSats);
  const paysReferrerDirectly = expectedSats > 0n;
  const output = Number.isInteger(payload.referrerOutputIndex) ? tx.outputs?.[payload.referrerOutputIndex] : null;
  if (paysReferrerDirectly && (!output || output.scriptHex?.toLowerCase() !== state.payoutScriptHex))
    throw new Error("BUY referrer output script mismatch");
  if (paysReferrerDirectly && BigInt(output.sats) !== expectedSats) throw new Error("BUY referrer payout is incorrect");
  return state;
}

export function validateMarketBuyPayment({ payload, tx, listing, config, referralContext = null, grossSats = null }) {
  if (!Array.isArray(payload?.anchors) || payload.anchors.length < 1 || payload.anchors.length > MAX_BUY_LOTS)
    return {
      valid: false,
      reason: `BUY anchor count must be between 1 and ${MAX_BUY_LOTS}`,
      buyerPaidSats: 0,
    };
  if (payload.anchors.some((anchor) => anchor.listingTxid !== listing.id)) {
    return { valid: false, reason: "BUY requires canonical anchors for the listing", buyerPaidSats: 0 };
  }
  return validateMultiListingBuyPayment({
    payload,
    tx,
    listings: new Map([[listing.id, listing]]),
    config,
    referralContext,
    grossSats,
  });
}

// MINT referral paid in BTC (mint referral mode "btc-10pct", project decision 2026-12-07; design
// DESIGN-MINT-REFERRAL-BTC-20261207.md section 1.2). The verdict reads only the transaction outputs and the referrer
// the replay resolved before this MINT; it never depends on wallet intent.
import { mintReferralSats } from "../params/consensus.mjs";
import { acceptedReferrerPayoutScripts } from "./referral-grace.mjs";
import { isSelfReferral } from "./referral-self.mjs";
import { protocolScriptSet } from "./protocol-destinations.mjs";

export const MINT_REFERRAL_IGNORED_REASONS = Object.freeze({
  SELF: "SELF",
  UNKNOWN: "UNKNOWN",
  INELIGIBLE: "INELIGIBLE",
  PAYER_UNRESOLVED: "PAYER_UNRESOLVED",
  NO_PAYOUT_SCRIPT: "NO_PAYOUT_SCRIPT",
  PROTOCOL_SCRIPT: "PROTOCOL_SCRIPT",
  PAYOUT_OUTPUT_MISMATCH: "PAYOUT_OUTPUT_MISMATCH",
});

const refused = (ignoredReason) => ({ referral: null, ignoredReason });

/**
 * The referrer a "btc-10pct" MINT may pay and the scripts it may pay, from the state before the MINT (design section
 * 1.2). The replay and the wallet's MINT builder both call this, so a wallet pays exactly what consensus accepts.
 *
 * - referrerFor(ownerPk): the referrer entry (eligible, payoutScriptHex, previousPayoutScriptHex, changedAtHeight,
 *   qualification) or undefined.
 * - boundReferrerPk: the referrer the payer address is already bound to, if any; it wins over the payload's.
 * - payloadReferrerPk: the referrer the MINT payload names ("0" or null for none).
 * - height: the MINT's inclusion height (the wallet uses the next block).
 *
 * Returns { referral: { ownerPk, acceptedScripts } | null, ignoredReason }, acceptedScripts[0] being the current
 * payout script.
 */
export function resolveBtcMintReferral({
  referrerFor,
  boundReferrerPk,
  payloadReferrerPk,
  buyerPk,
  payerBindingKey,
  payerScriptHex,
  height,
  network,
}) {
  const self = (ownerPk, referrer) =>
    isSelfReferral({ referrerPk: ownerPk, buyerPk, payerBindingKey, payerScriptHex, referrer });
  let ownerPk;
  if (boundReferrerPk !== undefined && boundReferrerPk !== null) {
    ownerPk = String(boundReferrerPk);
    if (self(ownerPk, referrerFor(ownerPk))) return refused(MINT_REFERRAL_IGNORED_REASONS.SELF);
  } else if (payloadReferrerPk !== undefined && payloadReferrerPk !== null && BigInt(payloadReferrerPk) !== 0n) {
    ownerPk = String(payloadReferrerPk);
    const referrer = referrerFor(ownerPk);
    if (!payerScriptHex) return refused(MINT_REFERRAL_IGNORED_REASONS.PAYER_UNRESOLVED);
    if (!referrer) return refused(MINT_REFERRAL_IGNORED_REASONS.UNKNOWN);
    if (!referrer.eligible) return refused(MINT_REFERRAL_IGNORED_REASONS.INELIGIBLE);
    if (self(ownerPk, referrer)) return refused(MINT_REFERRAL_IGNORED_REASONS.SELF);
  } else {
    return refused(null);
  }
  const referrer = referrerFor(ownerPk);
  if (!referrer?.payoutScriptHex) return refused(MINT_REFERRAL_IGNORED_REASONS.NO_PAYOUT_SCRIPT);
  const acceptedScripts = acceptedReferrerPayoutScripts(referrer, height);
  const protocolScripts = protocolScriptSet(network);
  if (acceptedScripts.some((script) => protocolScripts.has(script))) {
    return refused(MINT_REFERRAL_IGNORED_REASONS.PROTOCOL_SCRIPT);
  }
  // A payer paying one of the referrer's own scripts (the current one or one still inside its grace) refers itself.
  const payer = String(payerScriptHex ?? "").toLowerCase();
  if (payer !== "" && acceptedScripts.includes(payer)) return refused(MINT_REFERRAL_IGNORED_REASONS.SELF);
  return { referral: { ownerPk, acceptedScripts }, ignoredReason: null };
}

function lower(scriptHex) {
  return String(scriptHex ?? "").toLowerCase();
}

/**
 * Judge a "btc-10pct" MINT from its outputs.
 *
 * - paymentSats: the declared total price P (overpayment buffer included, vouchers excluded).
 * - treasuryScriptHex: the network treasury script; validateMintTerms has already required exactly one such output.
 * - referral: the referrer resolved at this MINT's position, `{ ownerPk, acceptedScripts }`, or null when there is no
 *   referrer or it was refused; `ignoredReason` carries the refusal reason in that case.
 *
 * The treasury output alone decides validity: exactly P, or exactly P - rEff when rEff > 0. The referral is established
 * only when the referrer is valid and exactly one output pays one of its accepted scripts, for exactly r.
 *
 * allocationSats is what the buyer is allocated for: P when the referral is established, else what the treasury
 * received, so that leaving out the referrer's part never buys more than it pays for (project decision).
 */
export function judgeMintReferralOutputs({ paymentSats, outputs, treasuryScriptHex, referral, ignoredReason = null }) {
  const payment = BigInt(paymentSats);
  const { referralSats, effectiveReferralSats } = mintReferralSats(payment);
  const treasuryScript = lower(treasuryScriptHex);
  const treasuryOutputs = outputs.filter((output) => lower(output.scriptHex) === treasuryScript);
  if (treasuryOutputs.length !== 1) return { ok: false, reason: "treasury output must appear exactly once" };
  const treasurySats = BigInt(treasuryOutputs[0].sats);
  const referrerCandidate = referral !== null && referral !== undefined;
  const reasonWithoutPayment =
    ignoredReason ?? (referrerCandidate ? MINT_REFERRAL_IGNORED_REASONS.PAYOUT_OUTPUT_MISMATCH : null);

  // The treasury took the whole payment: an unreferred MINT. Only a refused referrer's own reason is kept
  // (review 22: not reported as a payment mismatch).
  if (treasurySats === payment) {
    return {
      ok: true,
      allocationSats: treasurySats.toString(),
      referralEstablished: false,
      referralSats: referralSats.toString(),
      referralPaidSats: "0",
      referralOutputIndex: null,
      referralIgnoredReason: ignoredReason,
    };
  }
  if (effectiveReferralSats === 0n || treasurySats !== payment - effectiveReferralSats) {
    return { ok: false, reason: "treasury output does not match the declared mint payment" };
  }
  if (!referrerCandidate || ignoredReason !== null) {
    return {
      ok: true,
      allocationSats: treasurySats.toString(),
      referralEstablished: false,
      referralSats: referralSats.toString(),
      referralPaidSats: "0",
      referralOutputIndex: null,
      referralIgnoredReason: reasonWithoutPayment,
    };
  }
  const accepted = new Set((referral.acceptedScripts ?? []).map(lower));
  const paying = [];
  outputs.forEach((output, index) => {
    if (accepted.has(lower(output.scriptHex))) paying.push(index);
  });
  if (paying.length !== 1 || BigInt(outputs[paying[0]].sats) !== referralSats) {
    return {
      ok: true,
      allocationSats: treasurySats.toString(),
      referralEstablished: false,
      referralSats: referralSats.toString(),
      referralPaidSats: "0",
      referralOutputIndex: null,
      referralIgnoredReason: MINT_REFERRAL_IGNORED_REASONS.PAYOUT_OUTPUT_MISMATCH,
    };
  }
  return {
    ok: true,
    allocationSats: payment.toString(),
    referralEstablished: true,
    referralSats: referralSats.toString(),
    referralPaidSats: referralSats.toString(),
    referralOutputIndex: paying[0],
    referralPayoutScriptHex: lower(outputs[paying[0]].scriptHex),
    referralIgnoredReason: null,
  };
}

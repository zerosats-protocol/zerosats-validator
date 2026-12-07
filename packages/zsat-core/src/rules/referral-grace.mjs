import { REFERRER_REGISTRATION_GRACE_BLOCKS } from "../params/consensus.mjs";

// A replay wiring error, not a property of the transaction: verifiers must rethrow it instead of judging the BUY
// invalid, or nodes with different wiring would reach different states.
export class ReplayContextError extends Error {
  constructor(message) {
    super(message);
    this.name = "ReplayContextError";
  }
}

export function isWithinReferrerRegistrationGrace(registrationHeight, inclusionHeight) {
  if (!Number.isSafeInteger(inclusionHeight) || inclusionHeight < 0) {
    throw new ReplayContextError("BUY referral context is missing the inclusion block height");
  }
  if (!Number.isSafeInteger(registrationHeight) || registrationHeight < 0) return false;
  return BigInt(inclusionHeight) < BigInt(registrationHeight) + BigInt(REFERRER_REGISTRATION_GRACE_BLOCKS);
}

// R3 (project decision): after a referrer changes its payout script, BUYs may still pay the previous script for
// the same grace period as N1 (REFERRER_REGISTRATION_GRACE_BLOCKS, one window for both: a wallet that saw the old
// state gets the same time to catch up in either case). Returns the scripts a BUY at inclusionHeight may pay.
export function acceptedReferrerPayoutScripts(referrer, inclusionHeight) {
  const current = String(referrer.payoutScriptHex ?? "").toLowerCase();
  const previous = referrer.previousPayoutScriptHex;
  if (previous && isWithinReferrerRegistrationGrace(referrer.changedAtHeight, inclusionHeight)) {
    return [current, String(previous).toLowerCase()];
  }
  return [current];
}

// R3: a registered referrer may change its payout script once every REFERRER_REGISTRATION_GRACE_BLOCKS blocks,
// counted from its registration or its last change. Returns null when allowed, else the fixed rejection reason.
export function referrerPayoutChangeRejection(referrer, height) {
  const lastChangeHeight = referrer.changedAtHeight ?? referrer.registrationHeight;
  // Every registration records its height; an entry without one cannot prove the interval, so it may not change.
  if (!Number.isSafeInteger(lastChangeHeight)) return "CLAIM referrer entry has no registration height to count from";
  if (BigInt(height) - BigInt(lastChangeHeight) >= BigInt(REFERRER_REGISTRATION_GRACE_BLOCKS)) return null;
  const window = `${REFERRER_REGISTRATION_GRACE_BLOCKS} blocks`;
  return `CLAIM changes the referrer payout script within ${window} of the last change`;
}

// N1: a BUY from an address bound to a registered referrer may omit that referrer only inside the registration
// grace period. Throws (the BUY is invalid) otherwise; single- and multi-lot BUYs both reach this through
// validateReferralPayment.
export function validateBoundReferrerGrace({ boundReferrerPk, hasReferrer, referrer, inclusionHeight }) {
  const isBoundReferrerRegistered = boundReferrerPk != null && referrer != null;
  if (!isBoundReferrerRegistered || hasReferrer) return;
  if (isWithinReferrerRegistrationGrace(referrer.registrationHeight, inclusionHeight)) return;
  const gracePeriod = `${REFERRER_REGISTRATION_GRACE_BLOCKS}-block registration grace period`;
  throw new Error(`BUY omits the payer address bound referrer after the ${gracePeriod}`);
}

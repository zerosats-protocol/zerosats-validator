function invalid(reason) {
  return { ok: false, reason };
}

import { requiredVouchers } from "./consensus-params.mjs";

export function chooseTransferMode({
  feeMode,
  requestedMode,
  availableCredits,
  creditsToSpend,
  vsize,
  feeRateSatPerVb,
}) {
  if (feeMode !== "self" && requestedMode !== "full_private") return invalid("feeMode must be self or full_private");
  if (!Number.isSafeInteger(availableCredits) || availableCredits < 0)
    return invalid("available credits must be a nonnegative integer");
  if ((vsize === undefined) !== (feeRateSatPerVb === undefined))
    return invalid("vsize and feeRateSatPerVb must be provided together");
  let requiredCreditCount = null;
  try {
    if (vsize !== undefined) requiredCreditCount = requiredVouchers(vsize, feeRateSatPerVb);
  } catch (error) {
    if (error instanceof RangeError || error instanceof TypeError) return invalid(error.message);
    throw error;
  }
  if (requiredCreditCount !== null && requiredCreditCount > BigInt(Number.MAX_SAFE_INTEGER)) {
    return invalid("required credits exceed the safe wallet range");
  }
  const requestedCredits = requiredCreditCount === null ? (creditsToSpend ?? 1) : Number(requiredCreditCount);
  const formulaOverridesRequestedSpend =
    requiredCreditCount !== null && creditsToSpend !== undefined && creditsToSpend !== requestedCredits;
  if (!Number.isSafeInteger(requestedCredits) || requestedCredits < 1)
    return invalid("creditsToSpend must be a positive safe integer");
  if (feeMode === "self") return { ok: true, mode: "semi_private", creditsSpent: 0, downgraded: false };
  if (availableCredits < requestedCredits)
    return { ...invalid("VOUCHERS_INSUFFICIENT"), code: "VOUCHERS_INSUFFICIENT" };
  return {
    ok: true,
    mode: "full_private",
    creditsSpent: requestedCredits,
    downgraded: false,
    ...(formulaOverridesRequestedSpend
      ? { reason: "creditsToSpend was overridden; vsize and fee rate determine the formula-based spend" }
      : {}),
  };
}

export function validateTransferCreditSpend({ availableCredits, creditsSpent }) {
  if (
    !Number.isSafeInteger(availableCredits) ||
    availableCredits < 0 ||
    !Number.isSafeInteger(creditsSpent) ||
    creditsSpent < 0
  )
    return invalid("credit values must be nonnegative integers");
  if (creditsSpent > availableCredits) return invalid("insufficient transfer credits");
  return { ok: true, availableCredits, creditsSpent };
}

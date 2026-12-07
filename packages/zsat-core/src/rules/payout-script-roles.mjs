// One payout script serves one role: a referrer's registered payout script and an active node stake's payout script
// never coincide (R3 rule 5, and the symmetric STAKE rule set by the coordinator on 2026-10-31). Consensus feeds this
// from the ledgers and the wallet from a status view, so both apply the same rule.
export const PAYOUT_SCRIPT_ROLE_REJECTIONS = Object.freeze({
  referrer: "CLAIM referrer payout script belongs to an active stake",
  stake: "STAKE node payout script is a registered referrer payout script",
});

/**
 * newRole is the role the script is about to take ("referrer" or "stake"). Returns the fixed rejection reason when
 * the script already serves the other role, else null.
 */
export function payoutScriptConflict({
  scriptHex,
  newRole,
  referrerPayoutScripts = [],
  activeStakePayoutScripts = [],
  referrerPayoutScriptIndex = null,
  activeStakePayoutScriptIndex = null,
}) {
  const script = String(scriptHex).toLowerCase();
  if (!Object.hasOwn(PAYOUT_SCRIPT_ROLE_REJECTIONS, newRole)) throw new TypeError(`unknown payout role ${newRole}`);
  const index = newRole === "referrer" ? activeStakePayoutScriptIndex : referrerPayoutScriptIndex;
  if (index instanceof Map) {
    return index.has(script) ? PAYOUT_SCRIPT_ROLE_REJECTIONS[newRole] : null;
  }
  const otherRoleScripts = newRole === "referrer" ? activeStakePayoutScripts : referrerPayoutScripts;
  for (const otherScript of otherRoleScripts) {
    if (String(otherScript).toLowerCase() === script) return PAYOUT_SCRIPT_ROLE_REJECTIONS[newRole];
  }
  return null;
}

export function ledgerReferrerPayoutScripts(referrers) {
  return [...referrers.values()].map((referrer) => referrer.payoutScriptHex).filter(Boolean);
}

export function ledgerActiveStakePayoutScripts(stakes) {
  return [...stakes.values()].filter((stake) => !stake.unstakeCompleted).map((stake) => stake.nodePayoutScriptHex);
}

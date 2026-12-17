import { isRegistrationOnlyClaim } from "../encoding/claim-payload.mjs";
import { isPhaseTwoOpen } from "../params/launch-phase.mjs";

/**
 * Why a payload is refused before phase two, or null. Only MINT and the registration-only CLAIM pass, so the rule
 * covers every other type, a TRANSFER of two empty inputs and types added later included. An undecodable payload keeps
 * its own reason. `block` is the payload's block as isPhaseTwoOpen takes it: height, mintCloseHeight, ruleVersion.
 */
export function launchPhaseRejection(payload, { launchPhase, ...block }) {
  if (!payload || payload.invalidReason) return null;
  if (payload.type === "MINT" || (payload.type === "CLAIM" && isRegistrationOnlyClaim(payload))) return null;
  return isPhaseTwoOpen(launchPhase, block) ? null : `${payload.type}: not open before phase two`;
}

// The rule state a regtest driver's hand-built statusView must carry: every wallet builder takes the payload header
// rule version from statusView.ruleVersion and checks statusView.upgrade (wallet-api/payload-rule-guard.mjs). With a
// replayed node ledger this is what a node would report at `height` (statusRuleState); without one it is a fresh
// regtest chain's: rule version 1, no upgrade.
import { statusRuleState } from "../../../packages/zsat-core/src/status-view-raw.mjs";

export function regtestRuleState(nodeLedger = null, height = 0) {
  if (nodeLedger) return statusRuleState(nodeLedger, height);
  return { ruleVersion: 1, upgrade: { status: "CURRENT", quietPeriod: false } };
}

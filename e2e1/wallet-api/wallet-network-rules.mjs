// What the wallet's network (wallet-network.mjs) lets it build, and which nodes it compares. Kept apart from that
// setting, which the website needs before it loads any of this.
import {
  isPhaseTwoOpenForWallet,
  isSameLaunchPhase,
  launchPhaseFor,
} from "../../packages/zsat-core/src/params/launch-phase.mjs";
import { ruleVersionsFor } from "../../packages/zsat-core/src/params/rule-versions.mjs";
import { areSameRuleDocuments, ruleDocumentHashesFor } from "../../packages/zsat-core/src/rules/rule-documents.mjs";
import { walletNetworkSetting } from "./wallet-network.mjs";

// True when the wallet's network runs `ruleVersion`: a node cannot make it build a version of another network.
export function isWalletRuleVersion(ruleVersion) {
  const { genesisVersion, maxSupportedVersion } = ruleVersionsFor(walletNetworkSetting());
  return Number.isInteger(ruleVersion) && ruleVersion >= genesisVersion && ruleVersion <= maxSupportedVersion;
}

// Phase two needs this wallet's own opening height, the node's report (`launchPhase` of /status and /status-view) and,
// as the rule version of the payload, one of phase two. Networks without launch phases are not held back.
export function isWalletPhaseTwoOpen(reported, ruleVersion) {
  return isPhaseTwoOpenForWallet(launchPhaseFor(walletNetworkSetting()), reported, ruleVersion);
}

// False for a node that names another opening height than this wallet: it runs another release, and no state root shows
// it before the first phase two transaction.
export function isWalletLaunchPhase(reported) {
  return isSameLaunchPhase(launchPhaseFor(walletNetworkSetting()), reported);
}

// False for a node whose `ruleDocuments` (of /status and /status-view) are not this wallet's: it runs other rules, or
// the same rules with other parameters. Networks without rule documents report none.
export function areWalletRuleDocuments(reported) {
  return areSameRuleDocuments(ruleDocumentHashesFor(walletNetworkSetting()), reported);
}

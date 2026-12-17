// The header rule version of payloads this wallet builds (spec-upgrade-safety R4). Set it from the node's
// /status.ruleVersion, the version active at the next block, before building; it stays the genesis version until a
// known upgrade activates. The wallet should not build LIST, BUY or TRANSFER in the quiet period [H - 12, H)
// (isInWalletQuietPeriod), so no transaction is built under one version and confirmed under the other.
import {
  currentPayloadRuleVersion,
  setPayloadRuleVersion,
} from "../../packages/zsat-core/src/encoding/payload-envelope.mjs";
import { isWalletRuleVersion } from "./wallet-network-rules.mjs";

export function setWalletPayloadRuleVersion(ruleVersion) {
  if (!isWalletRuleVersion(ruleVersion)) throw new RangeError("unsupported payload rule version");
  return setPayloadRuleVersion(ruleVersion);
}

export function walletPayloadRuleVersion() {
  return currentPayloadRuleVersion();
}

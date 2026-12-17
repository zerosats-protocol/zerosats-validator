import { GENESIS_RULE_VERSION, MAX_SUPPORTED_RULE_VERSION } from "../params/consensus.mjs";
import { ruleVersionsOf } from "../params/rule-versions.mjs";
import { implementedUpgradeRuleHashes } from "../params/upgrade-rule-hashes.mjs";
import { markLedgerStateKeyDirty } from "./state-root-v2-cache.mjs";
import { lotSparseKey } from "./state-root-projection.mjs";

// This node's own upgrade status at `height` (spec-upgrade-safety R3), not rooted: UPGRADE_REQUIRED once an upgrade
// this software does not implement has locked in, OUTDATED from its activation height on, CURRENT otherwise. An
// upgrade with an implemented version but another rule_hash counts as not implemented. `software` simulates other
// software in tests (see latestActivatedKnownUpgrade).
export function getNodeUpgradeStatus(nodeLedger, height, software = {}) {
  if (!Number.isSafeInteger(height) || height < 0) throw new TypeError("height must be a nonnegative integer");
  const required = requiredUnimplementedUpgrade(nodeLedger, software);
  if (!required) return "CURRENT";
  return height >= required.activationHeight ? "OUTDATED" : "UPGRADE_REQUIRED";
}

// The locked or active upgrade this software does not implement with the highest version, or null.
export function requiredUnimplementedUpgrade(nodeLedger, simulatedSoftware = {}) {
  const software = { ...ruleVersionsOf(nodeLedger), ...simulatedSoftware };
  const candidates = (nodeLedger?.upgradeVoting?.proposals ?? []).filter(
    (proposal) =>
      ["LOCKED_IN", "ACTIVE"].includes(proposal.status) &&
      proposal.version > software.genesisVersion &&
      !isImplementedUpgrade(proposal, software),
  );
  candidates.sort((left, right) => right.version - left.version || left.activationHeight - right.activationHeight);
  return candidates[0] ?? null;
}

// spec-upgrade-safety R4: a payload must carry the rule version active at its height (activeRuleVersionAt). Before a
// known upgrade activates that is the genesis version; from its activation height on it is the new version, so a
// payload built for the other side of H is invalid. The header decoder already rejects versions this software does
// not implement.
export function validatePayloadRuleVersion(payload, activeRuleVersion) {
  if (!payload || typeof payload.type !== "string" || payload.invalidReason) return { ok: true };
  const ruleVersion = payload.protocolRuleVersion;
  if (!Number.isInteger(ruleVersion) || ruleVersion < 1 || ruleVersion > 0xffff) {
    return { ok: false, reason: `${payload.type} protocol rule_version is missing or invalid` };
  }
  if (!Number.isInteger(activeRuleVersion)) throw new TypeError("the active rule version is required");
  if (ruleVersion !== activeRuleVersion) {
    const reason = `${payload.type} rule_version ${ruleVersion} is not the active rule version ${activeRuleVersion}`;
    return { ok: false, reason };
  }
  return { ok: true };
}

// True when `proposal` is an upgrade this software implements: a version above genesis and at most the highest
// supported version, whose rule_hash equals the implemented rule hash of that version. A proposal with an implemented
// version but another rule_hash is a different rule set and counts as unknown (spec-upgrade-safety v0.2 item 1).
export function isImplementedUpgrade(
  proposal,
  {
    genesisVersion = GENESIS_RULE_VERSION,
    maxSupportedVersion = MAX_SUPPORTED_RULE_VERSION,
    ruleHashes = implementedUpgradeRuleHashes(),
  } = {},
) {
  const ruleHash = ruleHashes.get(proposal.version);
  return (
    proposal.version > genesisVersion &&
    proposal.version <= maxSupportedVersion &&
    typeof ruleHash === "string" &&
    ruleHash === proposal.ruleHash
  );
}

// The activated known upgrade with the highest version at `height`, or null. The active version therefore only rises:
// a lower version activating later never replaces a higher one. Proposals this software does not implement never
// count (A3: unknown upgrades only warn). `software` simulates other software in tests: { genesisVersion,
// maxSupportedVersion, ruleHashes }.
export function latestActivatedKnownUpgrade(proposals, height, software = {}) {
  const activated = (proposals ?? []).filter(
    (proposal) =>
      ["LOCKED_IN", "ACTIVE"].includes(proposal.status) &&
      isImplementedUpgrade(proposal, software) &&
      height >= proposal.activationHeight,
  );
  activated.sort((left, right) => right.version - left.version || left.activationHeight - right.activationHeight);
  return activated[0] ?? null;
}

// The rule version in force for a transaction at `height`: the highest activated known upgrade, else the genesis
// version. It uses the activation rule of expirePreUpgradeListings, so a transaction in the activation block already
// runs under the new version. `versionBounds` takes the same software description as latestActivatedKnownUpgrade.
export function activeRuleVersionAt(nodeLedger, height, versionBounds = {}) {
  if (!Number.isSafeInteger(height) || height < 0) throw new TypeError("height must be a nonnegative integer");
  const software = { ...ruleVersionsOf(nodeLedger), ...versionBounds };
  const upgrade = latestActivatedKnownUpgrade(nodeLedger?.upgradeVoting?.proposals, height, software);
  return upgrade?.version ?? software.genesisVersion;
}

// Marks every open lot confirmed before `activationHeight` as upgrade_expired; returns how many changed.
export function expireListingsConfirmedBefore(ledger, activationHeight) {
  let expiredLots = 0;
  for (const listing of ledger.listings.values()) {
    for (const lot of listing.lots) {
      if (lot.status !== "open" || (lot.confirmedHeight ?? 0) >= activationHeight) continue;
      markLedgerStateKeyDirty(ledger, "lots", lotSparseKey(listing.id, lot.lotIndex));
      lot.status = "upgrade_expired";
      expiredLots += 1;
    }
  }
  return expiredLots;
}

// Runs once per known upgrade, at its activation height (lot statuses persist, so later blocks need no rescan).
export function expirePreUpgradeListings(ledger, nodeLedger, height) {
  if (!Number.isSafeInteger(height)) return 0;
  const upgrade = latestActivatedKnownUpgrade(nodeLedger?.upgradeVoting?.proposals, height, ruleVersionsOf(nodeLedger));
  if (!upgrade || upgrade.activationHeight !== height) return 0;
  return expireListingsConfirmedBefore(ledger, upgrade.activationHeight);
}

import { GENESIS_RULE_VERSION, MAX_SUPPORTED_RULE_VERSION, assertSupportedNetwork } from "./consensus.mjs";

// The rule versions each network runs: the version its chain starts with and the highest one this software implements
// there. The test networks start at version 1 and reach version 3 by upgrade. Mainnet starts at version 4, which
// contains every rule of version 3, so its upgrade channel is protected from the first block. A version number means
// the same rules on every network.
const TEST_NETWORK_RULE_VERSIONS = Object.freeze({
  genesisVersion: GENESIS_RULE_VERSION,
  maxSupportedVersion: MAX_SUPPORTED_RULE_VERSION,
});
const MAINNET_GENESIS_RULE_VERSION = 4;
const MAINNET_RULE_VERSIONS = Object.freeze({
  genesisVersion: MAINNET_GENESIS_RULE_VERSION,
  maxSupportedVersion: MAINNET_GENESIS_RULE_VERSION,
});
const RULE_VERSIONS_BY_NETWORK = Object.freeze({
  regtest: TEST_NETWORK_RULE_VERSIONS,
  signet: TEST_NETWORK_RULE_VERSIONS,
  mainnet: MAINNET_RULE_VERSIONS,
  rehearsal: MAINNET_RULE_VERSIONS,
});

// The highest rule version a payload header can carry on any network; replay applies each network's own maximum.
export const HIGHEST_PAYLOAD_RULE_VERSION = MAINNET_GENESIS_RULE_VERSION;

export function ruleVersionsFor(network) {
  return RULE_VERSIONS_BY_NETWORK[assertSupportedNetwork(network)];
}

/**
 * The rule versions of a replayed node ledger, which every replay writes into it (the field is in no state root). A
 * ledger without them did not come from a replay: reading it as a test network's would be wrong on mainnet.
 */
export function ruleVersionsOf(nodeLedger) {
  const ruleVersions = nodeLedger?.ruleVersions;
  if (!ruleVersions) throw new TypeError("node ledger does not name its network's rule versions");
  return ruleVersions;
}

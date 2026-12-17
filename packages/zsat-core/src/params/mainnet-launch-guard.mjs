import { bitcoinAddressToScriptHex, scriptHexToBitcoinAddress } from "../encoding/bitcoin-address.mjs";
import { encodeZsatAddress } from "../encoding/address.mjs";
import { BITCOIN_ADDRESS_HRP } from "./address.mjs";
import {
  NETWORK_MARKET_PARAMETERS,
  NETWORK_MINT_PARAMETERS,
  NETWORK_PROOF_KEY_SET,
  NETWORK_UPGRADE_PARAMETERS,
  hasMainnetRules,
} from "./consensus.mjs";
import { assertMainnetLaunchPhase, launchPhaseFor } from "./launch-phase.mjs";
import { assertMainnetProofKeys } from "./launch-proof-keys.mjs";
import { GENESIS_PARAMETER_HASHES, MAINNET_GENESIS_RULE_HASH } from "./upgrade-rule-hashes.mjs";

export { assertMainnetProofKeys } from "./launch-proof-keys.mjs";

const TEST_NETWORKS = Object.freeze(["regtest", "signet"]);
const PUBLIC_FIXTURE_SCRIPTS = Object.freeze([
  "00140da4692f068af9c48b913b4f04a67f6ecd4a07ac",
  "00147cc22f153f2741585028990a37f7f165f75c7849",
]);

function unique(values) {
  return Object.freeze([...new Set(values.filter(Boolean).map((value) => String(value).toLowerCase()))].sort());
}

const testMintParameters = TEST_NETWORKS.map((network) => NETWORK_MINT_PARAMETERS[network]);
const testMarketParameters = TEST_NETWORKS.map((network) => NETWORK_MARKET_PARAMETERS[network]);
const knownBitcoinAddresses = unique([
  ...testMintParameters.flatMap((parameters) => [
    parameters.treasuryAddress,
    parameters.voucherPoolAddress,
    parameters.voucherHotPayoutAddress,
  ]),
  ...PUBLIC_FIXTURE_SCRIPTS.map((scriptHex) => scriptHexToBitcoinAddress(scriptHex, "regtest")),
  ...TEST_NETWORKS.map((network) =>
    scriptHexToBitcoinAddress(NETWORK_MARKET_PARAMETERS[network].noReferrerPayoutScriptHex, network),
  ),
]);
const knownBitcoinScripts = unique([
  ...testMarketParameters.map((parameters) => parameters.noReferrerPayoutScriptHex),
  ...PUBLIC_FIXTURE_SCRIPTS,
  ...TEST_NETWORKS.flatMap((network) =>
    knownBitcoinAddresses
      .filter((address) => address.startsWith(`${BITCOIN_ADDRESS_HRP[network]}1`))
      .map((address) => bitcoinAddressToScriptHex(address, network)),
  ),
]);

/** Public fixture values derived from the test-network parameter tables; no private key material is included. */
export const KNOWN_TEST_PARAMETER_VALUES = Object.freeze({
  networks: TEST_NETWORKS,
  noReferrerRewardOwnerIds: unique(testMintParameters.map((parameters) => parameters.noReferrerRewardOwnerId)),
  noReferrerRewardViewPkHexes: unique(testMintParameters.map((parameters) => parameters.noReferrerRewardViewPkHex)),
  treasuryAddresses: unique(testMintParameters.map((parameters) => parameters.treasuryAddress)),
  voucherPoolAddresses: unique(testMintParameters.map((parameters) => parameters.voucherPoolAddress)),
  noReferrerPayoutScriptHexes: unique(testMarketParameters.map((parameters) => parameters.noReferrerPayoutScriptHex)),
  bitcoinAddresses: knownBitcoinAddresses,
  bitcoinScripts: knownBitcoinScripts,
  noReferrerRewardAddresses: unique(
    TEST_NETWORKS.map((network) => {
      const parameters = NETWORK_MINT_PARAMETERS[network];
      return encodeZsatAddress({
        network,
        ownerPk: parameters.noReferrerRewardOwnerId,
        viewPk: parameters.noReferrerRewardViewPkHex,
      });
    }),
  ),
});

// Mainnet values that must be fixed before launch. Mainnet runs the "btc-10pct" MINT referral rule (project decision
// 2026-12-07), which has no referral ZSAT note, so the no-referrer reward owner and view key are not required.
export function requiredMainnetLaunchValues(
  mintParameters = NETWORK_MINT_PARAMETERS.mainnet,
  marketParameters = NETWORK_MARKET_PARAMETERS.mainnet,
) {
  return Object.freeze([
    ["treasuryAddress", mintParameters.treasuryAddress],
    ["voucherPoolAddress", mintParameters.voucherPoolAddress],
    ["voucherHotPayoutAddress", mintParameters.voucherHotPayoutAddress],
    ["noReferrerPayoutScriptHex", marketParameters.noReferrerPayoutScriptHex],
  ]);
}

const TEST_VALUES_BY_FIELD = Object.freeze({
  noReferrerRewardOwnerId: new Set(KNOWN_TEST_PARAMETER_VALUES.noReferrerRewardOwnerIds),
  noReferrerRewardViewPkHex: new Set(KNOWN_TEST_PARAMETER_VALUES.noReferrerRewardViewPkHexes),
  treasuryAddress: new Set([
    ...KNOWN_TEST_PARAMETER_VALUES.bitcoinAddresses,
    ...KNOWN_TEST_PARAMETER_VALUES.bitcoinScripts,
  ]),
  voucherPoolAddress: new Set([
    ...KNOWN_TEST_PARAMETER_VALUES.bitcoinAddresses,
    ...KNOWN_TEST_PARAMETER_VALUES.bitcoinScripts,
  ]),
  voucherHotPayoutAddress: new Set([
    ...KNOWN_TEST_PARAMETER_VALUES.bitcoinAddresses,
    ...KNOWN_TEST_PARAMETER_VALUES.bitcoinScripts,
  ]),
  noReferrerPayoutScriptHex: new Set([
    ...KNOWN_TEST_PARAMETER_VALUES.noReferrerPayoutScriptHexes,
    ...KNOWN_TEST_PARAMETER_VALUES.bitcoinScripts,
  ]),
});

function normalized(value) {
  return value === null || value === undefined ? "" : String(value).trim().toLowerCase();
}

function scriptFromCandidate(value, field, network) {
  const candidate = normalized(value);
  if (!candidate) return null;

  if (/^(?:[0-9a-f]{2})+$/.test(candidate)) {
    try {
      scriptHexToBitcoinAddress(candidate, network);
      return candidate;
    } catch {
      throw new TypeError(`MAINNET_PARAMETER_FORMAT_INVALID: ${field}`);
    }
  }

  try {
    return bitcoinAddressToScriptHex(candidate, network);
  } catch {
    throw new TypeError(`MAINNET_PARAMETER_FORMAT_INVALID: ${field}`);
  }
}

function parameterTablesOf(network) {
  return {
    mint: NETWORK_MINT_PARAMETERS[network],
    market: NETWORK_MARKET_PARAMETERS[network],
    upgrade: NETWORK_UPGRADE_PARAMETERS[network],
  };
}

// Every script and signing key that belongs to the networks other than `network`. Mainnet and its rehearsal must share
// none: the rehearsal's keys are kept on servers, and a payment to a shared address would count on both networks.
function valuesOfOtherNetworks(network, tablesOf) {
  const scripts = new Set(KNOWN_TEST_PARAMETER_VALUES.bitcoinScripts);
  const anchorKeys = new Set();
  for (const other of Object.keys(NETWORK_MINT_PARAMETERS)) {
    if (other === network) continue;
    const { mint, market, upgrade } = tablesOf(other);
    for (const address of [mint.treasuryAddress, mint.voucherPoolAddress, mint.voucherHotPayoutAddress]) {
      if (address) scripts.add(bitcoinAddressToScriptHex(address, other));
    }
    scripts.add(normalized(market.noReferrerPayoutScriptHex));
    anchorKeys.add(normalized(upgrade.anchorNodeSignPkHex));
  }
  return { scripts, anchorKeys };
}

/**
 * Refuse launch, replay and wallet setup of a network with mainnet's rules (mainnet and its rehearsal) until its pinned
 * values are fixed and none of them belongs to another network. The error codes say MAINNET on both.
 * `tables` are the network's parameter tables; only tests pass others, to check a fully configured network.
 */
export function assertMainnetLaunchParameters(config, tables = parameterTablesOf(config?.protocol?.network)) {
  const network = config?.protocol?.network;
  if (!Object.hasOwn(NETWORK_MINT_PARAMETERS, network ?? "") || !hasMainnetRules(network)) return true;
  const otherNetworks = valuesOfOtherNetworks(network, tables.tablesOf ?? parameterTablesOf);

  const mint = config.mint ?? {};
  const referral = config.referral ?? {};
  const market = config.market ?? {};
  const candidateValues = {
    noReferrerRewardOwnerId: [tables.mint.noReferrerRewardOwnerId, referral.no_referrer_reward_owner_id],
    noReferrerRewardViewPkHex: [tables.mint.noReferrerRewardViewPkHex, referral.no_referrer_reward_view_pk_hex],
    treasuryAddress: [tables.mint.treasuryAddress, mint.treasury_address, mint.treasury_script],
    voucherPoolAddress: [
      tables.mint.voucherPoolAddress,
      mint.voucher_pool_address,
      mint.voucher_pool_script,
      mint.voucher_payout_script,
    ],
    voucherHotPayoutAddress: [
      tables.mint.voucherHotPayoutAddress,
      mint.voucher_hot_payout_address,
      mint.voucher_hot_payout_script,
    ],
    noReferrerPayoutScriptHex: [tables.market.noReferrerPayoutScriptHex, market.no_referrer_payout_script],
  };

  for (const field of ["noReferrerRewardOwnerId", "noReferrerRewardViewPkHex"]) {
    for (const value of candidateValues[field]) {
      const normalizedValue = normalized(value);
      if (normalizedValue && TEST_VALUES_BY_FIELD[field].has(normalizedValue)) {
        throw new RangeError(`MAINNET_TEST_PARAMETER_REJECTED: ${field}`);
      }
    }
  }

  for (const [field, values] of Object.entries(candidateValues)) {
    if (field === "noReferrerRewardOwnerId" || field === "noReferrerRewardViewPkHex") continue;
    for (const value of values) {
      const scriptHex = scriptFromCandidate(value, field, network);
      if (scriptHex && (TEST_VALUES_BY_FIELD[field].has(scriptHex) || otherNetworks.scripts.has(scriptHex))) {
        throw new RangeError(`MAINNET_TEST_PARAMETER_REJECTED: ${field}`);
      }
    }
  }

  if (tables.mint.mintReferralMode !== "btc-10pct") {
    throw new TypeError("MAINNET_LAUNCH_PARAMETER_INVALID: mintReferralMode");
  }
  for (const [field, value] of requiredMainnetLaunchValues(tables.mint, tables.market)) {
    if (!normalized(value)) throw new TypeError(`MAINNET_LAUNCH_PARAMETER_UNSET: ${field}`);
  }
  // B1 rule v3: the guardian period cannot work without the genesis anchor node's x-only signing key, and the
  // mainnet guardian period must be enabled.
  const anchorNodeSignPkHex = normalized(tables.upgrade.anchorNodeSignPkHex);
  if (!tables.upgrade.guardianEnabled || !/^[0-9a-f]{64}$/.test(anchorNodeSignPkHex)) {
    throw new TypeError("MAINNET_LAUNCH_PARAMETER_UNSET: anchorNodeSignPkHex");
  }
  if (otherNetworks.anchorKeys.has(anchorNodeSignPkHex)) {
    throw new RangeError("MAINNET_TEST_PARAMETER_REJECTED: anchorNodeSignPkHex");
  }
  assertMainnetLaunchPhase(tables.launchPhase ?? launchPhaseFor(network), {
    mintStartHeight: tables.mint.mintStartHeight,
    blockers: tables.phaseTwoBlockers,
  });
  assertMainnetProofKeys(tables.proofKeys, NETWORK_PROOF_KEY_SET[network]);
  if (!/^[0-9a-f]{64}$/.test(tables.genesisRuleHash ?? MAINNET_GENESIS_RULE_HASH)) {
    throw new TypeError("MAINNET_LAUNCH_PARAMETER_UNSET: genesisRuleHash");
  }
  if (!/^[0-9a-f]{64}$/.test(tables.genesisParameterHash ?? GENESIS_PARAMETER_HASHES[network])) {
    throw new TypeError("MAINNET_LAUNCH_PARAMETER_UNSET: genesisParameterHash");
  }
  return true;
}

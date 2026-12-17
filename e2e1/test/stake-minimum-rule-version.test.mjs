// Project decision: the minimum stake is a fixed amount per network that changes only through a protocol upgrade.
// A STAKE is checked against the table entry of the rule version active at its height (ENCODING.md "Minimum stake by
// rule version").
import test from "node:test";
import assert from "node:assert/strict";
import {
  ATOMIC_PER_ZSAT,
  GENESIS_RULE_VERSION,
  MAX_SUPPORTED_RULE_VERSION,
  MIN_STAKE_ATOMIC,
  NETWORK_MARKET_PARAMETERS,
  NETWORK_MINT_PARAMETERS,
  UNSTAKE_RHO_DOMAIN,
  minimumStakeAtomicForRuleVersion,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { createNodeLedger, registerStakedNode } from "../../packages/zsat-core/src/state/node-ledger.mjs";
import { activeRuleVersionAt } from "../../packages/zsat-core/src/state/upgrade-enforcement.mjs";
import { ruleVersionsFor } from "../../packages/zsat-core/src/params/rule-versions.mjs";

const RULE_VERSIONS = ruleVersionsFor("regtest");

const MAINNET_MINIMUM_ATOMIC = 100_000n * ATOMIC_PER_ZSAT;
const SIGNET_MINIMUM_ATOMIC = 1_000n * ATOMIC_PER_ZSAT;

// A v2 upgrade locked in for activation at height 500. v1 software does not know it; the bounds simulate v2 software.
const V2_ACTIVATION_HEIGHT = 500;
const nodeLedgerWithV2 = {
  ruleVersions: RULE_VERSIONS,
  upgradeVoting: {
    proposals: [{ status: "LOCKED_IN", version: 2, activationHeight: V2_ACTIVATION_HEIGHT, ruleHash: "22".repeat(32) }],
  },
};
const V2_RULE_HASH = "22".repeat(32);
const V2_SOFTWARE_BOUNDS = { genesisVersion: 1, maxSupportedVersion: 2, ruleHashes: new Map([[2, V2_RULE_HASH]]) };

const config = {
  protocol: { network: "regtest" },
  nodes: {
    stake_min_zsat: 100000,
    stake_atomic_zsat: MAINNET_MINIMUM_ATOMIC.toString(),
    unstake_delay_blocks: 2016,
    status_digest_interval_blocks: 144,
    voucher_value_sats: 5000,
    settlement_period_blocks: 1008,
    settlement_multisig_threshold: 3,
    unstake_rho_domain: String(UNSTAKE_RHO_DOMAIN),
    settlement_multisig_participants: 5,
  },
  market: { min_valid_nodes_to_open: 10, open_warmup_blocks: 144, market_remains_open_after_node_drop: true },
};

function testLedger() {
  return createNodeLedger(config, {
    testConfiguration: {
      nodes: { minimumStakeAtomic: MAINNET_MINIMUM_ATOMIC },
      market: { minimumNodes: 10, warmupBlocks: 144 },
      mint: {
        maxShares: NETWORK_MINT_PARAMETERS.regtest.totalShares,
        lockDurationBlocks: NETWORK_MINT_PARAMETERS.regtest.durationBlocks,
      },
    },
  });
}

function stake(ledger, index, stakeAtomic, extra = {}) {
  return registerStakedNode(ledger, {
    stakeTxid: index.toString(16).padStart(2, "0").repeat(32),
    stakeAtomic: stakeAtomic.toString(),
    nodePayoutScriptHex: `5120${index.toString(16).padStart(2, "0").repeat(32)}`,
    nodeSignPk: (index + 100).toString(16).padStart(2, "0").repeat(32),
    unstakeRefundPk: "3",
    unstakeRefundViewPkHex: "04".repeat(32),
    height: 10,
    proofValid: true,
    ...extra,
  });
}

test("rule versions 1, 2 and 3 keep 100,000 ZSAT on mainnet and regtest and 1,000 ZSAT on signet", () => {
  assert.equal(GENESIS_RULE_VERSION, 1);
  assert.equal(MAX_SUPPORTED_RULE_VERSION, 3);
  assert.equal(MIN_STAKE_ATOMIC, MAINNET_MINIMUM_ATOMIC);
  assert.equal(minimumStakeAtomicForRuleVersion("mainnet", 1), MAINNET_MINIMUM_ATOMIC);
  assert.equal(minimumStakeAtomicForRuleVersion("regtest", 1), MAINNET_MINIMUM_ATOMIC);
  assert.equal(minimumStakeAtomicForRuleVersion("signet", 1), SIGNET_MINIMUM_ATOMIC);
  for (const network of ["mainnet", "regtest", "signet"]) {
    assert.equal(minimumStakeAtomicForRuleVersion(network, 1), NETWORK_MARKET_PARAMETERS[network].minimumStakeAtomic);
    assert.equal(minimumStakeAtomicForRuleVersion(network, 2), NETWORK_MARKET_PARAMETERS[network].minimumStakeAtomic);
    assert.equal(minimumStakeAtomicForRuleVersion(network, 3), NETWORK_MARKET_PARAMETERS[network].minimumStakeAtomic);
  }
});

test("the table has no entry for an unknown network or a version this software does not implement", () => {
  for (const ruleVersion of [0, 5, 0xffff, 1.5, "1", 1n, undefined, null]) {
    assert.throws(() => minimumStakeAtomicForRuleVersion("mainnet", ruleVersion), {
      name: "RangeError",
      message: `no mainnet minimum stake for rule version ${ruleVersion}`,
    });
  }
  for (const network of ["testnet", "", null, undefined, "__proto__", "toString"]) {
    assert.throws(() => minimumStakeAtomicForRuleVersion(network, 1), {
      name: "RangeError",
      message: `no minimum stake table for network ${network}`,
    });
  }
});

test("STAKE under rule version 1: exactly the minimum is accepted and one atomic less is rejected", () => {
  const ledger = testLedger();
  assert.throws(() => stake(ledger, 1, MAINNET_MINIMUM_ATOMIC - 1n, { ruleVersion: 1, network: "regtest" }), {
    name: "RangeError",
    message: "stake is below minimum stake",
  });
  assert.equal(ledger.stakes.size, 0);
  const accepted = stake(ledger, 2, MAINNET_MINIMUM_ATOMIC, { ruleVersion: 1, network: "regtest" });
  assert.equal(accepted.stakeAtomic, MAINNET_MINIMUM_ATOMIC.toString());
  // The version is required: a missing one is rejected, not a silent genesis default.
  for (const ruleVersion of [undefined, null, "1"]) {
    assert.throws(() => stake(ledger, 3, MAINNET_MINIMUM_ATOMIC, { ruleVersion, network: "regtest" }), {
      name: "RangeError",
      message: `no minimum stake for rule version ${ruleVersion}`,
    });
  }
  assert.throws(() => stake(ledger, 4, MAINNET_MINIMUM_ATOMIC), {
    name: "RangeError",
    message: "no minimum stake for rule version undefined",
  });
  assert.equal(ledger.stakes.size, 1);
});

test("STAKE reads the table with the version active at its height", () => {
  const ledger = testLedger();
  const before = activeRuleVersionAt(nodeLedgerWithV2, V2_ACTIVATION_HEIGHT - 1, V2_SOFTWARE_BOUNDS);
  const after = activeRuleVersionAt(nodeLedgerWithV2, V2_ACTIVATION_HEIGHT, V2_SOFTWARE_BOUNDS);
  assert.equal(before, 1);
  assert.equal(after, 2);
  assert.equal(
    stake(ledger, 5, MAINNET_MINIMUM_ATOMIC, { ruleVersion: before, network: "regtest" }).stakeTxid,
    "05".repeat(32),
  );
  // Rule version 2 keeps the version 1 amount: exactly the minimum passes and one atomic less fails.
  assert.equal(
    stake(ledger, 6, MAINNET_MINIMUM_ATOMIC, { ruleVersion: after, network: "regtest" }).stakeTxid,
    "06".repeat(32),
  );
  assert.throws(() => stake(ledger, 7, MAINNET_MINIMUM_ATOMIC - 1n, { ruleVersion: after, network: "regtest" }), {
    name: "RangeError",
    message: "stake is below minimum stake",
  });
  // A version without an entry fails instead of silently reusing the genesis amount.
  assert.throws(() => stake(ledger, 8, MAINNET_MINIMUM_ATOMIC, { ruleVersion: 5, network: "regtest" }), {
    name: "RangeError",
    message: "no regtest minimum stake for rule version 5",
  });
  assert.equal(ledger.stakes.size, 2);
});

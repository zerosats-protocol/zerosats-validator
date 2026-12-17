import test from "node:test";
import assert from "node:assert/strict";
import { regtestRuleState } from "../scripts/lib/regtest-rule-state.mjs";
import { createUpgradeVotingState } from "../../packages/zsat-core/src/state/upgrade-voting.mjs";
import { statusRuleState } from "../../packages/zsat-core/src/status-view-raw.mjs";
import { ruleVersionsFor } from "../../packages/zsat-core/src/params/rule-versions.mjs";

const RULE_VERSIONS = ruleVersionsFor("regtest");

test("without a node ledger the regtest rule state is rule version 1, CURRENT, outside the quiet period", () => {
  assert.deepEqual(regtestRuleState(), { ruleVersion: 1, upgrade: { status: "CURRENT", quietPeriod: false } });
});

test("with a replayed node ledger the regtest rule state is what the node reports", () => {
  const nodeLedger = {
    ruleVersions: RULE_VERSIONS,
    stakes: new Map(),
    digests: [],
    params: { digestIntervalBlocks: 144 },
    upgradeVoting: createUpgradeVotingState(),
    upgradeRequired: { V: 3, H: 120 },
    network: "regtest",
  };
  assert.deepEqual(regtestRuleState(nodeLedger, 110), statusRuleState(nodeLedger, 110));
  assert.equal(regtestRuleState(nodeLedger, 110).upgrade.quietPeriod, true);
});

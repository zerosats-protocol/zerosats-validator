// Rule version 2 (docs/rules/zsat-rules-v2.md): no number changes, only the version.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  GENESIS_RULE_VERSION,
  MAX_SUPPORTED_RULE_VERSION,
  NETWORK_MARKET_PARAMETERS,
  minLotPriceSatsForRuleVersion,
  minimumStakeAtomicForRuleVersion,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { HIGHEST_PAYLOAD_RULE_VERSION } from "../../packages/zsat-core/src/params/rule-versions.mjs";
import {
  implementedUpgradeRuleHash,
  implementedUpgradeRuleHashes,
} from "../../packages/zsat-core/src/params/upgrade-rule-hashes.mjs";

const V2_SPEC = new URL("../../docs/rules/zsat-rules-v2.md", import.meta.url);
const V2_RULE_HASH = "ab340f2857215892d8563613ef12e88f242587e9836cd880d20c3e9d9a851bda";

test("this software implements rule version 2 with its pinned hash", () => {
  assert.equal(GENESIS_RULE_VERSION, 1);
  assert.ok(MAX_SUPPORTED_RULE_VERSION >= 2);
  assert.equal(implementedUpgradeRuleHashes().get(2), V2_RULE_HASH);
  assert.equal(implementedUpgradeRuleHash(1), null);
});

// The file in docs/rules is a public copy: it carries a small editorial change, so its SHA-256 is not the
// on-chain rule hash (docs/rules/README.md). The on-chain hash stays pinned as a constant (checked above); this checks
// the public copy against its own published hash and that the README states both.
const V2_PUBLIC_COPY_SHA256 = "eeedc318274847487fce52b96f3785ebd69fe09b487bd2fd2aee81934817a3cf";
const RULES_README = new URL("../../docs/rules/README.md", import.meta.url);

test("the version 2 public specification matches its published hash, and the README lists both hashes", async () => {
  const digest = createHash("sha256")
    .update(await readFile(V2_SPEC))
    .digest("hex");
  assert.equal(digest, V2_PUBLIC_COPY_SHA256);
  assert.equal(implementedUpgradeRuleHash(2), V2_RULE_HASH);
  const readme = await readFile(RULES_README, "utf8");
  assert.match(readme, new RegExp(`\\| 2 \\| \`${V2_RULE_HASH}\` \\| \`${V2_PUBLIC_COPY_SHA256}\` \\|`));
});

test("every per-version table repeats the version 1 values under version 2", () => {
  assert.equal(minLotPriceSatsForRuleVersion(1), 100_000n);
  assert.equal(minLotPriceSatsForRuleVersion(2), 100_000n);
  const expectedStake = { mainnet: 10_000_000_000_000n, regtest: 10_000_000_000_000n, signet: 100_000_000_000n };
  for (const [network, atomic] of Object.entries(expectedStake)) {
    assert.equal(NETWORK_MARKET_PARAMETERS[network].minimumStakeAtomic, atomic);
    assert.equal(minimumStakeAtomicForRuleVersion(network, 1), atomic);
    assert.equal(minimumStakeAtomicForRuleVersion(network, 2), atomic);
  }
  const unknown = HIGHEST_PAYLOAD_RULE_VERSION + 1;
  assert.throws(() => minLotPriceSatsForRuleVersion(unknown), { code: "ERR_RULE_VERSION_TABLE_MISSING" });
  assert.throws(() => minimumStakeAtomicForRuleVersion("signet", unknown), { code: "ERR_RULE_VERSION_TABLE_MISSING" });
});

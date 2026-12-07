// Rule version 3 (docs/rules/zsat-rules-v3.md): no number changes; it changes who can open an
// upgrade proposal (upgrade-voting-v3.test.mjs).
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
import {
  implementedUpgradeRuleHash,
  implementedUpgradeRuleHashes,
} from "../../packages/zsat-core/src/params/upgrade-rule-hashes.mjs";

const V3_SPEC = new URL("../../docs/rules/zsat-rules-v3.md", import.meta.url);
const V2_RULE_HASH = "ab340f2857215892d8563613ef12e88f242587e9836cd880d20c3e9d9a851bda";
const V3_RULE_HASH = "36fff14b61331d81742f552ec30fbcac20e95f36a0e503b7408b6ed43ae0a41d";

test("this software implements rule versions 1, 2 and 3", () => {
  assert.equal(GENESIS_RULE_VERSION, 1);
  assert.equal(MAX_SUPPORTED_RULE_VERSION, 3);
  assert.deepEqual(
    [...implementedUpgradeRuleHashes()],
    [
      [2, V2_RULE_HASH],
      [3, V3_RULE_HASH],
    ],
  );
  assert.equal(implementedUpgradeRuleHash(4), null);
});

// The file in docs/rules is a public copy: it carries a small editorial change, so its SHA-256 is not the
// on-chain rule hash (docs/rules/README.md). The on-chain hash stays pinned as a constant (checked above); this checks
// the public copy against its own published hash and that the README states both.
const V3_PUBLIC_COPY_SHA256 = "3e77ccf4fdb43301f0ce2cf0693c0fd7822062e84d352741c88722da3e993c44";
const RULES_README = new URL("../../docs/rules/README.md", import.meta.url);

test("the version 3 public specification matches its published hash, and the README lists both hashes", async () => {
  const digest = createHash("sha256")
    .update(await readFile(V3_SPEC))
    .digest("hex");
  assert.equal(digest, V3_PUBLIC_COPY_SHA256);
  assert.equal(implementedUpgradeRuleHash(3), V3_RULE_HASH);
  const readme = await readFile(RULES_README, "utf8");
  assert.match(readme, new RegExp(`\\| 3 \\| \`${V3_RULE_HASH}\` \\| \`${V3_PUBLIC_COPY_SHA256}\` \\|`));
});

test("every per-version table repeats the version 1 values under version 3", () => {
  assert.equal(minLotPriceSatsForRuleVersion(3), minLotPriceSatsForRuleVersion(1));
  for (const network of ["mainnet", "regtest", "signet"]) {
    assert.equal(minimumStakeAtomicForRuleVersion(network, 3), NETWORK_MARKET_PARAMETERS[network].minimumStakeAtomic);
  }
  assert.throws(() => minLotPriceSatsForRuleVersion(4), { code: "ERR_RULE_VERSION_TABLE_MISSING" });
  assert.throws(() => minimumStakeAtomicForRuleVersion("signet", 4), { code: "ERR_RULE_VERSION_TABLE_MISSING" });
});

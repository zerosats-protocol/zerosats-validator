import { GENESIS_RULE_VERSION, MAX_SUPPORTED_RULE_VERSION } from "./consensus.mjs";

// Rule hash of every upgrade this software implements, keyed by rule version (spec-upgrade-safety v0.2 item 1: a
// signal is (V, H, rule_hash), and rule_hash is the hash of the new rule specification). An activated proposal counts
// as this software's version V only when its rule_hash equals the entry here; a proposal with the same V and another
// hash is a different rule set, which this software treats like an unknown upgrade. The genesis version has no entry:
// it is never proposed.
const IMPLEMENTED_UPGRADE_RULE_HASHES = new Map([
  // SHA-256 of docs/rules/zsat-rules-v2.md (rule version 2: no number changes; project decision).
  [2, "ab340f2857215892d8563613ef12e88f242587e9836cd880d20c3e9d9a851bda"],
  // SHA-256 of docs/rules/zsat-rules-v3.md (rule version 3: who can open an upgrade proposal; project decision).
  [3, "36fff14b61331d81742f552ec30fbcac20e95f36a0e503b7408b6ed43ae0a41d"],
]);

// SHA-256 of docs/rules/zsat-rules-v4.md, the rules mainnet starts with: rule version 4 is phase one alone, and phase
// two will be version 5. That document names the SHA-256 of docs/rules/zsat-encoding-v4-phase1.md, so this one hash
// pins both. It holds no value of one network, so the rehearsal has the same hash. Neither starts while it is empty.
export const MAINNET_GENESIS_RULE_HASH = "a3dab257cb859fb10b00c25f3ca616996989ad39e4fb76e6a09acd8666aee540";
// SHA-256 of docs/rules/zsat-encoding-v4-phase1.md, as the rules name it. Not reported: the rule hash stands for it.
export const MAINNET_GENESIS_ENCODING_HASH = "11ecd6842f8828d8779770cbc1caca3c61c1a26b71cdb07b334e2ca3b1ac374d";
// SHA-256 of docs/rules/zsat-params-v4-<network>.md: the values version 4 leaves to each network. A network refuses to
// start while its hash is empty, and so while its document has an open value (rules/rule-documents.mjs).
export const GENESIS_PARAMETER_HASHES = Object.freeze({
  mainnet: "",
  rehearsal: "07571388d20c459c555f5d7a9f7f1fa6ba10ab201c0f9c55334e8ecb41e3895e",
});

for (let ruleVersion = GENESIS_RULE_VERSION + 1; ruleVersion <= MAX_SUPPORTED_RULE_VERSION; ruleVersion += 1) {
  if (!/^[0-9a-f]{64}$/.test(IMPLEMENTED_UPGRADE_RULE_HASHES.get(ruleVersion) ?? "")) {
    throw new Error(`implemented rule version ${ruleVersion} has no rule hash`);
  }
}

// The rule hash this software implements for `ruleVersion`, or null for the genesis version and unknown versions.
export function implementedUpgradeRuleHash(ruleVersion) {
  return IMPLEMENTED_UPGRADE_RULE_HASHES.get(ruleVersion) ?? null;
}

// The (version, rule hash) pairs this software implements; replay uses them unless a caller simulates other software.
export function implementedUpgradeRuleHashes() {
  return new Map(IMPLEMENTED_UPGRADE_RULE_HASHES);
}

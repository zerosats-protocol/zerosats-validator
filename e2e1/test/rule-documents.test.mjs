// The documents of rule version 4 (docs/rules) against the code, and the two hashes that identify a network: of the
// rules and of its parameters (rules/rule-documents.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { NETWORK_MINT_PARAMETERS } from "../../packages/zsat-core/src/params/consensus.mjs";
import {
  GENESIS_PARAMETER_HASHES,
  MAINNET_GENESIS_ENCODING_HASH,
  MAINNET_GENESIS_RULE_HASH,
} from "../../packages/zsat-core/src/params/upgrade-rule-hashes.mjs";
import {
  areSameRuleDocuments,
  assertParameterDocumentMatchesCode,
  assertRuleDocuments,
  assertRulesNameEncoding,
  documentSha256,
  readParameterTable,
  ruleDocumentHashesFor,
  ruleDocumentsStatusField,
} from "../../packages/zsat-core/src/rules/rule-documents.mjs";
import { assertNodeRuleDocuments, readRuleDocuments } from "../node-api/rule-document-files.mjs";
import { payloadRuleVersionForBuild } from "../wallet-api/payload-rule-guard.mjs";
import { setWalletNetwork } from "../wallet-api/wallet-network.mjs";

const NETWORKS = Object.keys(GENESIS_PARAMETER_HASHES);
const readRules = (name) => readFile(new URL(`../../docs/rules/${name}.md`, import.meta.url), "utf8");
const isOpen = (text) => /\bTBD\b/.test(text);

test("the rules have no value of one network, and name the encoding document", async () => {
  const { rules, encoding } = await readRuleDocuments("mainnet");
  assertRulesNameEncoding(rules, encoding);
  assert.equal(documentSha256(rules), createHash("sha256").update(rules).digest("hex"));
  assert.deepEqual([isOpen(rules), isOpen(encoding)], [false, false]);
  for (const network of ["mainnet", "rehearsal", "signet", "regtest"]) {
    assert.doesNotMatch(rules, new RegExp(`\\b${network}\\b`, "i"), network);
  }
  // Both texts are final since 2026-12-13.
  assert.equal(documentSha256(rules), MAINNET_GENESIS_RULE_HASH);
  assert.equal(documentSha256(encoding), MAINNET_GENESIS_ENCODING_HASH);
});

// A value the document leaves open is empty in the code, and the other way round, so neither is filled in alone; and
// a hash is pinned only, and at once, when nothing is open.
test("each network's parameter document has the values of the code", async () => {
  assert.deepEqual(
    NETWORKS,
    Object.keys(NETWORK_MINT_PARAMETERS).filter((network) => !["regtest", "signet"].includes(network)),
  );
  for (const network of NETWORKS) {
    const { parameters } = await readRuleDocuments(network);
    assertParameterDocumentMatchesCode(parameters, network);
    assert.equal(GENESIS_PARAMETER_HASHES[network], isOpen(parameters) ? "" : documentSha256(parameters), network);
  }
});

test("the published test chains' parameters are the ones filled-mainnet-loader.mjs sets", async () => {
  const { filledMainnetConfig } = await import("./helpers/filled-mainnet-config.mjs");
  const { mint, market, protocol } = await filledMainnetConfig();
  const text = await readRules("zsat-params-v4-testchains");
  assert.equal(isOpen(text), false);
  const script = (value) => {
    const [, byte] = /^`5120` followed by 32 bytes `([0-9a-f]{2})`$/.exec(value);
    return `5120${byte.repeat(32)}`;
  };
  const values = Object.fromEntries(readParameterTable(text));
  assert.equal(values["Network name"], `\`${protocol.network}\``);
  assert.equal(values["Asset id"], String(protocol.asset_id));
  assert.equal(values["Mint start height `M`"], String(mint.mint_start_height));
  assert.equal(values["Mint duration `D`, in blocks"], mint.lock_duration_blocks.toLocaleString("en-US"));
  assert.equal(script(values["Treasury script"]), mint.treasury_script);
  assert.equal(script(values["Voucher script"]), mint.voucher_payout_script);
  assert.equal(script(values["Voucher hot script"]), mint.voucher_hot_payout_script);
  assert.equal(script(values["No-referrer payout script"]), market.no_referrer_payout_script);
});

test("a parameter document is refused for any value, row or order that is not the code's", async () => {
  const { parameters: text } = await readRuleDocuments("mainnet");
  const refuses = (changed, field) => {
    assert.notEqual(changed, text);
    assert.throws(() => assertParameterDocumentMatchesCode(changed, "mainnet"), {
      code: "RULE_DOCUMENT_MISMATCH",
      field,
    });
  };
  const rows = readParameterTable(text);
  for (const [name, value] of rows) refuses(text.replace(`| ${name} | ${value} |`, `| ${name} | other |`), name);
  const line = ([name, value]) => `| ${name} | ${value} |\n`;
  refuses(text.replace(line(rows.at(-1)), ""), rows.at(-1)[0]);
  refuses(text.replace(line(rows[0]) + line(rows[1]), line(rows[1]) + line(rows[0])), rows[0][0]);
  refuses(text.replace(line(rows.at(-1)), `${line(rows.at(-1))}| Extra | 1 |\n`), "Extra");
  refuses(text.replace("- Rule version: `4`.", "- Rule version: `5`."), "Rule version");
  for (const broken of [
    text.replace("| Parameter | Value |", "| Name | Value |"),
    text.replace(" | 0 |", " | 0 | 1 |"),
  ]) {
    assert.throws(() => readParameterTable(broken), { code: "RULE_DOCUMENT_INVALID" });
  }
});

test("a node starts only with final documents that have the pinned hashes", async () => {
  const pinnedTo = ({ rules, parameters }) => ({
    ruleHash: documentSha256(rules),
    parameterHash: documentSha256(parameters),
  });
  // Final documents, and one with another hash than the pinned one: mainnet-formal-replay.test.mjs.
  const documents = await readRuleDocuments("mainnet");
  const check = (changes, pinned) => {
    const changed = { ...documents, ...changes };
    return () => assertRuleDocuments("mainnet", changed, pinned ?? pinnedTo(changed));
  };
  if (isOpen(documents.parameters)) {
    assert.throws(check({}), { code: "RULE_DOCUMENT_UNSET", field: "parameters" });
  } else {
    assert.doesNotThrow(check({}));
  }
  assert.throws(check({ rules: `${documents.rules}TBD` }), { code: "RULE_DOCUMENT_UNSET", field: "rules" });
  assert.throws(check({ encoding: "TBD" }), { code: "RULE_DOCUMENT_UNSET", field: "encoding" });
  // Without documents there is nothing to check, and no file is read.
  for (const network of ["regtest", "signet"]) {
    assert.equal(ruleDocumentHashesFor(network), null);
    assert.deepEqual(ruleDocumentsStatusField(network), {});
    await assertNodeRuleDocuments(network);
  }
});

// The rules are pinned before the parameters are decided: that alone must not let a network start.
test("a network with open parameters refuses to start, although its rules are pinned", async () => {
  for (const network of NETWORKS) {
    const { parameters } = await readRuleDocuments(network);
    if (!isOpen(parameters)) continue;
    assert.deepEqual(ruleDocumentHashesFor(network), { ruleHash: MAINNET_GENESIS_RULE_HASH, parameterHash: "" });
    await assert.rejects(assertNodeRuleDocuments(network), { code: "RULE_DOCUMENT_UNSET", field: "parameters" });
  }
});

test("a wallet builds nothing on a node with other rules or other parameters", (t) => {
  t.after(() => setWalletNetwork("regtest"));
  const own = { ruleHash: "a1".repeat(32), parameterHash: "a2".repeat(32) };
  assert.equal(areSameRuleDocuments(own, { ...own }), true);
  assert.equal(areSameRuleDocuments(own, { ...own, ruleHash: "a3".repeat(32) }), false);
  assert.equal(areSameRuleDocuments(own, { ...own, parameterHash: "a3".repeat(32) }), false);
  assert.equal(areSameRuleDocuments(own, undefined), false);
  assert.equal(areSameRuleDocuments(null, undefined), true);

  setWalletNetwork("mainnet");
  const view = { ruleVersion: 4, ...ruleDocumentsStatusField("mainnet") };
  assert.equal(payloadRuleVersionForBuild(view, "MINT"), 4);
  for (const ruleDocuments of [
    undefined,
    { ...view.ruleDocuments, ruleHash: "a3".repeat(32) },
    { ...view.ruleDocuments, parameterHash: "a3".repeat(32) },
  ]) {
    for (const [operation, options] of [["MINT"], ["CLAIM", { openInPhaseOne: true }]]) {
      assert.throws(() => payloadRuleVersionForBuild({ ...view, ruleDocuments }, operation, options), {
        code: "RULE_DOCUMENTS_MISMATCH",
      });
    }
  }
  setWalletNetwork("signet");
  assert.equal(payloadRuleVersionForBuild({ ruleVersion: 3 }, "MINT"), 3);
});

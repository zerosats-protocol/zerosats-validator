import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as browserParams from "../src/consensus-browser.mjs";
import * as publicParams from "../src/consensus-params.mjs";
import * as coreParams from "../../packages/zsat-core/src/params/consensus.mjs";
import { checkPublicParams } from "../scripts/check-public-params.mjs";

const e2eRoot = resolve(import.meta.dirname, "..");

function readSource(relativePath) {
  return readFileSync(resolve(e2eRoot, relativePath), "utf8");
}

function checkerInputs(overrides = {}) {
  return {
    coreSource: readSource("../packages/zsat-core/src/params/consensus.mjs"),
    paramsSource: readSource("src/consensus-params.mjs"),
    paramsTypesSource: readSource("src/consensus-params.d.mts"),
    browserSource: readSource("src/consensus-browser.mjs"),
    browserTypesSource: readSource("src/consensus-browser.d.mts"),
    ...overrides,
  };
}

test("mint share parameters are re-exported from core by both frontend entries", () => {
  const names = [
    "MIN_MINT_SHARES_PER_TX",
    "MINT_TOTAL_SUPPLY_ATOMIC",
    "SIGNET_MINT_STAGE_SHARES",
    "MINT_STAGE_SHARES",
    "MINT_TOTAL_SHARES",
    "ZSAT_PER_SHARE",
    "MINT_BASE_SATS_PER_SHARE",
  ];

  for (const name of names) {
    assert.equal(publicParams[name], coreParams[name], name);
    assert.equal(browserParams[name], coreParams[name], name);
  }
});

test("public parameter check allows documented exports and internal-only constants", () => {
  assert.deepEqual(checkPublicParams(checkerInputs()), []);
});

test("public parameter check rejects a new core constant without export or internal-only reason", () => {
  const newCoreConstantFixture = [
    readSource("../packages/zsat-core/src/params/consensus.mjs"),
    "export const NEW_UNEXPORTED_PARAMETER = 1;",
    "",
  ].join("\n");
  const inputs = checkerInputs({
    coreSource: newCoreConstantFixture,
  });

  assert.deepEqual(checkPublicParams(inputs), [
    "NEW_UNEXPORTED_PARAMETER is missing from consensus-params.mjs and internal-only list",
    "NEW_UNEXPORTED_PARAMETER is missing from consensus-params.d.mts",
  ]);
});

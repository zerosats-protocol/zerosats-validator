// Project decision: the minimum lot price and the referral qualifying BUY minimum come from one table keyed by the
// rule version active at the transaction's height (ENCODING.md "Market minimums by rule version").
import test from "node:test";
import assert from "node:assert/strict";
import {
  GENESIS_RULE_VERSION,
  MAX_SUPPORTED_RULE_VERSION,
  MIN_LOT_PRICE_SATS,
  MIN_REFERRAL_QUALIFYING_BUY_SATS,
  minLotPriceSatsForRuleVersion,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { HIGHEST_PAYLOAD_RULE_VERSION } from "../../packages/zsat-core/src/params/rule-versions.mjs";
import { quoteCurrentPriceListingBurn } from "../../packages/zsat-core/src/rules/market-policy.mjs";
import { lotAmountSats } from "../../packages/zsat-core/src/rules/price-ticks.mjs";
import { qualifyReferrerFromBuy } from "../../packages/zsat-core/src/state/market-referrer-qualification.mjs";
import { activeRuleVersionAt } from "../../packages/zsat-core/src/state/upgrade-enforcement.mjs";
import { createFormalReplayCallbacks } from "../src/formal-replay-callbacks.mjs";
import { validateListingTerms } from "../src/market-listing-verifier.mjs";
import { createListingPayload } from "../src/market-payload.mjs";
import { createRefundRecognition } from "../src/market-settlement.mjs";
import config from "../config.json" with { type: "json" };
import { RULE_VERSION_TABLE_ERROR_CODE } from "../../packages/zsat-core/src/params/rule-version-table-error.mjs";
import { ruleVersionsFor } from "../../packages/zsat-core/src/params/rule-versions.mjs";

const RULE_VERSIONS = ruleVersionsFor("regtest");

// 500 ZSAT at 200 sats/ZSAT is exactly 100,000 sats; 499.995 ZSAT is 99,999 sats.
const EXACT_MINIMUM_VALUE_ATOMIC = 50_000_000_000n;
const ONE_SAT_SHORT_VALUE_ATOMIC = 49_999_500_000n;
const UNIT_PRICE_SATS = 200;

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

function lot(valueAtomic) {
  return { valueAtomic: valueAtomic.toString(), unitPriceSats: UNIT_PRICE_SATS };
}

test("the rule version 1, 2 and 3 table entries are 100,000 sats and both exports keep that value", () => {
  assert.equal(GENESIS_RULE_VERSION, 1);
  assert.equal(MAX_SUPPORTED_RULE_VERSION, 3);
  assert.equal(minLotPriceSatsForRuleVersion(1), 100_000n);
  assert.equal(minLotPriceSatsForRuleVersion(2), 100_000n);
  assert.equal(minLotPriceSatsForRuleVersion(3), 100_000n);
  assert.equal(MIN_LOT_PRICE_SATS, 100_000n);
  assert.equal(MIN_REFERRAL_QUALIFYING_BUY_SATS, 100_000n);
});

test("the table has no entry for versions this software does not implement", () => {
  for (const ruleVersion of [0, 5, 0xffff, 1.5, "1", 1n, undefined, null]) {
    assert.throws(() => minLotPriceSatsForRuleVersion(ruleVersion), {
      name: "RangeError",
      message: `no minimum lot price for rule version ${ruleVersion}`,
    });
  }
});

test("the active rule version is the genesis version until a known upgrade activates", () => {
  assert.throws(() => activeRuleVersionAt(undefined, 0), { name: "TypeError" });
  assert.equal(activeRuleVersionAt({ ruleVersions: RULE_VERSIONS, upgradeVoting: { proposals: [] } }, 1_000), 1);
  // v1 software: the locked-in v2 upgrade is unknown, so the version stays 1 at and after its activation height.
  assert.equal(activeRuleVersionAt(nodeLedgerWithV2, V2_ACTIVATION_HEIGHT), 1);
  // Simulated v2 software: version 2 applies from the activation block on, never before it.
  assert.equal(activeRuleVersionAt(nodeLedgerWithV2, V2_ACTIVATION_HEIGHT - 1, V2_SOFTWARE_BOUNDS), 1);
  assert.equal(activeRuleVersionAt(nodeLedgerWithV2, V2_ACTIVATION_HEIGHT, V2_SOFTWARE_BOUNDS), 2);
  assert.equal(activeRuleVersionAt(nodeLedgerWithV2, V2_ACTIVATION_HEIGHT + 1_000, V2_SOFTWARE_BOUNDS), 2);
  assert.throws(() => activeRuleVersionAt(nodeLedgerWithV2, -1), { name: "TypeError" });
});

test("LIST minimum under rule version 1: 100,000 sats passes and 99,999 sats fails", () => {
  assert.equal(lotAmountSats(UNIT_PRICE_SATS, EXACT_MINIMUM_VALUE_ATOMIC), 100_000n);
  assert.equal(lotAmountSats(UNIT_PRICE_SATS, ONE_SAT_SHORT_VALUE_ATOMIC), 99_999n);
  const accepted = quoteCurrentPriceListingBurn({
    currentPrice: UNIT_PRICE_SATS,
    lots: [lot(EXACT_MINIMUM_VALUE_ATOMIC)],
    ruleVersion: 1,
  });
  assert.deepEqual(accepted.burnsAtomic, ["0"]);
  assert.equal(accepted.vPubOutAtomic, "50000000000");
  assert.throws(
    () =>
      quoteCurrentPriceListingBurn({
        currentPrice: UNIT_PRICE_SATS,
        lots: [lot(ONE_SAT_SHORT_VALUE_ATOMIC)],
        ruleVersion: 1,
      }),
    { name: "RangeError", message: "lot 0 is below the minimum lot price" },
  );
  // Wallet quotes omit the version and get the genesis entry.
  assert.throws(
    () => quoteCurrentPriceListingBurn({ currentPrice: UNIT_PRICE_SATS, lots: [lot(ONE_SAT_SHORT_VALUE_ATOMIC)] }),
    { name: "RangeError", message: "lot 0 is below the minimum lot price" },
  );
});

test("LIST minimum reads the table with the version active at the LIST's height", () => {
  const ruleVersion = activeRuleVersionAt(nodeLedgerWithV2, V2_ACTIVATION_HEIGHT, V2_SOFTWARE_BOUNDS);
  assert.equal(ruleVersion, 2);
  // Rule version 2 keeps the version 1 minimum: the same boundary passes and fails.
  const quote = quoteCurrentPriceListingBurn({
    currentPrice: UNIT_PRICE_SATS,
    lots: [lot(EXACT_MINIMUM_VALUE_ATOMIC)],
    ruleVersion,
  });
  assert.equal(quote.vPubOutAtomic, "50000000000");
  assert.throws(
    () =>
      quoteCurrentPriceListingBurn({
        currentPrice: UNIT_PRICE_SATS,
        lots: [lot(ONE_SAT_SHORT_VALUE_ATOMIC)],
        ruleVersion,
      }),
    { name: "RangeError", message: "lot 0 is below the minimum lot price" },
  );
  assert.throws(
    () =>
      quoteCurrentPriceListingBurn({
        currentPrice: UNIT_PRICE_SATS,
        lots: [lot(EXACT_MINIMUM_VALUE_ATOMIC)],
        ruleVersion: 5,
      }),
    { name: "RangeError", message: "no minimum lot price for rule version 5" },
  );
});

// A one-lot LIST of exactly the rule version 1 minimum, with its anchor output.
async function exactMinimumListing() {
  const refund = await createRefundRecognition({ spendSecret: "456", seedHex: "44".repeat(32), viewKeyIndex: 1 });
  const outputs = [{ sats: 330, scriptHex: "0014" + "ab".repeat(20) }];
  const payload = createListingPayload({
    shareTableAtomic: [EXACT_MINIMUM_VALUE_ATOMIC.toString()],
    sharePricesSats: [UNIT_PRICE_SATS],
    currentPrice: UNIT_PRICE_SATS,
    outputs,
    sellerRefundPk: refund.sellerRefundPk,
    sellerRefundViewPkHex: refund.sellerRefundViewPkHex,
    sellerRecognitionCiphertextHex: refund.ciphertextHex,
  });
  return { payload, outputs };
}

test("validateListingTerms passes its rule version to the minimum lot price check", async () => {
  const { payload, outputs } = await exactMinimumListing();
  const terms = (ruleVersion) =>
    validateListingTerms({
      payload,
      outputs,
      allowedRefHeights: [0],
      priceAtRefHeight: () => UNIT_PRICE_SATS,
      ruleVersion,
    });
  const atVersion1 = terms(1);
  assert.equal(atVersion1.valid, true, atVersion1.reason);
  assert.equal(atVersion1.quote.vPubOutAtomic, "50000000000");
  // A version without a table entry, or no version at all, is a software defect: replay stops instead of judging
  // this LIST invalid.
  const unknown = HIGHEST_PAYLOAD_RULE_VERSION + 1;
  assert.throws(() => terms(unknown), {
    name: "RangeError",
    code: RULE_VERSION_TABLE_ERROR_CODE,
    message: `no minimum lot price for rule version ${unknown}`,
  });
  assert.throws(() => terms(undefined), {
    code: RULE_VERSION_TABLE_ERROR_CODE,
    message: "no minimum lot price for rule version undefined",
  });
});

test("the formal replay LIST callback passes context.ruleVersion to the minimum lot price check", async () => {
  const { payload, outputs } = await exactMinimumListing();
  const { verifyListing } = createFormalReplayCallbacks(config);
  const context = (ruleVersion) => ({
    payload,
    tx: { outputs },
    block: { height: V2_ACTIVATION_HEIGHT },
    allowedRefHeights: [0],
    priceAtRefHeight: () => UNIT_PRICE_SATS,
    ruleVersion,
  });
  // If the callback dropped context.ruleVersion, both would fail with "rule version undefined".
  const unknown = HIGHEST_PAYLOAD_RULE_VERSION + 1;
  await assert.rejects(verifyListing(context(unknown)), {
    code: RULE_VERSION_TABLE_ERROR_CODE,
    message: `no minimum lot price for rule version ${unknown}`,
  });
  await assert.rejects(verifyListing(context(0xffff)), {
    code: RULE_VERSION_TABLE_ERROR_CODE,
    message: "no minimum lot price for rule version 65535",
  });
});

test("BUY referral qualification under rule version 1: 100,000 sats qualifies and 99,999 sats does not", () => {
  const ledger = { referrers: new Map() };
  const buy = (buyerPk, grossSats) =>
    qualifyReferrerFromBuy({ ledger, buyerPk, txid: "AA", grossSats, payerBindingKey: null, ruleVersion: 1 });
  assert.equal(buy("1001", 99_999n), false);
  assert.equal(ledger.referrers.has("1001"), false);
  assert.equal(buy("2002", 100_000n), true);
  assert.deepEqual(ledger.referrers.get("2002"), {
    payoutScriptHex: null,
    eligible: true,
    qualification: { type: "BUY", txid: "aa", grossSats: "100000", payerBindingKey: null },
  });
});

test("BUY referral qualification reads the same table with the version active at the BUY's height", () => {
  const ledger = { referrers: new Map() };
  const ruleVersion = activeRuleVersionAt(nodeLedgerWithV2, V2_ACTIVATION_HEIGHT, V2_SOFTWARE_BOUNDS);
  assert.equal(ruleVersion, 2);
  const buy = (buyerPk, grossSats, version) =>
    qualifyReferrerFromBuy({ ledger, buyerPk, txid: "bb", grossSats, payerBindingKey: null, ruleVersion: version });
  assert.equal(buy("3003", 99_999n, ruleVersion), false);
  assert.equal(buy("4004", 100_000n, ruleVersion), true);
  assert.throws(() => buy("5005", 100_000n, 5), {
    name: "RangeError",
    message: "no minimum lot price for rule version 5",
  });
  // The version is required: a missing one is a programming error, not a silent genesis default.
  assert.throws(() => qualifyReferrerFromBuy({ ledger, buyerPk: "3003", txid: "bb", grossSats: 100_000n }), {
    name: "RangeError",
    message: "no minimum lot price for rule version undefined",
  });
  assert.deepEqual([...ledger.referrers.keys()], ["4004"]);
});

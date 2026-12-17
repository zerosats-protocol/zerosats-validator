// A rule version without a table entry is a software defect: LIST, STAKE and BUY all stop replay with the same typed
// error instead of judging one transaction invalid (params/rule-version-table-error.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import {
  minLotPriceSatsForRuleVersion,
  minimumStakeAtomicForRuleVersion,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { HIGHEST_PAYLOAD_RULE_VERSION } from "../../packages/zsat-core/src/params/rule-versions.mjs";
import { RULE_VERSION_TABLE_ERROR_CODE } from "../../packages/zsat-core/src/params/rule-version-table-error.mjs";
import { rethrowVerificationKeyError } from "../../packages/zsat-core/src/rules/verification-key-errors.mjs";
import { qualifyReferrerFromBuy } from "../../packages/zsat-core/src/state/market-referrer-qualification.mjs";
import { createNodeLedger, registerStakedNode } from "../../packages/zsat-core/src/state/node-ledger.mjs";
import config from "../config.json" with { type: "json" };

const UNKNOWN = HIGHEST_PAYLOAD_RULE_VERSION + 1;
const tableError = (message) => ({ name: "RangeError", code: RULE_VERSION_TABLE_ERROR_CODE, message });

test("both tables raise the same typed error for a version or network without an entry", () => {
  assert.equal(RULE_VERSION_TABLE_ERROR_CODE, "ERR_RULE_VERSION_TABLE_MISSING");
  assert.throws(
    () => minLotPriceSatsForRuleVersion(UNKNOWN),
    tableError(`no minimum lot price for rule version ${UNKNOWN}`),
  );
  assert.throws(
    () => minimumStakeAtomicForRuleVersion("signet", UNKNOWN),
    tableError(`no signet minimum stake for rule version ${UNKNOWN}`),
  );
  assert.throws(
    () => minimumStakeAtomicForRuleVersion("testnet", 1),
    tableError("no minimum stake table for network testnet"),
  );
});

test("the per-transaction catches rethrow the table error so replay stops", () => {
  const error = (() => {
    try {
      minLotPriceSatsForRuleVersion(UNKNOWN);
    } catch (caught) {
      return caught;
    }
    return null;
  })();
  assert.throws(
    () => rethrowVerificationKeyError(error),
    tableError(`no minimum lot price for rule version ${UNKNOWN}`),
  );
  // An ordinary validation error still falls through to the transaction-level "invalid" result.
  assert.equal(rethrowVerificationKeyError(new RangeError("stake is below minimum stake")), undefined);
});

test("STAKE and BUY raise the table error for an unknown or missing version", () => {
  const nodeLedger = createNodeLedger(config);
  const stake = (ruleVersion) =>
    registerStakedNode(nodeLedger, {
      stakeTxid: "aa".repeat(32),
      stakeAtomic: "10000000000000",
      nodePayoutScriptHex: `5120${"bb".repeat(32)}`,
      nodeSignPk: "cc".repeat(32),
      unstakeRefundPk: "3",
      unstakeRefundViewPkHex: "04".repeat(32),
      height: 10,
      proofValid: true,
      ruleVersion,
      network: "regtest",
    });
  assert.throws(() => stake(UNKNOWN), tableError(`no regtest minimum stake for rule version ${UNKNOWN}`));
  assert.throws(() => stake(undefined), tableError("no minimum stake for rule version undefined"));
  assert.equal(nodeLedger.stakes.size, 0);

  const ledger = { referrers: new Map() };
  const buy = (ruleVersion) =>
    qualifyReferrerFromBuy({
      ledger,
      buyerPk: "7",
      txid: "dd",
      grossSats: 100_000n,
      payerBindingKey: null,
      ruleVersion,
    });
  assert.throws(() => buy(UNKNOWN), tableError(`no minimum lot price for rule version ${UNKNOWN}`));
  assert.throws(() => buy(undefined), tableError("no minimum lot price for rule version undefined"));
  assert.equal(ledger.referrers.size, 0);
});

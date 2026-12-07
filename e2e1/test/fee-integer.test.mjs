import test from "node:test";
import assert from "node:assert/strict";
import { feeSatsForVsize } from "../../packages/zsat-core/src/rules/fee-rate.mjs";
import { feeSatsNumberForVsize } from "../wallet-api/shared.mjs";

test("wallet fee quotes use exact BigInt multiplication and ceiling division", () => {
  assert.equal(feeSatsForVsize(1.25, 101), 127n);
  assert.equal(feeSatsForVsize(1.5, 405), 608n);
  assert.equal(feeSatsForVsize(9n, 405n), 3645n);
  assert.equal(feeSatsForVsize(2, 21), 42n);
  assert.equal(feeSatsForVsize(1e-7, 1), 1n);
  assert.equal(feeSatsNumberForVsize(1.25, 101), 127);
  assert.throws(() => feeSatsForVsize(0, 10), /positive/);
  assert.throws(() => feeSatsForVsize(1.25, 0), /positive/);
});

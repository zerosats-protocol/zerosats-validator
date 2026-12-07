import test from "node:test";
import assert from "node:assert/strict";
import { payloadHbodyMatches } from "../../packages/zsat-core/src/state/market-payload-validation.mjs";

test("formal DIGEST validation rejects the former stateRoot field", () => {
  const payload = {
    type: "DIGEST",
    height: 7,
    stakeTxid: "11".repeat(32),
    stateRoot: "22".repeat(32),
    sig: "33".repeat(64),
  };
  assert.equal(payloadHbodyMatches(payload, []), false);
});

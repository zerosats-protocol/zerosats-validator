import test from "node:test";
import assert from "node:assert/strict";
import { REQUIRED_NODE_VERSION, assertRequiredNodeVersion } from "../node-api/node-version.mjs";

test("the node accepts only the pinned Node.js release", () => {
  assert.equal(REQUIRED_NODE_VERSION, "v22.23.5");
  assert.doesNotThrow(() => assertRequiredNodeVersion("v22.23.5"));
  assert.throws(() => assertRequiredNodeVersion("v22.22.1"), /requires Node\.js v22\.23\.5, but this is v22\.22\.1/);
  assert.throws(() => assertRequiredNodeVersion("v22.23.50"), /requires Node\.js v22\.23\.5/);
});

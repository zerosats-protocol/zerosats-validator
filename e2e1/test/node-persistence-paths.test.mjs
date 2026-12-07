import test from "node:test";
import assert from "node:assert/strict";

const { validateNodePersistencePaths } = await import("../node-api/node-persistence-paths.mjs");

test("DIGEST persistence requires an explicit absolute state file path", () => {
  assert.throws(
    () =>
      validateNodePersistencePaths({
        enabled: true,
        digestStateFile: "./digest.json",
        relayCarrierIndexFile: "/tmp/index",
      }),
    { code: "DIGEST_STATE_PATH_INVALID" },
  );
  assert.throws(
    () =>
      validateNodePersistencePaths({
        enabled: true,
        digestStateFile: undefined,
        relayCarrierIndexFile: "/tmp/index",
      }),
    { code: "DIGEST_STATE_PATH_INVALID" },
  );
});

test("relay persistence requires an explicit absolute carrier index path", () => {
  assert.throws(
    () =>
      validateNodePersistencePaths({
        enabled: true,
        digestStateFile: "/tmp/digest.json",
        relayCarrierIndexFile: "./index",
      }),
    { code: "RELAY_CARRIER_INDEX_PATH_INVALID" },
  );
  assert.throws(
    () =>
      validateNodePersistencePaths({
        enabled: true,
        digestStateFile: "/tmp/digest.json",
        relayCarrierIndexFile: undefined,
      }),
    { code: "RELAY_CARRIER_INDEX_PATH_INVALID" },
  );
});

test("enabled node persistence returns the two validated absolute paths", () => {
  assert.deepEqual(
    validateNodePersistencePaths({
      enabled: true,
      digestStateFile: "/tmp/digest.json",
      relayCarrierIndexFile: "/tmp/carrier-index",
    }),
    { digestStateFile: "/tmp/digest.json", relayCarrierIndexFile: "/tmp/carrier-index" },
  );
});

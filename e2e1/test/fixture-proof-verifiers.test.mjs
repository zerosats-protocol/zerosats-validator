import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { FIXTURE_VERIFICATION_KEY_PATH } from "../scripts/helpers/fixture-proof-verifiers.mjs";
import { verifyTransferProof } from "../src/market-listing-verifier.mjs";

test("fixture proof verifiers use the current build key and let a missing key throw", async () => {
  assert.equal(
    FIXTURE_VERIFICATION_KEY_PATH,
    resolve(import.meta.dirname, "../build/transfer2x2-referral/verification_key.json"),
  );
  const empty = await mkdtemp(join(tmpdir(), "zsat-fixture-key-"));
  await assert.rejects(
    verifyTransferProof({ network: "regtest", payload: {}, verificationKeyPath: join(empty, "verification_key.json") }),
    (error) => {
      assert.equal(error.code, "ERR_VERIFICATION_KEY_UNREADABLE");
      assert.equal(error.cause.code, "ENOENT");
      return true;
    },
  );
});

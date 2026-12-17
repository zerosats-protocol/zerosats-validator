// The signet verification keys published in e2e1/keys/signet are the ones the consensus pins: a node copies them into
// e2e1/build (README "Circuit keys"), and a key that differs from its pin stops the node at startup.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { VERIFICATION_KEY_CANONICAL_SHA256 } from "../../packages/zsat-core/src/params/consensus.mjs";
import { VERIFICATION_KEY_SHA256 } from "../../packages/zsat-core/src/params/verification-key-files.mjs";
import { canonicalVerificationKeySha256 } from "../../packages/zsat-core/src/rules/protocol-destinations.mjs";

const KEYS = resolve(import.meta.dirname, "../keys/signet");
const CIRCUITS = [
  { directory: "claim-owner", pin: "claimOwner", canonical: true },
  { directory: "transfer2x2-referral", pin: "transfer2x2Referral", canonical: true },
  { directory: "hold", pin: "hold", canonical: false },
];

for (const { directory, pin, canonical } of CIRCUITS) {
  test(`published signet ${directory} verification key matches the pinned hash`, async () => {
    const bytes = await readFile(resolve(KEYS, directory, "verification_key.json"));
    assert.equal(createHash("sha256").update(bytes).digest("hex"), VERIFICATION_KEY_SHA256[pin]);
    if (canonical) {
      const key = JSON.parse(bytes.toString("utf8"));
      assert.equal(canonicalVerificationKeySha256(key), VERIFICATION_KEY_CANONICAL_SHA256[pin]);
    }
  });
}

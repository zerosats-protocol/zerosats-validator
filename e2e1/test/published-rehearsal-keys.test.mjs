// The rehearsal's verification keys published in e2e1/keys/rehearsal are the ones the code pins: a node copies them
// into e2e1/build/rehearsal (docs/REHEARSAL-NODE.md), and a key that differs from its pin stops the node at startup.
import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { verificationKeyCanonicalSha256For } from "../../packages/zsat-core/src/params/consensus.mjs";
import { canonicalVerificationKeySha256 } from "../../packages/zsat-core/src/rules/protocol-destinations.mjs";
import { loadVerificationKey } from "../src/verification-keys.mjs";

const KEYS = resolve(import.meta.dirname, "../keys/rehearsal");

for (const [directory, pin] of [
  ["claim-owner", "claimOwner"],
  ["transfer2x2-referral", "transfer2x2Referral"],
]) {
  test(`published rehearsal ${directory} verification key matches the pinned hashes`, async () => {
    const key = await loadVerificationKey(directory, resolve(KEYS, directory, "verification_key.json"), "rehearsal");
    assert.equal(canonicalVerificationKeySha256(key), verificationKeyCanonicalSha256For("rehearsal")[pin]);
  });
}

test("only verification keys are published for the rehearsal", async () => {
  const files = (await readdir(KEYS, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile());
  assert.deepEqual(
    files.map(({ name }) => name),
    ["verification_key.json", "verification_key.json"],
  );
});

import { resolve } from "node:path";
import { loadVerificationKey } from "../src/verification-keys.mjs";
import { canonicalVerificationKeySha256 } from "../../packages/zsat-core/src/rules/protocol-destinations.mjs";
import { VERIFICATION_KEY_CANONICAL_SHA256 } from "../../packages/zsat-core/src/params/consensus.mjs";

const buildDir = resolve(import.meta.dirname, "../build");
const keyDirectories = ["claim-owner", "transfer2x2-referral", "hold"];
const canonicalPinNames = { "claim-owner": "claimOwner", "transfer2x2-referral": "transfer2x2Referral" };
for (const directory of keyDirectories) {
  const key = await loadVerificationKey(directory, resolve(buildDir, directory, "verification_key.json"), "regtest");
  process.stdout.write(`${directory}: pinned verification key hash matches\n`);
  const pinName = canonicalPinNames[directory];
  if (pinName && canonicalVerificationKeySha256(key) !== VERIFICATION_KEY_CANONICAL_SHA256[pinName]) {
    throw new Error(`${directory}: canonical verification key hash differs from VERIFICATION_KEY_CANONICAL_SHA256`);
  }
}

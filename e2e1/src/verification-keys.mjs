import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { VERIFICATION_KEY_SHA256 } from "../../packages/zsat-core/src/params/consensus.mjs";
import { VERIFICATION_KEY_ERROR_CODES } from "../../packages/zsat-core/src/rules/verification-key-errors.mjs";

const HASH_BY_CIRCUIT = Object.freeze({
  "claim-owner": VERIFICATION_KEY_SHA256.claimOwner,
  "transfer2x2-referral": VERIFICATION_KEY_SHA256.transfer2x2Referral,
  hold: VERIFICATION_KEY_SHA256.hold,
});

export function parseVerifiedVerificationKey(circuit, keyBytes) {
  const expectedHash = HASH_BY_CIRCUIT[circuit];
  if (!expectedHash) throw new TypeError("verification key circuit is not recognized");
  const actualHash = createHash("sha256").update(keyBytes).digest("hex");
  if (actualHash !== expectedHash) {
    const error = new Error(`verification key hash mismatch for ${circuit}`);
    error.code = VERIFICATION_KEY_ERROR_CODES.HASH_MISMATCH;
    throw error;
  }
  try {
    return JSON.parse(keyBytes.toString("utf8"));
  } catch {
    const error = new Error(`verification key JSON is invalid for ${circuit}`);
    error.code = VERIFICATION_KEY_ERROR_CODES.JSON_INVALID;
    throw error;
  }
}

// The pinned key never changes while a node runs, so each (circuit, path) is read, hashed and parsed once.
const verifiedKeys = new Map();

export function loadVerificationKey(circuit, keyPath) {
  const cacheKey = `${circuit}\u0000${keyPath}`;
  let pending = verifiedKeys.get(cacheKey);
  if (!pending) {
    pending = readFile(keyPath).then(
      (keyBytes) => parseVerifiedVerificationKey(circuit, keyBytes),
      (cause) => {
        const error = new Error(`verification key is unreadable for ${circuit}`, { cause });
        error.code = VERIFICATION_KEY_ERROR_CODES.UNREADABLE;
        throw error;
      },
    );
    // A failed load is not cached, so a fixed deployment is picked up on the next call.
    pending.catch(() => verifiedKeys.delete(cacheKey));
    verifiedKeys.set(cacheKey, pending);
  }
  return pending;
}

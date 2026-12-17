import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { verificationKeySha256For } from "../../packages/zsat-core/src/params/verification-key-files.mjs";
import { VERIFICATION_KEY_ERROR_CODES } from "../../packages/zsat-core/src/rules/verification-key-errors.mjs";

const PIN_NAME_BY_CIRCUIT = Object.freeze({
  "claim-owner": "claimOwner",
  "transfer2x2-referral": "transfer2x2Referral",
  hold: "hold",
});

/** Whether the network has a pinned key for the circuit yet. */
export function isVerificationKeyPinned(circuit, network) {
  return Boolean(verificationKeySha256For(network)[PIN_NAME_BY_CIRCUIT[circuit]]);
}

function requirePinnedHash(circuit, network) {
  const pinName = PIN_NAME_BY_CIRCUIT[circuit];
  if (!pinName) throw new TypeError("verification key circuit is not recognized");
  let expectedHash = "";
  let cause;
  try {
    expectedHash = verificationKeySha256For(network)[pinName];
  } catch (error) {
    // A forgotten network is a deployment failure as well: as a plain error, the replay would take it for an invalid
    // proof and reject a valid transaction.
    cause = error;
  }
  if (!expectedHash) {
    const error = new Error(`no verification key is pinned for ${circuit} on ${network}`, { cause });
    error.code = VERIFICATION_KEY_ERROR_CODES.NOT_PINNED;
    throw error;
  }
  return expectedHash;
}

export function parseVerifiedVerificationKey(circuit, keyBytes, network) {
  const expectedHash = requirePinnedHash(circuit, network);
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

// The pinned key never changes while a node runs, so each (network, circuit, path) is read, hashed and parsed once.
const verifiedKeys = new Map();

export async function loadVerificationKey(circuit, keyPath, network) {
  requirePinnedHash(circuit, network);
  const cacheKey = `${network}\u0000${circuit}\u0000${keyPath}`;
  let pending = verifiedKeys.get(cacheKey);
  if (!pending) {
    pending = readFile(keyPath).then(
      (keyBytes) => parseVerifiedVerificationKey(circuit, keyBytes, network),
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

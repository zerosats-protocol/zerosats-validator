import { BN254_SCALAR_MODULUS } from "../params/consensus.mjs";

export function canonicalFieldText(value, label) {
  let number;
  try {
    number = BigInt(value);
  } catch {
    throw new TypeError(`${label} must be a field element`);
  }
  if (number < 0n || number >= BN254_SCALAR_MODULUS) throw new RangeError(`${label} must be a canonical field element`);
  return number.toString();
}

// The claim_owner circuit's public signals in circuit order: claimPayloadHash² mod p, ownerId, claimPayloadHash.
// Provers, the wallet and both verifiers compare against this exact array, position by position.
export function claimOwnerPublicSignals({ ownerId, claimPayloadHash }) {
  const owner = canonicalFieldText(ownerId, "ownerId");
  const hash = canonicalFieldText(claimPayloadHash, "claimPayloadHash");
  const hashSquare = ((BigInt(hash) * BigInt(hash)) % BN254_SCALAR_MODULUS).toString();
  return [hashSquare, owner, hash];
}

export function claimOwnerSignalsMatch(signals, statement) {
  if (!Array.isArray(signals)) return false;
  const expected = claimOwnerPublicSignals(statement);
  return signals.length === expected.length && signals.every((signal, index) => String(signal) === expected[index]);
}

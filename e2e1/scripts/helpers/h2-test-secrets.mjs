// Deterministic test-only wallet seeds shared by the M4 generator and replay checks.
export function h2TestSecret(keyId) {
  if (!Number.isSafeInteger(keyId) || keyId < 0 || keyId > 255) {
    throw new RangeError("test key id must fit one byte");
  }
  const key = new Uint8Array(32);
  key[31] = keyId;
  return key;
}

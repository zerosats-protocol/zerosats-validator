/** Return cryptographically secure bytes from the browser and Node 22 Web Crypto API. */
export function getRandomBytes(length) {
  if (!Number.isSafeInteger(length) || length < 0 || length > 65_536) {
    throw new RangeError("random byte length must be an integer from 0 to 65536");
  }
  const cryptoProvider = globalThis.crypto;
  if (!cryptoProvider || typeof cryptoProvider.getRandomValues !== "function") {
    throw new Error("Web Crypto getRandomValues is unavailable");
  }
  return cryptoProvider.getRandomValues(new Uint8Array(length));
}

export function getRandomBytesHex(length) {
  const bytes = getRandomBytes(length);
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

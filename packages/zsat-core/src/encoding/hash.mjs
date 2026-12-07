import { sha256 } from "@noble/hashes/sha2.js";
import { Bytes } from "./bytes.mjs";

export function createHash(algorithm) {
  if (algorithm !== "sha256") throw new TypeError("only SHA-256 is supported in consensus code");
  const chunks = [];
  return {
    update(value) {
      chunks.push(typeof value === "string" ? Bytes.from(value) : Bytes.from(value));
      return this;
    },
    digest(encoding) {
      const digest = Bytes.from(sha256(Bytes.concat(chunks)));
      return encoding ? digest.toString(encoding) : digest;
    },
  };
}

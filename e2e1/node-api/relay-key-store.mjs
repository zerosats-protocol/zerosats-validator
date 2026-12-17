import * as fs from "node:fs/promises";
import { readFile, stat } from "node:fs/promises";
import { schnorr } from "@noble/curves/secp256k1.js";
import { writeFileAtomically } from "./atomic-file-write.mjs";
import { deriveRelayCarrierSecret } from "./relay-carrier-crypto.mjs";
import { validateRelayCarrierIndexFilePath } from "./node-persistence-paths.mjs";

const MAX_INDEX = 0xffffffffffffffffn;
const KEY_FILE_V2_HEADER = "zsat-relay-carrier-key-v2";

export async function createRelayCarrierKeyProvider({ keyFilePath, seedHex, indexFilePath } = {}) {
  const hasKeyFile = typeof keyFilePath === "string" && keyFilePath.length > 0;
  const hasSeed = typeof seedHex === "string" && seedHex.length > 0;
  if (hasKeyFile && hasSeed) {
    const error = new TypeError("RELAY_CARRIER_KEY_SOURCE_AMBIGUOUS: configure only one relay seed source");
    error.code = "RELAY_CARRIER_KEY_SOURCE_AMBIGUOUS";
    throw error;
  }
  validateRelayCarrierIndexFilePath(indexFilePath);

  let seed;
  let nextIndex;
  if (hasKeyFile) {
    ({ seed, nextIndex } = await loadKeyFileAndIndex(keyFilePath, indexFilePath));
  } else if (hasSeed && /^[0-9a-f]{64}$/.test(seedHex)) {
    seed = Buffer.from(seedHex, "hex");
    nextIndex = await readNextIndex(indexFilePath);
    if (nextIndex === null) throw missingIndexError();
  } else {
    throw new TypeError("relay carrier signing requires ZSAT_RELAY_CARRIER_KEY_FILE or a 32-byte seed");
  }

  let queue = Promise.resolve();
  async function getCarrierKey() {
    const task = queue.then(async () => {
      if (nextIndex > MAX_INDEX) throw new RangeError("relay carrier key index exceeds u64");
      const keyIndex = nextIndex;
      nextIndex += 1n;
      await writeIndexAtomically(indexFilePath, nextIndex);
      return { keyIndex, secretKey: deriveRelayCarrierSecret(seed, keyIndex) };
    });
    queue = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }
  // The secret behind a carrier this node made, by its x-only public key, or null. Ledger rows do not keep the key or
  // its index; a search through every index used so far takes well under a second per thousand.
  getCarrierKey.findSecret = async (publicKeyHex) => {
    for (let keyIndex = nextIndex - 1n; keyIndex >= 0n; keyIndex -= 1n) {
      const secretKey = deriveRelayCarrierSecret(seed, keyIndex);
      if (Buffer.from(schnorr.getPublicKey(secretKey)).toString("hex") === publicKeyHex) return secretKey;
      // Let the node answer requests in between.
      if (keyIndex % 64n === 0n) await new Promise((resolve) => setImmediate(resolve));
    }
    return null;
  };
  return getCarrierKey;
}

export function formatRelayCarrierKeyFile(seed) {
  if (!(seed instanceof Uint8Array) || seed.length !== 32) {
    throw new TypeError("key seed must be exactly 32 bytes");
  }
  return `${KEY_FILE_V2_HEADER}\nseed=${Buffer.from(seed).toString("hex")}\n`;
}

async function loadKeyFileAndIndex(keyFilePath, indexFilePath) {
  const fileInfo = await stat(keyFilePath);
  if ((fileInfo.mode & 0o077) !== 0) throw new Error("relay carrier key file permissions must be 0600");
  const parsed = parseKeyFile(await readFile(keyFilePath, "utf8"));
  const storedIndex = await readNextIndex(indexFilePath);
  if (!parsed.legacy) {
    if (storedIndex === null) throw missingIndexError();
    return { seed: parsed.seed, nextIndex: storedIndex };
  }

  const nextIndex = storedIndex === null || parsed.nextIndex > storedIndex ? parsed.nextIndex : storedIndex;
  await writeIndexAtomically(indexFilePath, nextIndex);
  await writeFileAtomically(fs, keyFilePath, formatRelayCarrierKeyFile(parsed.seed));
  process.stdout.write('{"event":"relay-carrier-key-migrated"}\n');
  return { seed: parsed.seed, nextIndex };
}

function parseKeyFile(contents) {
  const v2Match = /^zsat-relay-carrier-key-v2\nseed=([0-9a-f]{64})\n$/.exec(contents);
  if (v2Match) return { seed: Buffer.from(v2Match[1], "hex"), legacy: false };

  const v1Match = /^zsat-relay-carrier-v1\nseed=([0-9a-f]{64})\nnext_index=(0|[1-9][0-9]*)\n$/.exec(contents);
  if (!v1Match) throw new TypeError("relay carrier key file has an invalid format");
  const nextIndex = BigInt(v1Match[2]);
  if (nextIndex > MAX_INDEX) throw new RangeError("relay carrier key index exceeds u64");
  return { seed: Buffer.from(v1Match[1], "hex"), nextIndex, legacy: true };
}

async function readNextIndex(indexFilePath) {
  let contents;
  try {
    contents = await readFile(indexFilePath, "utf8");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    return null;
  }

  const fileInfo = await stat(indexFilePath);
  if ((fileInfo.mode & 0o077) !== 0) throw new Error("relay carrier index file permissions must be 0600");
  const match = /^zsat-relay-carrier-index-v1\nnext_index=(0|[1-9][0-9]*)\n$/.exec(contents);
  if (!match) throw new TypeError("relay carrier index file has an invalid format");
  const nextIndex = BigInt(match[1]);
  if (nextIndex > MAX_INDEX) throw new RangeError("relay carrier key index exceeds u64");
  return nextIndex;
}

async function writeIndexAtomically(indexFilePath, nextIndex) {
  const contents = `zsat-relay-carrier-index-v1\nnext_index=${nextIndex}\n`;
  await writeFileAtomically(fs, indexFilePath, contents);
}

function missingIndexError() {
  const error = new Error(
    "RELAY_CARRIER_INDEX_MISSING: restore the index file from backup before restarting the relay node",
  );
  error.code = "RELAY_CARRIER_INDEX_MISSING";
  return error;
}

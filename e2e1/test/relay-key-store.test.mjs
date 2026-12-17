import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { schnorr } from "@noble/curves/secp256k1.js";
import { createRelayCarrierKeyProvider, formatRelayCarrierKeyFile } from "../node-api/relay-key-store.mjs";
import { writeFileAtomically } from "../node-api/atomic-file-write.mjs";

const seed = new Uint8Array(32);
seed[0] = 7;

function legacyKeyFile(nextIndex) {
  return `zsat-relay-carrier-v1\nseed=${Buffer.from(seed).toString("hex")}\nnext_index=${nextIndex}\n`;
}

async function withFiles(callback) {
  const directory = await mkdtemp(join(tmpdir(), "zsat-relay-key-"));
  try {
    await callback({
      keyFilePath: join(directory, "carrier.key"),
      indexFilePath: join(directory, "carrier.index"),
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function writeIndex(path, nextIndex) {
  await writeFile(path, `zsat-relay-carrier-index-v1\nnext_index=${nextIndex}\n`, { mode: 0o600 });
}

test("legacy key file migrates its index before deriving from that index", async () => {
  await withFiles(async ({ keyFilePath, indexFilePath }) => {
    await writeFile(keyFilePath, legacyKeyFile(5), { mode: 0o600 });
    const getCarrierKey = await createRelayCarrierKeyProvider({
      keyFilePath,
      indexFilePath,
    });
    assert.equal(await readFile(indexFilePath, "utf8"), "zsat-relay-carrier-index-v1\nnext_index=5\n");
    assert.equal(await readFile(keyFilePath, "utf8"), formatRelayCarrierKeyFile(seed));
    assert.equal((await getCarrierKey()).keyIndex, 5n);
    assert.equal(await readFile(indexFilePath, "utf8"), "zsat-relay-carrier-index-v1\nnext_index=6\n");
  });
});

test("legacy key migration keeps the larger existing index", async () => {
  await withFiles(async ({ keyFilePath, indexFilePath }) => {
    await writeFile(keyFilePath, legacyKeyFile(5), { mode: 0o600 });
    await writeIndex(indexFilePath, 7);
    const getCarrierKey = await createRelayCarrierKeyProvider({
      keyFilePath,
      indexFilePath,
    });
    assert.equal(await readFile(indexFilePath, "utf8"), "zsat-relay-carrier-index-v1\nnext_index=7\n");
    assert.equal((await getCarrierKey()).keyIndex, 7n);
    assert.equal(await readFile(indexFilePath, "utf8"), "zsat-relay-carrier-index-v1\nnext_index=8\n");
  });
});

test("restart completes a migration whose index was written before the key file", async () => {
  await withFiles(async ({ keyFilePath, indexFilePath }) => {
    await writeFile(keyFilePath, legacyKeyFile(5), { mode: 0o600 });
    await writeIndex(indexFilePath, 5);
    const getCarrierKey = await createRelayCarrierKeyProvider({
      keyFilePath,
      indexFilePath,
    });
    assert.equal(await readFile(indexFilePath, "utf8"), "zsat-relay-carrier-index-v1\nnext_index=5\n");
    assert.equal(await readFile(keyFilePath, "utf8"), formatRelayCarrierKeyFile(seed));
    assert.equal((await getCarrierKey()).keyIndex, 5n);
  });
});

test("v2 key file uses the index file and consecutive keys do not repeat", async () => {
  await withFiles(async ({ keyFilePath, indexFilePath }) => {
    await writeFile(keyFilePath, formatRelayCarrierKeyFile(seed), {
      mode: 0o600,
    });
    await writeIndex(indexFilePath, 9);
    const getCarrierKey = await createRelayCarrierKeyProvider({
      keyFilePath,
      indexFilePath,
    });
    const firstKey = await getCarrierKey();
    const secondKey = await getCarrierKey();
    assert.equal(firstKey.keyIndex, 9n);
    assert.equal(secondKey.keyIndex, 10n);
    assert.notDeepEqual(firstKey.secretKey, secondKey.secretKey);
    assert.equal(await readFile(keyFilePath, "utf8"), formatRelayCarrierKeyFile(seed));
    assert.equal(await readFile(indexFilePath, "utf8"), "zsat-relay-carrier-index-v1\nnext_index=11\n");
  });
});

test("v2 key file rejects a missing index with a recovery instruction", async () => {
  await withFiles(async ({ keyFilePath, indexFilePath }) => {
    await writeFile(keyFilePath, formatRelayCarrierKeyFile(seed), { mode: 0o600 });
    await assert.rejects(
      createRelayCarrierKeyProvider({ keyFilePath, indexFilePath }),
      (error) =>
        error.code === "RELAY_CARRIER_INDEX_MISSING" && error.message.includes("restore the index file from backup"),
    );
    await assert.rejects(readFile(indexFilePath), { code: "ENOENT" });
  });
});

test("seedHex mode rejects a missing index", async () => {
  await withFiles(async ({ indexFilePath }) => {
    await assert.rejects(
      createRelayCarrierKeyProvider({ seedHex: "07".repeat(32), indexFilePath }),
      (error) => error.code === "RELAY_CARRIER_INDEX_MISSING",
    );
  });
});

test("truncated and malformed index files fail closed", async () => {
  await withFiles(async ({ keyFilePath, indexFilePath }) => {
    await writeFile(keyFilePath, formatRelayCarrierKeyFile(seed), { mode: 0o600 });
    await writeFile(indexFilePath, "zsat-relay-carrier-index-v1\nnext_index=", { mode: 0o600 });
    await assert.rejects(createRelayCarrierKeyProvider({ keyFilePath, indexFilePath }), /invalid format/);
    await writeFile(indexFilePath, "zsat-relay-carrier-index-v1\nnext_index=01\n", { mode: 0o600 });
    await assert.rejects(createRelayCarrierKeyProvider({ keyFilePath, indexFilePath }), /invalid format/);
  });
});

test("temporary index files are ignored while the normal index remains readable", async () => {
  await withFiles(async ({ keyFilePath, indexFilePath }) => {
    await writeFile(keyFilePath, formatRelayCarrierKeyFile(seed), { mode: 0o600 });
    await writeIndex(indexFilePath, 4);
    await writeFile(`${indexFilePath}.tmp`, "zsat-relay-carrier-index-v1\nnext_index=99\n", { mode: 0o600 });
    const getCarrierKey = await createRelayCarrierKeyProvider({ keyFilePath, indexFilePath });
    assert.equal((await getCarrierKey()).keyIndex, 4n);
    assert.equal(await readFile(indexFilePath, "utf8"), "zsat-relay-carrier-index-v1\nnext_index=5\n");
    assert.equal(await readFile(`${indexFilePath}.tmp`, "utf8"), "zsat-relay-carrier-index-v1\nnext_index=99\n");
  });
});

test("atomic writes sync file, rename, then sync containing directory", async () => {
  const calls = [];
  const fsOperations = {
    async open(path, flags) {
      calls.push(flags === "wx" ? "open:temporary-file" : `open:directory:${path}`);
      return {
        async writeFile() {
          calls.push("write");
        },
        async sync() {
          calls.push("fsync");
        },
        async close() {
          calls.push("close");
        },
      };
    },
    async rename() {
      calls.push("rename");
    },
  };
  await writeFileAtomically(fsOperations, "/data/carrier.index", "contents");
  assert.deepEqual(calls, [
    "open:temporary-file",
    "write",
    "fsync",
    "close",
    "rename",
    "open:directory:/data",
    "fsync",
    "close",
  ]);
});

test("key file and seed environment sources are rejected together", async () => {
  await withFiles(async ({ keyFilePath, indexFilePath }) => {
    await writeFile(keyFilePath, formatRelayCarrierKeyFile(seed), {
      mode: 0o600,
    });
    await assert.rejects(
      createRelayCarrierKeyProvider({
        keyFilePath,
        seedHex: "07".repeat(32),
        indexFilePath,
      }),
      (error) => error.code === "RELAY_CARRIER_KEY_SOURCE_AMBIGUOUS",
    );
  });
});

test("key file mode requires an absolute persistent index path", async () => {
  await withFiles(async ({ keyFilePath }) => {
    await writeFile(keyFilePath, formatRelayCarrierKeyFile(seed), {
      mode: 0o600,
    });
    await assert.rejects(createRelayCarrierKeyProvider({ keyFilePath }), /RELAY_CARRIER_INDEX_PATH_INVALID/);
  });
});

test("carrier key store rejects group-readable secret files", async () => {
  await withFiles(async ({ keyFilePath, indexFilePath }) => {
    await writeFile(keyFilePath, formatRelayCarrierKeyFile(seed), {
      mode: 0o644,
    });
    await assert.rejects(createRelayCarrierKeyProvider({ keyFilePath, indexFilePath }), /permissions must be 0600/);
  });
});

test("a carrier's secret is found again by its public key, and a stranger's is not", async () => {
  await withFiles(async ({ indexFilePath }) => {
    const options = { seedHex: Buffer.from(seed).toString("hex"), indexFilePath };
    await writeIndex(indexFilePath, 0);
    const getCarrierKey = await createRelayCarrierKeyProvider(options);
    const first = await getCarrierKey();
    for (let count = 0; count < 70; count += 1) await getCarrierKey();
    const publicKeyHex = (secretKey) => Buffer.from(schnorr.getPublicKey(secretKey)).toString("hex");
    const restarted = await createRelayCarrierKeyProvider(options);
    assert.deepEqual(await restarted.findSecret(publicKeyHex(first.secretKey)), first.secretKey);
    const stranger = new Uint8Array(32).fill(9);
    assert.equal(await restarted.findSecret(publicKeyHex(stranger)), null);
    // The search takes no index.
    assert.equal((await restarted()).keyIndex, 71n);
  });
});

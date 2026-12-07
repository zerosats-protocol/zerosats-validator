// E2BIG (frontend report, coordinator 2026-11-01): a chain past the 12,096-block MINT window must extract without
// putting its block list on the command line, and the manifest path must give exactly the old per-block output.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { extractMarketBlocks } from "../src/market-chain-replay.mjs";

const root = resolve(import.meta.dirname, "..");
const LONG_CHAIN_BLOCKS = 13_001;
const REGTEST_BITS = 0x207fffff;
const doubleSha = (bytes) => createHash("sha256").update(createHash("sha256").update(bytes).digest()).digest();

// A one-coinbase block whose header meets the regtest target; the coinbase script carries the height.
function fakeBlock(height, previousHashInternal) {
  const heightBytes = Buffer.alloc(4);
  heightBytes.writeUInt32LE(height);
  const coinbase = Buffer.concat([
    Buffer.from("01000000", "hex"),
    Buffer.from([1]),
    Buffer.alloc(32),
    Buffer.from("ffffffff", "hex"),
    Buffer.from([heightBytes.length]),
    heightBytes,
    Buffer.from("ffffffff", "hex"),
    Buffer.from([1]),
    Buffer.alloc(8),
    Buffer.from([1, 0x51]),
    Buffer.alloc(4),
  ]);
  const merkleRoot = doubleSha(coinbase);
  for (let nonce = 0; ; nonce += 1) {
    const header = Buffer.alloc(80);
    header.writeUInt32LE(1, 0);
    previousHashInternal.copy(header, 4);
    merkleRoot.copy(header, 36);
    header.writeUInt32LE(1_700_000_000 + height, 68);
    header.writeUInt32LE(REGTEST_BITS, 72);
    header.writeUInt32LE(nonce, 76);
    const hashInternal = doubleSha(header);
    // The regtest target is 0x7fffff << 232: the top byte of the little-endian hash must stay below 0x80.
    if (hashInternal[31] < 0x80) return { raw: Buffer.concat([header, Buffer.from([1]), coinbase]), hashInternal };
  }
}

function writeFakeChain(directory, count) {
  const files = [];
  let previous = Buffer.alloc(32);
  let genesisHash = null;
  for (let height = 0; height < count; height += 1) {
    const { raw, hashInternal } = fakeBlock(height, previous);
    const path = join(directory, `chain-${String(height).padStart(6, "0")}.bin`);
    writeFileSync(path, raw);
    files.push({ height, path });
    if (height === 0) genesisHash = Buffer.from(hashInternal).reverse().toString("hex");
    previous = hashInternal;
  }
  return { files, genesisHash };
}

test("a chain longer than 13,000 blocks extracts through the manifest, every block in order", () => {
  const directory = mkdtempSync(join(tmpdir(), "zsat-long-chain-"));
  try {
    const { files, genesisHash } = writeFakeChain(directory, LONG_CHAIN_BLOCKS);
    const blocks = extractMarketBlocks(files, genesisHash);
    assert.equal(blocks.length, LONG_CHAIN_BLOCKS);
    assert.deepEqual(
      blocks.map((block) => block.height),
      files.map((file) => file.height),
    );
    assert.equal(blocks[0].block_hash, genesisHash);
    for (let index = 1; index < blocks.length; index += 1) {
      assert.equal(blocks[index].previous_hash, blocks[index - 1].block_hash, `link at height ${index}`);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the manifest extraction prints exactly what the per-block arguments printed", () => {
  const directory = mkdtempSync(join(tmpdir(), "zsat-manifest-equal-"));
  try {
    const { files, genesisHash } = writeFakeChain(directory, 200);
    const extractor = resolve(root, "scripts/extract_chain_transactions.py");
    const perBlockArguments = files.flatMap(({ height, path }) => ["--block", String(height), path]);
    const manifestPath = join(directory, "blocks.json");
    writeFileSync(manifestPath, JSON.stringify(files));
    const run = (extra) =>
      spawnSync("python3", [extractor, "--genesis-hash", genesisHash, ...extra], { cwd: root, encoding: "utf8" });
    const perBlock = run(perBlockArguments);
    const manifest = run(["--manifest", manifestPath]);
    assert.equal(perBlock.status, 0, perBlock.stderr);
    assert.equal(manifest.status, 0, manifest.stderr);
    assert.equal(manifest.stdout, perBlock.stdout);
    assert.equal(JSON.parse(manifest.stdout).blocks.length, 200);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { btcTextToSats, createBitcoindBlockSource } from "../node-api/bitcoind-block-source.mjs";
import { extractMarketBlocks, partitionBlockFiles } from "../src/market-chain-replay.mjs";

const fixture = new URL("../fixtures/m3-strict-mini-final-v10/", import.meta.url);
const config = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));
const genesisHash = config.protocol.bitcoin_regtest_genesis_hash;
const blockPath = (height) => new URL(`chain-${String(height).padStart(6, "0")}.bin`, fixture).pathname;

test("BTC amounts printed by Bitcoin Core convert to satoshis exactly", () => {
  assert.equal(btcTextToSats("0"), 0n);
  assert.equal(btcTextToSats("0.00000001"), 1n);
  assert.equal(btcTextToSats("0.1"), 10_000_000n);
  assert.equal(btcTextToSats("21000000.00000000"), 2_100_000_000_000_000n);
  assert.equal(btcTextToSats("12.3456789"), 1_234_567_890n);
  for (const bad of ["-1", "0.000000001", "1e-8", "01.0", "", "1.", "abc"]) {
    assert.throws(() => btcTextToSats(bad), /CHAIN_SYNC_ERROR/, bad);
  }
});

test("13,001 block paths are partitioned into bounded extraction batches", () => {
  const files = Array.from({ length: 13_001 }, (unused, height) => ({
    height,
    path: `/fixture/blocks/${height}.bin`,
  }));
  const batches = partitionBlockFiles(files);
  assert.deepEqual(
    batches.map((batch) => batch.length),
    [...Array(26).fill(500), 1],
  );
  assert.deepEqual(batches.flat(), files);
});

test("manifest extraction emits byte-identical JSON to the old one-block argument form", async () => {
  const rawPath = blockPath(0);
  const scriptPath = new URL("../scripts/extract_chain_transactions.py", import.meta.url).pathname;
  const argumentsRun = spawnSync("python3", [scriptPath, "--genesis-hash", genesisHash, "--block", "0", rawPath], {
    encoding: "utf8",
  });
  const manifestRun = spawnSync("python3", [scriptPath, "--genesis-hash", genesisHash, "--manifest", "-"], {
    encoding: "utf8",
    input: JSON.stringify([{ height: 0, path: rawPath }]),
  });
  assert.equal(argumentsRun.status, 0, argumentsRun.stderr);
  assert.equal(manifestRun.status, 0, manifestRun.stderr);
  assert.equal(manifestRun.stdout, argumentsRun.stdout);
});

test("market extraction replays more than 13,000 linked blocks through bounded manifests", () => {
  const outputDirectory = mkdtempSync(join(tmpdir(), "zsat-long-block-chain-"));
  const generator = `
import hashlib
import pathlib
import sys

source = pathlib.Path(sys.argv[1]).read_bytes()
output = pathlib.Path(sys.argv[2])
count = int(sys.argv[3])
header = bytearray(source[:80])
transactions = source[80:]
double_sha = lambda value: hashlib.sha256(hashlib.sha256(value).digest()).digest()
target_bits = int.from_bytes(header[72:76], "little")
exponent, mantissa = target_bits >> 24, target_bits & 0x007fffff
target = mantissa << (8 * (exponent - 3))
previous_hash = double_sha(header)[::-1].hex()

for height in range(1, count):
    header[4:36] = bytes.fromhex(previous_hash)[::-1]
    header[68:72] = (int.from_bytes(header[68:72], "little") + 1).to_bytes(4, "little")
    nonce = 0
    while True:
        header[76:80] = nonce.to_bytes(4, "little")
        block_hash_bytes = double_sha(header)
        if int.from_bytes(block_hash_bytes, "little") <= target:
            break
        nonce += 1
    pathlib.Path(output, f"chain-{height:05d}.bin").write_bytes(header + transactions)
    previous_hash = block_hash_bytes[::-1].hex()
`;
  const generated = spawnSync("python3", ["-c", generator, blockPath(0), outputDirectory, "13001"], {
    encoding: "utf8",
  });
  assert.equal(generated.status, 0, generated.stderr);
  const files = [
    { height: 0, path: blockPath(0) },
    ...Array.from({ length: 13_000 }, (_, offset) => ({
      height: offset + 1,
      path: resolve(outputDirectory, `chain-${String(offset + 1).padStart(5, "0")}.bin`),
    })),
  ];
  try {
    const blocks = extractMarketBlocks(files, genesisHash);
    assert.equal(blocks.length, 13_001);
    assert.equal(blocks[0].height, 0);
    assert.equal(blocks.at(-1).height, 13_000);
    assert.equal(blocks.at(-1).previous_hash, blocks.at(-2).block_hash);
    assert.equal(new Set(blocks.map((block) => block.block_hash)).size, 13_001);
  } finally {
    rmSync(outputDirectory, { recursive: true, force: true });
  }
});

test("a block fetched alone from its height matches contiguous extraction and carries RPC prevouts", async () => {
  const contiguous = extractMarketBlocks(
    Array.from({ length: 212 }, (unused, height) => ({ height, path: blockPath(height) })),
    genesisHash,
  );
  const target = contiguous.find((block) => block.height > 0 && block.transactions.some((tx) => tx.zsat_payload_hex));
  assert.ok(target, "the fixture has its first protocol transaction at height 210");
  const prevoutFor = (txIndex, inputIndex) => ({
    value: `0.${String(1000 + txIndex * 10 + inputIndex).padStart(8, "0")}`,
    scriptPubKey: { hex: `0014${String(txIndex).padStart(2, "0").repeat(20)}` },
  });
  const rawBlockHex = (await readFile(blockPath(target.height))).toString("hex");
  const rpc = {
    getBlockCount: async () => target.height,
    getBlockHash: async (height) => contiguous[height].block_hash,
    getRawBlock: async () => rawBlockHex,
    getBlockWithPrevouts: async () => ({
      previousblockhash: target.previous_hash,
      tx: target.transactions.map((tx, txIndex) => ({
        txid: tx.txid,
        vin: tx.inputs.map((input, inputIndex) =>
          txIndex === 0 ? { coinbase: "03" } : { prevout: prevoutFor(txIndex, inputIndex) },
        ),
      })),
    }),
  };
  const fetched = await createBitcoindBlockSource({ rpc, genesisHash }).getMarketBlock(target.height);
  assert.equal(fetched.height, target.height);
  assert.equal(fetched.hash, target.block_hash);
  assert.deepEqual(
    fetched.transactions.map((tx) => [tx.txid, tx.zsat_payload_hex]),
    target.transactions.map((tx) => [tx.txid, tx.zsat_payload_hex]),
  );
  assert.equal(fetched.transactions[0].inputs[0].prevout, undefined);
  const firstSpend = fetched.transactions[1].inputs[0];
  assert.deepEqual(firstSpend.prevout, { sats: 1010n, scriptHex: `0014${"01".repeat(20)}` });

  const withVerbose = (edit) => ({
    ...rpc,
    getBlockWithPrevouts: async () => {
      const verbose = await rpc.getBlockWithPrevouts();
      edit(verbose);
      return verbose;
    },
  });
  const missingPrevout = withVerbose((verbose) => {
    delete verbose.tx[1].vin[0].prevout;
  });
  await assert.rejects(
    createBitcoindBlockSource({ rpc: missingPrevout, genesisHash }).getMarketBlock(target.height),
    /CHAIN_SYNC_ERROR: prevout missing for /,
  );
  const extraInput = withVerbose((verbose) => verbose.tx[1].vin.push({ prevout: prevoutFor(1, 9) }));
  await assert.rejects(
    createBitcoindBlockSource({ rpc: extraInput, genesisHash }).getMarketBlock(target.height),
    /CHAIN_SYNC_ERROR: input count differs between RPC views/,
  );

  const wrongParent = { ...rpc, getBlockWithPrevouts: async () => ({ previousblockhash: "00".repeat(32), tx: [] }) };
  await assert.rejects(
    createBitcoindBlockSource({ rpc: wrongParent, genesisHash }).getMarketBlock(target.height),
    /does not link to the given previous hash/,
  );
});

// An RPC view of the fixture chain: raw blocks, hashes and verbose prevouts for every height up to tipHeight.
function fixtureRpc(contiguous, rawBlocks, tipHeight) {
  const verboseFor = (block) => ({
    previousblockhash: block.previous_hash,
    tx: block.transactions.map((tx, txIndex) => ({
      txid: tx.txid,
      vin: tx.inputs.map((input, inputIndex) =>
        txIndex === 0
          ? { coinbase: "03" }
          : { prevout: { value: `0.${String(inputIndex + 1).padStart(8, "0")}`, scriptPubKey: { hex: "51024e73" } } },
      ),
    })),
  });
  const byHash = new Map(contiguous.map((block) => [block.block_hash, block]));
  const calls = { getRawBlock: 0 };
  return {
    calls,
    getBlockCount: async () => tipHeight,
    getBlockHash: async (height) => contiguous[height].block_hash,
    getRawBlock: async (hash) => {
      calls.getRawBlock += 1;
      return rawBlocks.get(byHash.get(hash).height);
    },
    getBlockWithPrevouts: async (hash) => verboseFor(byHash.get(hash)),
  };
}

test("batched extraction gives exactly the blocks one-by-one extraction gives, at any batch size", async () => {
  const tipHeight = 211;
  const files = Array.from({ length: tipHeight + 1 }, (unused, height) => ({ height, path: blockPath(height) }));
  const contiguous = extractMarketBlocks(files, genesisHash);
  const rawBlocks = new Map();
  for (const { height, path } of files) rawBlocks.set(height, (await readFile(path)).toString("hex"));
  const serialize = (block) => JSON.stringify(block, (key, value) => (typeof value === "bigint" ? `${value}n` : value));
  const runs = {};
  for (const batchSize of [1, 7, 200]) {
    const rpc = fixtureRpc(contiguous, rawBlocks, tipHeight);
    const source = createBitcoindBlockSource({ rpc, genesisHash, batchSize });
    const blocks = [];
    for (let height = 150; height <= tipHeight; height++) blocks.push(serialize(await source.getMarketBlock(height)));
    runs[batchSize] = blocks;
    // Every block is read from the node exactly once whatever the batch size.
    assert.equal(rpc.calls.getRawBlock, tipHeight - 150 + 1);
  }
  assert.deepEqual(runs[7], runs[1]);
  assert.deepEqual(runs[200], runs[1]);
  assert.equal(JSON.parse(runs[1].at(-1)).hash, contiguous[tipHeight].block_hash);
});

test("a block replaced after its batch was extracted is fetched again, not served from the batch", async () => {
  const tipHeight = 211;
  const files = Array.from({ length: tipHeight + 1 }, (unused, height) => ({ height, path: blockPath(height) }));
  const contiguous = extractMarketBlocks(files, genesisHash);
  const rawBlocks = new Map();
  for (const { height, path } of files) rawBlocks.set(height, (await readFile(path)).toString("hex"));
  const rpc = fixtureRpc(contiguous, rawBlocks, tipHeight);
  const source = createBitcoindBlockSource({ rpc, genesisHash, batchSize: 50 });
  await source.getMarketBlock(160);
  assert.equal(rpc.calls.getRawBlock, 50);
  // The chain now reports another hash at 161: the extracted copy no longer matches, so the source reads the block
  // under that hash again instead of returning the batch copy (here the node cannot serve it).
  const realHash = contiguous[161].block_hash;
  const requested = [];
  const getRawBlock = rpc.getRawBlock;
  rpc.getRawBlock = async (hash) => {
    requested.push(hash);
    if (hash === "ff".repeat(32)) throw new Error("block not found");
    return getRawBlock(hash);
  };
  rpc.getBlockHash = async (height) => (height === 161 ? "ff".repeat(32) : contiguous[height].block_hash);
  await assert.rejects(source.getMarketBlock(161), /block not found/);
  assert.deepEqual(requested, ["ff".repeat(32)]);
  // Once the chain reports the batch's hash again, the batch copy is valid and is served without another read.
  rpc.getBlockHash = async (height) => contiguous[height].block_hash;
  const block = await source.getMarketBlock(161);
  assert.equal(block.hash, realHash);
  assert.deepEqual(requested, ["ff".repeat(32)]);
});

test("a range whose blocks stop linking up is retried one block at a time; other errors are raised", async () => {
  const tipHeight = 211;
  const files = Array.from({ length: tipHeight + 1 }, (unused, height) => ({ height, path: blockPath(height) }));
  const contiguous = extractMarketBlocks(files, genesisHash);
  const rawBlocks = new Map();
  for (const { height, path } of files) rawBlocks.set(height, (await readFile(path)).toString("hex"));
  // Height 170 is served as block 100's bytes, as if the chain changed while the range was read.
  const brokenAt = 170;
  const rpc = fixtureRpc(contiguous, rawBlocks, tipHeight);
  const getRawBlock = rpc.getRawBlock;
  rpc.getRawBlock = async (hash) => {
    if (hash !== contiguous[brokenAt].block_hash) return getRawBlock(hash);
    rpc.calls.getRawBlock += 1;
    return rawBlocks.get(100);
  };
  const source = createBitcoindBlockSource({ rpc, genesisHash, batchSize: 50 });
  const block = await source.getMarketBlock(160);
  assert.equal(block.hash, contiguous[160].block_hash);
  // 50 reads for the broken range, then 1 for the retry of 160 alone.
  assert.equal(rpc.calls.getRawBlock, 51);

  const failing = fixtureRpc(contiguous, rawBlocks, tipHeight);
  failing.getBlockWithPrevouts = async () => {
    throw new Error("RPC unavailable");
  };
  await assert.rejects(
    createBitcoindBlockSource({ rpc: failing, genesisHash, batchSize: 50 }).getMarketBlock(160),
    /RPC unavailable/,
  );
});

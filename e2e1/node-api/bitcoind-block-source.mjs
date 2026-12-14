// Block source for the chain follower backed by the local Bitcoin Core. Each block goes through the one chain
// extractor (extract_chain_transactions.py) for its protocol payloads; the inputs' previous outputs come from
// getblock verbosity 3, so the node needs no UTXO index for coins created before its start height.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hexToBytes } from "@noble/hashes/utils.js";
import { extractMarketBlocks } from "../src/market-chain-replay.mjs";

const BTC_AMOUNT_PATTERN = /^(0|[1-9][0-9]{0,7})(?:\.([0-9]{1,8}))?$/;
const SATS_PER_BTC = 100_000_000n;

// Bitcoin Core prints amounts in BTC with at most eight decimals; this converts the printed text exactly.
export function btcTextToSats(text) {
  const match = BTC_AMOUNT_PATTERN.exec(String(text));
  if (!match) throw new RangeError(`CHAIN_SYNC_ERROR: ${text} is not a BTC amount`);
  return BigInt(match[1]) * SATS_PER_BTC + BigInt((match[2] ?? "").padEnd(8, "0"));
}

function attachPrevouts(marketBlock, verboseBlock) {
  if (verboseBlock.tx.length !== marketBlock.transactions.length) {
    throw new Error(`CHAIN_SYNC_ERROR: block ${marketBlock.height} transaction count differs between RPC views`);
  }
  marketBlock.transactions.forEach((tx, txIndex) => {
    const verboseTx = verboseBlock.tx[txIndex];
    if (verboseTx.txid !== tx.txid) throw new Error(`CHAIN_SYNC_ERROR: transaction order differs at ${txIndex}`);
    if (!Array.isArray(verboseTx.vin) || verboseTx.vin.length !== tx.inputs.length) {
      throw new Error(`CHAIN_SYNC_ERROR: input count differs between RPC views for ${tx.txid}`);
    }
    tx.inputs.forEach((input, inputIndex) => {
      const vin = verboseTx.vin[inputIndex];
      // Only the coinbase input has no previous output; any other missing prevout is an incomplete RPC answer.
      if (vin.coinbase !== undefined) return;
      if (!vin.prevout) throw new Error(`CHAIN_SYNC_ERROR: prevout missing for ${tx.txid}:${inputIndex}`);
      input.prevout = vin.prevout;
    });
  });
}

// Blocks extracted per Python run while catching up; one run per block made a 12,096-block catch-up take minutes.
export const DEFAULT_BLOCK_BATCH_SIZE = 200;
// A batch also ends once its raw blocks reach this size: the node holds the whole batch in memory several times over
// (previous outputs, the extractor's JSON text, the parsed blocks), and a block count says nothing about that.
export const DEFAULT_BLOCK_BATCH_BYTES = 8_000_000;
// The extractor's messages when blocks in a range do not link up: the chain changed while the range was read.
const LINKAGE_ERROR = /raw block linkage mismatch|does not link to the given previous hash/;

// Only what attachPrevouts needs from getblock verbosity 3, so a batch does not hold every full verbose block. The
// amount is converted here, not later: its text is a slice of the RPC answer, and one kept slice keeps the whole
// answer (several times the block's size) in memory.
function prevoutView(verboseBlock) {
  return {
    previousblockhash: verboseBlock.previousblockhash,
    tx: verboseBlock.tx.map((tx) => ({
      txid: tx.txid,
      vin: Array.isArray(tx.vin)
        ? tx.vin.map((vin) =>
            vin.coinbase !== undefined
              ? { coinbase: vin.coinbase }
              : {
                  prevout: vin.prevout && {
                    sats: btcTextToSats(vin.prevout.value),
                    scriptHex: String(vin.prevout.scriptPubKey.hex),
                  },
                },
          )
        : tx.vin,
    })),
  };
}

export function createBitcoindBlockSource({
  rpc,
  genesisHash,
  batchSize = DEFAULT_BLOCK_BATCH_SIZE,
  batchBytes = DEFAULT_BLOCK_BATCH_BYTES,
}) {
  if (typeof genesisHash !== "string" || !/^[0-9a-f]{64}$/.test(genesisHash)) {
    throw new TypeError("block source needs the network genesis hash");
  }
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw new RangeError("batchSize must be a positive integer");
  if (!Number.isSafeInteger(batchBytes) || batchBytes < 1)
    throw new RangeError("batchBytes must be a positive integer");
  // Blocks extracted ahead of the follower, by height. An entry is used only while its hash is still the chain's
  // hash at that height, so a reorg between extraction and use refetches instead of applying a stale block.
  const extracted = new Map();

  async function extractRange(firstHeight, firstHash, lastHeight) {
    const directory = await mkdtemp(join(tmpdir(), "zsat-block-"));
    try {
      const fetched = [];
      let fetchedBytes = 0;
      for (let height = firstHeight; height <= lastHeight && fetchedBytes < batchBytes; height++) {
        const hash = height === firstHeight ? firstHash : await rpc.getBlockHash(height);
        const [rawBlockHex, verboseBlock] = await Promise.all([rpc.getRawBlock(hash), rpc.getBlockWithPrevouts(hash)]);
        const path = join(directory, `${height}.bin`);
        const rawBlock = hexToBytes(rawBlockHex);
        fetchedBytes += rawBlock.length;
        await writeFile(path, rawBlock);
        fetched.push({ height, hash, path, prevouts: prevoutView(verboseBlock) });
      }
      const marketBlocks = extractMarketBlocks(
        fetched.map(({ height, path }) => ({ height, path })),
        genesisHash,
        { firstBlockPreviousHash: firstHeight === 0 ? null : fetched[0].prevouts.previousblockhash },
      );
      if (marketBlocks.length !== fetched.length) {
        throw new Error(`CHAIN_SYNC_ERROR: extractor returned ${marketBlocks.length} of ${fetched.length} blocks`);
      }
      return marketBlocks.map((marketBlock, index) => {
        const { height, hash, prevouts } = fetched[index];
        if (marketBlock.height !== height || marketBlock.block_hash !== hash) {
          throw new Error(`CHAIN_SYNC_ERROR: block ${height} hash mismatch`);
        }
        attachPrevouts(marketBlock, prevouts);
        return { ...marketBlock, hash };
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  async function extractAhead(height, hash) {
    const tipHeight = await rpc.getBlockCount();
    const lastHeight = Math.max(height, Math.min(tipHeight, height + batchSize - 1));
    let blocks;
    try {
      blocks = await extractRange(height, hash, lastHeight);
    } catch (error) {
      // Only a reorg while the range was read breaks the linkage between its blocks; that block is retried alone.
      // Every other failure is the caller's to see.
      if (lastHeight === height || !LINKAGE_ERROR.test(error.message)) throw error;
      blocks = await extractRange(height, hash, height);
    }
    extracted.clear();
    for (const block of blocks) extracted.set(block.height, block);
  }

  return {
    getTipHeight: () => rpc.getBlockCount(),
    getBlockHash: (height) => rpc.getBlockHash(height),
    async getMarketBlock(height) {
      const hash = await rpc.getBlockHash(height);
      if (extracted.get(height)?.hash !== hash) await extractAhead(height, hash);
      const block = extracted.get(height);
      extracted.delete(height);
      return block;
    },
  };
}

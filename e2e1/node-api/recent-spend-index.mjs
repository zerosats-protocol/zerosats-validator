// Which recent block spent an outpoint, and which recent block holds a txid: the confirmed half of GET /outspend and
// GET /tx (commit replacement recovery). It covers the last `windowBlocks` applied blocks, is not part of the state
// root, and is dropped above a reorg's fork height together with the follower's block records.
//
// Storage is compact: per block one BigUint64Array of 64-bit outpoint keys with Uint32Array transaction and input
// positions, and one BigUint64Array of 64-bit txid prefixes; no per-entry object or string key. A key or prefix match
// is only a candidate: callers confirm it against the block through Bitcoin Core, so a 64-bit collision is harmless.

export const DEFAULT_RECENT_SPEND_WINDOW_BLOCKS = 144;
const TXID_PATTERN = /^[0-9a-f]{64}$/;
// Mixes the output index into the txid prefix (the 64-bit golden-ratio constant), so outpoints of one transaction
// spread over the key space.
const VOUT_MIX = 0x9e3779b97f4a7c15n;

function txidPrefix(txid) {
  if (!TXID_PATTERN.test(txid)) throw new TypeError("txid must be 32-byte lowercase hex");
  return BigInt(`0x${txid.slice(0, 16)}`);
}

export function outpointKey(txid, vout) {
  if (!Number.isSafeInteger(vout) || vout < 0 || vout > 0xffffffff) throw new RangeError("vout must be a u32");
  return BigInt.asUintN(64, txidPrefix(txid) ^ BigInt.asUintN(64, BigInt(vout) * VOUT_MIX));
}

export function createRecentSpendIndex({ windowBlocks = DEFAULT_RECENT_SPEND_WINDOW_BLOCKS } = {}) {
  if (!Number.isSafeInteger(windowBlocks) || windowBlocks < 1 || windowBlocks > 10_000) {
    throw new RangeError("recent spend window must be an integer from 1 to 10000 blocks");
  }
  const blocks = new Map();

  function addBlock(height, transactions) {
    if (!Number.isSafeInteger(height) || height < 0) throw new RangeError("height must be a nonnegative integer");
    let inputCount = 0;
    for (const transaction of transactions) inputCount += transaction.inputs?.length ?? 0;
    const keys = new BigUint64Array(inputCount);
    const txIndexes = new Uint32Array(inputCount);
    const inputIndexes = new Uint32Array(inputCount);
    const txids = new BigUint64Array(transactions.length);
    let position = 0;
    transactions.forEach((transaction, txIndex) => {
      txids[txIndex] = txidPrefix(String(transaction.txid).toLowerCase());
      (transaction.inputs ?? []).forEach((input, inputIndex) => {
        // A coinbase input has no previous output to record.
        if (!input.prevout) return;
        keys[position] = outpointKey(String(input.txid).toLowerCase(), input.vout);
        txIndexes[position] = txIndex;
        inputIndexes[position] = inputIndex;
        position += 1;
      });
    });
    blocks.set(height, {
      keys: keys.subarray(0, position),
      txIndexes: txIndexes.subarray(0, position),
      inputIndexes: inputIndexes.subarray(0, position),
      txids,
    });
    for (const recordedHeight of blocks.keys()) {
      if (recordedHeight <= height - windowBlocks) blocks.delete(recordedHeight);
    }
  }

  function dropAbove(height) {
    for (const recordedHeight of [...blocks.keys()]) {
      if (recordedHeight > height) blocks.delete(recordedHeight);
    }
  }

  // Candidates newest first: [{ height, txIndex, inputIndex }].
  function spendCandidates(txid, vout) {
    const key = outpointKey(txid, vout);
    const candidates = [];
    for (const [height, block] of [...blocks].sort(([left], [right]) => right - left)) {
      for (let position = 0; position < block.keys.length; position += 1) {
        if (block.keys[position] === key) {
          candidates.push({ height, txIndex: block.txIndexes[position], inputIndex: block.inputIndexes[position] });
        }
      }
    }
    return candidates;
  }

  // Candidates newest first: [{ height, txIndex }].
  function transactionCandidates(txid) {
    const prefix = txidPrefix(txid);
    const candidates = [];
    for (const [height, block] of [...blocks].sort(([left], [right]) => right - left)) {
      for (let txIndex = 0; txIndex < block.txids.length; txIndex += 1) {
        if (block.txids[txIndex] === prefix) candidates.push({ height, txIndex });
      }
    }
    return candidates;
  }

  function byteLength() {
    let total = 0;
    for (const block of blocks.values()) {
      total += block.keys.byteLength + block.txIndexes.byteLength + block.inputIndexes.byteLength;
      total += block.txids.byteLength;
    }
    return total;
  }

  return Object.freeze({
    windowBlocks,
    addBlock,
    dropAbove,
    spendCandidates,
    transactionCandidates,
    byteLength,
    oldestHeight: () => (blocks.size ? Math.min(...blocks.keys()) : null),
  });
}

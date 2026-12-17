import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createMarketLedger, registerMarketListing, settleMarketAnchorSpend } from "./market-settlement.mjs";
import { computeMarketPayloadHbody, decodeMarketPayload } from "./market-payload.mjs";
import { computeHbody } from "./exp2/hbody.mjs";
import { computeNoteTreeRoot } from "./note-tree.mjs";
import {
  createNodeLedger,
  registerStakedNode,
  submitStakeDigest,
  requestNodeUnstake,
  completeMaturedUnstakes,
  findActiveNodeByPayoutScript,
  updateMarketGate,
} from "./node-ledger.mjs";
import { verifyNodeDigest, verifyNodeUnstake } from "./node-signatures.mjs";
import { decodeClaimPayload } from "./claim-payload.mjs";
import { decodeCanonicalBinaryPayload } from "./market-payload.mjs";
import { verifyClaimTransaction } from "./claim-verifier.mjs";
import { computeMintCloseHeight } from "./mint-claim-rules.mjs";
import { unitPriceAtShare } from "./mint-pricing.mjs";
import { nextTick, prevTick } from "./price-ticks.mjs";
import { getMarketPriceView } from "./market-price-view.mjs";

import { replayMarketBlocks as replayMarketBlocksCore } from "../../packages/zsat-core/src/state/market-replay.mjs";
import { claimOwnerProofVerifierFor } from "./claim-owner-proof.mjs";
import { verifyMintTransaction } from "./mint-verifier.mjs";
import { createFormalReplayCallbacks } from "./formal-replay-callbacks.mjs";
import { runExtractor } from "./extractor-runtime.mjs";

export function replayMarketBlocks(options) {
  const replayOptions = {
    ...options,
    verifyClaimOwnerProof:
      options.verifyClaimOwnerProof ?? claimOwnerProofVerifierFor(options.config?.protocol?.network),
  };
  return replayMarketBlocksCore(replayOptions);
}
// Keep the CLI adapter directly testable against the core replay context.
export function verifyMarketReplayMint(context) {
  return verifyMintTransaction({
    payload: Buffer.from(context.tx.zsat_payload_hex ?? context.tx.marketPayloadHex, "hex"),
    decodedPayload: context.payload,
    outputs: context.tx.outputs,
    config: context.config,
    mintedShares: context.mintedShares,
    mintSoldAtomic: context.mintSoldAtomic,
    txid: context.tx.txid,
    allowHistorical: context.allowHistorical,
    referralRewardOwnerPk: context.referralRewardOwnerPk,
    mintReferral: context.mintReferral,
  });
}

export { applyMarketBlock, rollbackMarketBlocks } from "../../packages/zsat-core/src/state/market-blocks.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");

// Extractor output cap: 512 MiB of JSON, about the largest string V8 can hold, and far above a 12,096-block regtest
// chain or a 200-block batch.
const EXTRACTOR_OUTPUT_LIMIT_BYTES = 512 * 1024 * 1024;
const MAX_BLOCK_FILES_PER_EXTRACTION = 500;

export function partitionBlockFiles(blockFiles, maximumBatchSize = MAX_BLOCK_FILES_PER_EXTRACTION) {
  if (!Array.isArray(blockFiles)) throw new TypeError("blockFiles must be an array");
  if (!Number.isSafeInteger(maximumBatchSize) || maximumBatchSize < 1 || maximumBatchSize > 500) {
    throw new RangeError("maximumBatchSize must be between 1 and 500");
  }
  const batches = [];
  for (let offset = 0; offset < blockFiles.length; offset += maximumBatchSize) {
    batches.push(blockFiles.slice(offset, offset + maximumBatchSize));
  }
  return batches;
}

export function extractMarketBlocks(blockFiles, genesisHash, options = {}) {
  const batches = partitionBlockFiles(blockFiles);
  const blocks = [];
  for (const [batchIndex, batch] of batches.entries()) {
    const previousBlockHash = blocks.at(-1)?.block_hash ?? options.firstBlockPreviousHash ?? null;
    const batchBlocks = extractMarketBlockBatch(batch, genesisHash, {
      ...options,
      firstBlockPreviousHash: batchIndex === 0 ? (options.firstBlockPreviousHash ?? null) : previousBlockHash,
    });
    blocks.push(...batchBlocks);
  }
  return blocks;
}

function extractMarketBlockBatch(blockFiles, genesisHash, { firstBlockPreviousHash = null, spawn } = {}) {
  const args = [resolve(root, "scripts/extract_chain_transactions.py"), "--genesis-hash", genesisHash];
  if (firstBlockPreviousHash !== null) {
    if (!/^[0-9a-f]{64}$/.test(firstBlockPreviousHash))
      throw new TypeError("firstBlockPreviousHash must be 32-byte hex");
    args.push("--first-block-previous-hash", firstBlockPreviousHash);
  }
  // The block list goes in a manifest file, never on the command line (a long chain's paths exceed the argument
  // limit, E2BIG) and not over stdin, so no pipe is written while the extractor's output is read.
  const manifestDirectory = mkdtempSync(join(tmpdir(), "zsat-manifest-"));
  const manifestPath = join(manifestDirectory, "blocks.json");
  writeFileSync(manifestPath, JSON.stringify(blockFiles.map(({ height, path }) => ({ height, path: resolve(path) }))));
  args.push("--manifest", manifestPath);
  let parsed;
  try {
    parsed = runExtractor({
      args,
      cwd: root,
      // Room for a long chain's extraction; a bound still stops a runaway output.
      maxBuffer: EXTRACTOR_OUTPUT_LIMIT_BYTES,
      ...(spawn ? { spawn } : {}),
    });
  } finally {
    rmSync(manifestDirectory, { recursive: true, force: true });
  }
  if (!Array.isArray(parsed.blocks)) {
    const error = new Error("extractor JSON is missing the blocks array");
    error.code = "EXTRACTOR_FAILED";
    throw error;
  }
  return parsed.blocks;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2),
    blockFiles = [];
  let configPath = resolve(root, "config.json");
  let manifestPath = null;
  let chunkSize = 0;
  let claimAware = false;
  for (let i = 0; i < args.length; ) {
    const flag = args[i++];
    if (flag === "--block") blockFiles.push({ height: Number(args[i++]), path: args[i++] });
    else if (flag === "--manifest") manifestPath = resolve(args[i++]);
    else if (flag === "--config") configPath = resolve(args[i++]);
    else if (flag === "--chunk-size") chunkSize = Number(args[i++]);
    else if (flag === "--claim-aware") claimAware = true;
    else throw new Error(`unknown argument: ${flag}`);
  }
  if (manifestPath)
    blockFiles.push(...JSON.parse(await (await import("node:fs/promises")).readFile(manifestPath, "utf8")));
  if (!blockFiles.length) throw new Error("at least one --block is required");
  const config = JSON.parse(await (await import("node:fs/promises")).readFile(configPath, "utf8"));
  const blocks = extractMarketBlocks(blockFiles, config.protocol.bitcoin_regtest_genesis_hash);
  const replayOptions = {
    blocks,
    config,
    claimAware,
    ...createFormalReplayCallbacks(config),
    verifyMint: verifyMarketReplayMint,
  };
  let result;
  if (chunkSize > 0) {
    let ledger = null,
      nodeLedger = null,
      events = [],
      stateRoots = [];
    for (let offset = 0; offset < blocks.length; offset += chunkSize) {
      const partial = await replayMarketBlocks({
        ...replayOptions,
        blocks: blocks.slice(offset, offset + chunkSize),
        ...(ledger ? { initialLedger: ledger, initialNodeLedger: nodeLedger } : {}),
      });
      ledger = partial.ledger;
      nodeLedger = partial.nodeLedger;
      events.push(...partial.events);
      stateRoots.push(...partial.stateRoots);
      result = partial;
    }
    result = { ...result, events, stateRoots };
  } else result = await replayMarketBlocks(replayOptions);
  const output = JSON.stringify({
    stateRoot: result.stateRoot,
    unifiedNoteTreeRoot: result.state.noteTreeRoot,
    marketPriceView: result.marketPriceView,
    state: result.state,
    stateRoots: result.stateRoots.map(({ height, blockHash, stateRoot }) => ({
      height,
      blockHash,
      stateRoot,
    })),
    events: result.events,
  });
  await new Promise((resolveWrite) => process.stdout.write(output, resolveWrite));
  process.exit(0);
}

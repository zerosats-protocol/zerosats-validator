import { readFile } from "node:fs/promises";
import { writeFileSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { replayMintBlocks } from "../../packages/zsat-core/src/state/mint-replay.mjs";
import { claimOwnerProofVerifierFor } from "./claim-owner-proof.mjs";
import { runExtractor } from "./extractor-runtime.mjs";
const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");

function extract(blockFiles, genesisHash) {
  const args = [resolve(root, "scripts/extract_chain_transactions.py"), "--genesis-hash", genesisHash];
  let manifestPath = null;
  if (blockFiles.length > 300) {
    manifestPath = `/tmp/zsat-raw-block-manifest-${randomUUID()}.json`;
    writeFileSync(
      manifestPath,
      JSON.stringify(blockFiles.map((item) => ({ height: item.height, path: resolve(item.path) }))),
    );
    args.push("--manifest", manifestPath);
  } else for (const { height, path } of blockFiles) args.push("--block", String(height), resolve(path));
  let result;
  try {
    result = runExtractor({
      args,
      cwd: root,
      maxBuffer: 128 * 1024 * 1024,
    });
  } finally {
    if (manifestPath) rmSync(manifestPath, { force: true });
  }
  if (!Array.isArray(result.blocks)) {
    const error = new Error("extractor JSON is missing the blocks array");
    error.code = "EXTRACTOR_FAILED";
    throw error;
  }
  return result.blocks;
}

export async function replayMintChain({
  blockFiles,
  configPath = resolve(root, "config.json"),
  maxShares = null,
  ...options
}) {
  const config = JSON.parse(await readFile(configPath, "utf8"));
  const selectedConfig = structuredClone(config);
  if (maxShares !== null) selectedConfig.mint.max_shares = maxShares;
  const blocks = extract(blockFiles, selectedConfig.protocol.bitcoin_regtest_genesis_hash);
  return replayMintBlocks({
    blocks,
    config: selectedConfig,
    ...options,
    verifyClaimOwnerProof: options.verifyClaimOwnerProof ?? claimOwnerProofVerifierFor(selectedConfig.protocol.network),
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2),
    blockFiles = [];
  let configPath = resolve(root, "config.json");
  let maxShares = null,
    cutoffHeight = null,
    rollbackToHeight = null,
    oversellPolicy = "partial_fill_no_refund_record_overpayment";
  for (let i = 0; i < args.length; ) {
    const flag = args[i++];
    if (flag === "--block") blockFiles.push({ height: Number(args[i++]), path: args[i++] });
    else if (flag === "--config") configPath = args[i++];
    else if (flag === "--max-shares") maxShares = Number(args[i++]);
    else if (flag === "--cutoff-height") cutoffHeight = Number(args[i++]);
    else if (flag === "--rollback-to-height") rollbackToHeight = Number(args[i++]);
    else if (flag === "--oversell-policy") oversellPolicy = args[i++];
    else throw new Error(`unknown argument: ${flag}`);
  }
  const result = await replayMintChain({
    blockFiles,
    configPath,
    maxShares,
    cutoffHeight,
    rollbackToHeight,
    oversellPolicy,
  });
  const compact = {
    transactions: result.transactions,
    stateRoots: result.stateRoots.map(({ height, blockHash, stateRoot }) => ({ height, blockHash, stateRoot })),
    undoBlockCount: result.undoBlockCount,
    rollbackState: result.rollbackState,
    oversellPolicy: result.oversellPolicy,
    cutoffHeight: result.cutoffHeight,
    state: result.state,
    stateRoot: result.stateRoot,
  };
  process.stdout.write(JSON.stringify(compact), () => process.exit(0));
}

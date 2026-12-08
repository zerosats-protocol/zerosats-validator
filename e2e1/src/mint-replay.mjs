import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { verifyMintTransaction } from "./mint-verifier.mjs";
import { commitmentsForMintNotes } from "./mint-note-tree.mjs";
import { getPoseidon } from "../../packages/zsat-core/src/rules/note-primitives.mjs";
import {
  getMintStartHeight,
  assertSupportedNetwork,
  mintEconomicsFor,
  MINT_REFERRAL_MODES,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { validateMintStartHeight } from "../../packages/zsat-core/src/rules/mint-claim.mjs";
import { rejectRemovedHistoricalOptions } from "../../packages/zsat-core/src/state/market-replay.mjs";
import { resolveMintCarrierStatuses } from "../../packages/zsat-core/src/state/raw-prevout-resolution.mjs";
import {
  PAYLOAD_CARRIER_INPUT_REJECTION,
  rejectedPayloadFor,
} from "../../packages/zsat-core/src/encoding/payload-rejection.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const HEIGHT = 32;

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

async function treeRoot(commitments) {
  const poseidon = await getPoseidon();
  const P = (left, right) => poseidon.F.toObject(poseidon([BigInt(left), BigInt(right)])).toString();
  const zeros = ["0"];
  for (let i = 0; i < HEIGHT; i++) zeros.push(P(zeros[i], zeros[i]));
  if (commitments.length > 2 ** HEIGHT) throw new RangeError("note tree capacity exceeded");
  let nodes = [...commitments];
  for (let level = 0; level < HEIGHT; level++) {
    if (nodes.length === 0) return zeros[HEIGHT];
    if (nodes.length % 2) nodes.push(zeros[level]);
    const parent = [];
    for (let i = 0; i < nodes.length; i += 2) parent.push(P(nodes[i], nodes[i + 1]));
    nodes = parent;
  }
  return nodes[0] ?? zeros[HEIGHT];
}

export async function replayMintBlocks(options) {
  rejectRemovedHistoricalOptions(options);
  const { blockFiles, configPath = resolve(root, "config.json"), caseMapPath = null } = options;
  const config = JSON.parse(await readFile(configPath, "utf8"));
  const network = assertSupportedNetwork(config?.protocol?.network);
  // This MINT-only replay resolves no referrer, which a "btc-10pct" MINT needs (review 23 low): that mode replays with
  // the market replay. Shares are counted in the configuration's own size, never the original rule's constant.
  const { mode, atomicPerShare } = mintEconomicsFor(config);
  if (mode === MINT_REFERRAL_MODES.BTC_10PCT) {
    throw new Error("replayMintBlocks replays the original MINT rule only; replay btc-10pct with the market replay");
  }
  const mintStartHeight = getMintStartHeight(network);
  const parser = resolve(root, "scripts/extract_mint_blocks.py");
  const manifestDirectory = mkdtempSync(join(tmpdir(), "zsat-mint-manifest-"));
  const manifestPath = join(manifestDirectory, "blocks.json");
  writeFileSync(
    manifestPath,
    JSON.stringify(blockFiles.map((item) => ({ height: item.height, path: resolve(item.path) }))),
  );
  let parsed;
  try {
    parsed = spawnSync(
      "python3",
      [parser, "--genesis-hash", config.protocol.bitcoin_regtest_genesis_hash, "--manifest", manifestPath],
      { cwd: root, encoding: "utf8", maxBuffer: 512 * 1024 * 1024 },
    );
  } finally {
    rmSync(manifestDirectory, { recursive: true, force: true });
  }
  if (parsed.error) throw parsed.error;
  if (parsed.status !== 0) throw new Error(`raw-block extraction failed: ${parsed.stderr.trim()}`);
  const extractedBlocks = JSON.parse(parsed.stdout).blocks;
  const mintRows = extractedBlocks.flatMap((block) => block.mints);
  const rawBlocks = extractedBlocks.map((block) => ({ height: block.height, transactions: block.transactions }));
  const carrierStatuses = resolveMintCarrierStatuses(rawBlocks, mintRows);
  const transactions = mintRows
    .map((transaction) => {
      const status = carrierStatuses.get(`${transaction.height}:${transaction.tx_index}`);
      return { ...transaction, carrier_status: status };
    })
    .sort((a, b) => a.height - b.height || a.tx_index - b.tx_index);
  const caseMap = caseMapPath ? JSON.parse(await readFile(caseMapPath, "utf8")) : {};
  let mintedShares = 0;
  let mintSoldAtomic = 0n;
  let mintedAtomic = 0n;
  let burnedAtomic = 0n;
  const commitments = [];
  const results = [];
  for (const transaction of transactions) {
    const carrierInputIndex = transaction.carrier_status?.carrierInputIndex ?? null;
    const startRejection = validateMintStartHeight(transaction.height, mintStartHeight);
    // Same order as the market replay: the extractor's carrier rejection first, then the carrier-input check.
    const rejection =
      startRejection !== null
        ? startRejection
        : transaction.payload_rejection !== undefined
          ? rejectedPayloadFor(transaction.payload_rejection).invalidReason
          : transaction.carrier_status?.valid
            ? null
            : PAYLOAD_CARRIER_INPUT_REJECTION;
    if (rejection !== null) {
      results.push({
        txid: transaction.txid,
        height: transaction.height,
        block_hash: transaction.block_hash,
        tx_index: transaction.tx_index,
        vsize: transaction.vsize,
        case: caseMap[transaction.txid]?.case ?? null,
        accepted: false,
        allocatedAtomic: "0",
        mintSoldBeforeAtomic: mintSoldAtomic.toString(),
        reason: rejection,
        carrierInputIndex,
        expected: caseMap[transaction.txid]?.accepted ?? null,
        expectation_met: caseMap[transaction.txid] ? caseMap[transaction.txid].accepted === false : null,
      });
      continue;
    }
    const validation = await verifyMintTransaction({
      payload: Buffer.from(transaction.payload_hex, "hex"),
      outputs: transaction.outputs,
      config,
      mintedShares,
      mintSoldAtomic,
      txid: transaction.txid,
      allocatedShares: null,
    });
    const expected = caseMap[transaction.txid] ?? null;
    const mintSoldBeforeAtomic = mintSoldAtomic.toString();
    if (validation.ok) {
      mintSoldAtomic += BigInt(validation.allocatedAtomic ?? BigInt(validation.shares) * atomicPerShare);
      // bigint-division: mintedShares is the floored compatibility field derived from atomic supply.
      mintedShares = Number(mintSoldAtomic / atomicPerShare);
      const burned = BigInt(validation.publicBurnAtomic ?? 0);
      mintedAtomic += BigInt(validation.noteValueAtomic) + BigInt(validation.rewardValueAtomic ?? 0) + burned;
      burnedAtomic += burned;
      commitments.push(...commitmentsForMintNotes(validation.notes));
    }
    results.push({
      txid: transaction.txid,
      height: transaction.height,
      block_hash: transaction.block_hash,
      tx_index: transaction.tx_index,
      vsize: transaction.vsize,
      case: expected?.case ?? null,
      accepted: validation.ok,
      reason: validation.ok ? null : validation.reason,
      carrierInputIndex,
      expected: expected?.accepted ?? null,
      expectation_met: expected ? validation.ok === expected.accepted : null,
      shares: validation.ok ? validation.shares : null,
      allocatedAtomic: validation.ok ? String(validation.allocatedAtomic) : "0",
      mintSoldBeforeAtomic,
      note_value_atomic: validation.ok ? validation.noteValueAtomic : null,
      referral_reward_commitment: validation.ok ? validation.rewardCommitment : null,
      referral_reward_value_atomic: validation.ok ? validation.rewardValueAtomic : null,
      referrer_pk: validation.ok ? validation.referrerPk : null,
      credits: validation.ok ? validation.credits : null,
    });
  }
  const noteRoot = await treeRoot(commitments);
  const state = {
    asset_id: config.protocol.asset_id,
    minted_shares: mintedShares,
    mint_sold_atomic: mintSoldAtomic.toString(),
    minted_atomic: mintedAtomic.toString(),
    burned_atomic: burnedAtomic.toString(),
    circulating_atomic: (mintedAtomic - burnedAtomic).toString(),
    note_commitments: commitments,
    note_root: noteRoot,
  };
  return {
    transactions: results,
    state,
    state_root: sha256(JSON.stringify(state)),
    raw_block_count: blockFiles.length,
    // consensus-math-allow: finds the range of source block heights.
    block_height_start: Math.min(...blockFiles.map((item) => item.height)),
    // consensus-math-allow: finds the range of source block heights.
    block_height_end: Math.max(...blockFiles.map((item) => item.height)),
    genesis_hash: config.protocol.bitcoin_regtest_genesis_hash,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const blocks = [];
  let configPath = resolve(root, "config.json");
  let caseMapPath = null;
  for (let i = 0; i < args.length; ) {
    const flag = args[i++];
    if (flag === "--block") blocks.push({ height: Number(args[i++]), path: args[i++] });
    else if (flag === "--config") configPath = args[i++];
    else if (flag === "--case-map") caseMapPath = args[i++];
    else throw new Error(`unknown argument: ${flag}`);
  }
  const replay = await replayMintBlocks({ blockFiles: blocks, configPath, caseMapPath });
  process.stdout.write(JSON.stringify(replay));
  process.exit(0);
}

// Deterministic synthetic chain for the LIST node-assignment regression (plan B step 5). The node ledger is built
// directly (stake, UNSTAKE and DIGEST heights are fixed in the starting state); every LIST is assigned by the real
// market replay path. The test file and the child-process replay script share this module.
import { createHash } from "node:crypto";
import { NETWORK_MARKET_PARAMETERS } from "../../../packages/zsat-core/src/params/consensus.mjs";
import { createListingPayload } from "../../src/market-payload.mjs";
import { createRefundRecognition } from "../../src/market-settlement.mjs";
import { computeNoteTreeRoot } from "../../src/note-tree.mjs";
import { replayMarketBlocksForTesting } from "./market-replay-testing.mjs";

export const REGTEST_FALLBACK_SCRIPT = NETWORK_MARKET_PARAMETERS.regtest.noReferrerPayoutScriptHex;
export const FIRST_LIST_HEIGHT = 100;
export const LIST_BLOCK_COUNT = 48;
export const LISTS_PER_BLOCK = 5;
const UNSTAKE_UNLOCK_AFTER_RUN_BLOCKS = 1000;
export const SELLER_SCRIPT = `5120${"44".repeat(32)}`;
// The stable run's six stakes all carry a DIGEST at height FIRST_LIST_HEIGHT - 1.
export const STABLE_STAKE_BYTES = ["a1", "a2", "a3", "a4", "a5", "a6"];

export const supply = {
  initialMintedAtomic: 1_000_000_000_000_000n,
  initialCirculatingAtomic: 1_000_000_000_000_000n,
};
export const marketConfig = {
  market: {
    opening_price_fallback_unit_price: 10,
    seller_payout_bps: 9200,
    referrer_fee_bps: 500,
    node_fee_bps: 300,
    buyer_fixed_fee_sats: 2500,
    dust_threshold_sats: 546,
    no_referrer_payout_script: REGTEST_FALLBACK_SCRIPT,
  },
  nodes: {},
};

export const hash = (byteHex) => byteHex.repeat(32);
export const payoutScript = (byteHex) => `5120${byteHex.repeat(32)}`;

// Distinct pseudo-random 32-byte hex values from a fixed label, so the seed set never changes between runs.
export function labelHash(label) {
  return createHash("sha256").update(label, "utf8").digest("hex");
}

export function listingTxidAt(listingIndex) {
  return labelHash(`zsat-regression-list-${listingIndex}`);
}

export function blockHashAt(height, branch = "main") {
  return labelHash(`zsat-regression-block-${branch}-${height}`);
}

// Payout script byte differs from the stake byte so every stake has its own script.
export function stakeRecord(byteHex, { stakedAtHeight = 0, unstakeRequestedHeight = null } = {}) {
  const payoutByteHex = `e${byteHex[1]}`;
  const stake = {
    stakeTxid: hash(byteHex),
    stakeAtomic: "100000000000",
    nodePayoutScriptHex: payoutScript(payoutByteHex),
    nodeSignPk: hash("cd"),
    stakedAtHeight,
    unstakeRequestedHeight,
    unstakeCompleted: false,
    digests: [],
  };
  // The UNSTAKE matures far after the run, so completeMaturedUnstakes never releases it here.
  if (unstakeRequestedHeight !== null) stake.unlockHeight = unstakeRequestedHeight + UNSTAKE_UNLOCK_AFTER_RUN_BLOCKS;
  return stake;
}

// `digestHeights` maps stakeTxid to its single DIGEST height.
export function nodeLedgerWith(stakes, digestHeights, digestIntervalBlocks) {
  return {
    stakes: new Map(stakes.map((stake) => [stake.stakeTxid, stake])),
    digests: stakes.map((stake) => ({
      stakeTxid: stake.stakeTxid,
      height: digestHeights.get(stake.stakeTxid),
    })),
    digestConsensusByHeight: [],
    deviantStakeTxids: [],
    firstDigestDivergence: null,
    upgradeVoting: { proposals: [], latestSignals: [], failureCooldowns: [] },
    upgradeRequired: null,
    upgradeStatus: "CURRENT",
    marketOpenedAtHeight: 0,
    marketCandidateSinceHeight: 0,
    params: { digestIntervalBlocks, minimumNodes: 1, marketWarmupBlocks: 0 },
  };
}

export function stableNodeLedger() {
  const stakes = STABLE_STAKE_BYTES.map((byteHex) => stakeRecord(byteHex));
  const digestHeights = new Map(stakes.map((stake) => [stake.stakeTxid, FIRST_LIST_HEIGHT - 1]));
  return nodeLedgerWith(stakes, digestHeights, 144);
}

// One LIST payload is reused under distinct txids: assignment depends only on the txid and the block hash.
let sharedListingPayloadHex = null;
async function listingPayloadHex() {
  if (sharedListingPayloadHex !== null) return sharedListingPayloadHex;
  const seller = await createRefundRecognition({
    spendSecret: "456",
    seedHex: "44".repeat(32),
    viewKeyIndex: 1,
  });
  const payload = createListingPayload({
    shareTableAtomic: ["100000000000"],
    sharePricesSats: [120000],
    currentPrice: 120,
    outputs: [{ sats: 330, scriptHex: SELLER_SCRIPT }],
    sellerRefundPk: seller.sellerRefundPk,
    sellerRefundViewPkHex: seller.sellerRefundViewPkHex,
    sellerRecognitionCiphertextHex: seller.ciphertextHex,
    rulesVersion: 1,
    noteRoot: await computeNoteTreeRoot([]),
  });
  sharedListingPayloadHex = payload.payloadHex;
  return sharedListingPayloadHex;
}

export async function listingTransaction(txid) {
  return {
    txid,
    inputs: [],
    outputs: [{ sats: 330, scriptHex: SELLER_SCRIPT }],
    marketPayloadHex: await listingPayloadHex(),
  };
}

// LIST blocks FIRST_LIST_HEIGHT .. FIRST_LIST_HEIGHT + LIST_BLOCK_COUNT - 1, LISTS_PER_BLOCK each, txids in order.
// Blocks from `branchFromHeight` on take their hashes from `branch`.
export async function listingBlocks({ branch = "main", branchFromHeight = Infinity } = {}) {
  const blocks = [];
  for (let blockOffset = 0; blockOffset < LIST_BLOCK_COUNT; blockOffset += 1) {
    const height = FIRST_LIST_HEIGHT + blockOffset;
    const transactions = [];
    for (let slot = 0; slot < LISTS_PER_BLOCK; slot += 1) {
      transactions.push(await listingTransaction(listingTxidAt(blockOffset * LISTS_PER_BLOCK + slot)));
    }
    const blockHash = blockHashAt(height, height >= branchFromHeight ? branch : "main");
    blocks.push({ height, blockHash, transactions });
  }
  return blocks;
}

export function replay(blocks, initialNodeLedger) {
  return replayMarketBlocksForTesting({
    ...supply,
    blocks,
    config: marketConfig,
    ...(initialNodeLedger ? { initialNodeLedger } : {}),
    verifyListing: async () => ({ valid: true }),
  });
}

// Assignment rows in block and transaction order, as the replay recorded them on each listing.
export function assignmentRows(result, blocks) {
  return blocks.flatMap((block) =>
    block.transactions.map((transaction) => {
      const listing = result.ledger.listings.get(transaction.txid);
      return {
        height: block.height,
        listingTxid: transaction.txid,
        assignedStakeTxid: listing.assignedStakeTxid,
        nodePayoutScriptHex: listing.nodePayoutScriptHex,
      };
    }),
  );
}

export async function replayStableChain() {
  const blocks = await listingBlocks();
  const result = await replay(blocks, stableNodeLedger());
  return {
    blocks,
    result,
    stateRoot: result.stateRoot,
    assignments: assignmentRows(result, blocks),
  };
}

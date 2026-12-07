// Plan B step 5: deterministic synthetic replay regression for LIST node assignment (ENCODING.md
// "LIST node assignment"). The node ledger is built directly; every assignment goes through market replay.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { assignListingNode } from "../../packages/zsat-core/src/index.mjs";
import { BUYER_FIXED_FEE_SATS, NODE_FEE_BPS } from "../../packages/zsat-core/src/params/consensus.mjs";
import { getValidMarketNodes } from "../../packages/zsat-core/src/state/node-ledger.mjs";
import { validateMultiListingBuyPayment } from "../src/market-listing-verifier.mjs";
import { createMultiListingBuyPayload } from "../src/market-payload.mjs";
import { createMarketChainStateForTesting } from "./helpers/market-replay-testing.mjs";
import { withSyntheticPayloadCarriers } from "./helpers/payload-carrier-fixture.mjs";
import {
  FIRST_LIST_HEIGHT,
  REGTEST_FALLBACK_SCRIPT,
  SELLER_SCRIPT,
  assignmentRows,
  hash,
  listingBlocks,
  listingTransaction,
  listingTxidAt,
  marketConfig,
  nodeLedgerWith,
  payoutScript,
  replay,
  replayStableChain,
  stableNodeLedger,
  stakeRecord,
  supply,
} from "./helpers/listing-node-assignment-regression-fixture.mjs";

const CHILD_REPLAY_SCRIPT = fileURLToPath(
  new URL("./helpers/listing-node-assignment-regression-child.mjs", import.meta.url),
);
const E2E1_DIRECTORY = fileURLToPath(new URL("..", import.meta.url));
const stakeLabel = (stakeTxid) => (stakeTxid === null ? "none" : stakeTxid.slice(0, 2));
const labelsOf = (rows) => rows.map((row) => stakeLabel(row.assignedStakeTxid));
const rowsAtHeight = (rows, height) => rows.filter((row) => row.height === height);

// Each replay predicts against the valid nodes of its starting ledger at H-1, from the shared core functions.
function predictedStakeTxid(startingNodeLedger, row) {
  const candidates = getValidMarketNodes(startingNodeLedger, row.height - 1).map((stake) => ({
    stakeTxid: stake.stakeTxid,
    nodePayoutScriptHex: stake.nodePayoutScriptHex,
  }));
  return assignListingNode({
    candidates,
    blockHash: row.blockHash,
    listingTxid: row.listingTxid,
  }).node?.stakeTxid;
}

function withBlockHashes(rows, blocks) {
  const hashByHeight = new Map(blocks.map((block) => [block.height, block.blockHash]));
  return rows.map((row) => ({
    ...row,
    blockHash: hashByHeight.get(row.height),
  }));
}

function countByStake(rows) {
  const counts = {};
  for (const label of labelsOf(rows).sort()) counts[label] = (counts[label] ?? 0) + 1;
  return counts;
}

const stableRun = replayStableChain();

test("240 LISTs over 48 blocks follow assignListingNode with a pinned per-stake count vector", async () => {
  const { blocks, result, assignments } = await stableRun;
  assert.equal(assignments.length, 240);
  assert.equal(new Set(blocks.map((block) => block.blockHash)).size, 48);
  assert.equal(new Set(assignments.map((row) => row.listingTxid)).size, 240);
  assert.equal(result.events.filter((event) => event.type === "LIST" && event.accepted).length, 240);
  const startingLedger = stableNodeLedger();
  for (const row of withBlockHashes(assignments, blocks)) {
    assert.equal(row.assignedStakeTxid, predictedStakeTxid(startingLedger, row), row.listingTxid);
    assert.equal(row.nodePayoutScriptHex, payoutScript(`e${row.assignedStakeTxid[1]}`));
  }
  const counts = countByStake(assignments);
  // Binomial(240, 1/6): mean 40, standard deviation about 5.8; [20, 60] is more than three deviations each side.
  for (const count of Object.values(counts)) {
    assert.ok(count >= 20 && count <= 60, `per-stake count ${count} is outside [20, 60]`);
  }
  assert.deepEqual(counts, { a1: 37, a2: 36, a3: 41, a4: 36, a5: 47, a6: 43 });
  assert.deepEqual(labelsOf(assignments.slice(0, 10)), ["a3", "a2", "a2", "a5", "a3", "a5", "a5", "a4", "a3", "a5"]);
  assert.equal(result.stateRoot, "94980a0afc9f29bca6396166ad13b2a05d3cced7f74dde612fd8283a72da1ad1");
});

test("three independent replays, one in a child process, agree on root and assignments", async () => {
  const { stateRoot, assignments } = await stableRun;
  const chainState = await createMarketChainStateForTesting({
    ...supply,
    config: marketConfig,
    startHeight: FIRST_LIST_HEIGHT,
    initialNodeLedger: stableNodeLedger(),
    verifyListing: async () => ({ valid: true }),
  });
  const blocks = await listingBlocks();
  for (const block of withSyntheticPayloadCarriers(blocks)) await chainState.apply(block);
  assert.equal(chainState.stateRoot, stateRoot);
  assert.deepEqual(assignmentRows({ ledger: chainState.ledger }, blocks), assignments);
  const child = spawnSync(process.execPath, [CHILD_REPLAY_SCRIPT], {
    cwd: E2E1_DIRECTORY,
    encoding: "utf8",
  });
  assert.equal(child.status, 0, child.stderr);
  const childResult = JSON.parse(child.stdout);
  assert.equal(childResult.stateRoot, stateRoot);
  assert.deepEqual(childResult.assignments, assignments);
});

// a5's only DIGEST is at 70 (interval 50: valid to 120); a6 requests UNSTAKE at 110; a7 stakes with a DIGEST at 130.
function churnNodeLedger() {
  const stakes = [
    ...["a1", "a2", "a3", "a4", "a5"].map((byteHex) => stakeRecord(byteHex)),
    stakeRecord("a6", { unstakeRequestedHeight: 110 }),
    stakeRecord("a7", { stakedAtHeight: 130 }),
  ];
  const digestHeights = new Map(stakes.map((stake) => [stake.stakeTxid, FIRST_LIST_HEIGHT - 1]));
  digestHeights.set(hash("a5"), 70);
  digestHeights.set(hash("a7"), 130);
  return nodeLedgerWith(stakes, digestHeights, 50);
}

test("UNSTAKE, a new stake and DIGEST expiry change the candidates at the exact heights", async () => {
  const blocks = await listingBlocks();
  const result = await replay(blocks, churnNodeLedger());
  const rows = assignmentRows(result, blocks);
  const startingLedger = churnNodeLedger();
  for (const row of withBlockHashes(rows, blocks)) {
    assert.equal(row.assignedStakeTxid, predictedStakeTxid(startingLedger, row), row.listingTxid);
  }
  const candidateLabels = (height) =>
    getValidMarketNodes(startingLedger, height - 1).map((stake) => stakeLabel(stake.stakeTxid));
  assert.deepEqual(candidateLabels(110), ["a1", "a2", "a3", "a4", "a5", "a6"]);
  assert.deepEqual(candidateLabels(111), ["a1", "a2", "a3", "a4", "a5"]);
  assert.deepEqual(candidateLabels(121), ["a1", "a2", "a3", "a4", "a5"]);
  assert.deepEqual(candidateLabels(122), ["a1", "a2", "a3", "a4"]);
  assert.deepEqual(candidateLabels(130), ["a1", "a2", "a3", "a4"]);
  assert.deepEqual(candidateLabels(131), ["a1", "a2", "a3", "a4", "a7"]);
  const pinnedByHeight = {
    110: ["a4", "a2", "a6", "a4", "a1"],
    111: ["a3", "a1", "a3", "a4", "a2"],
    121: ["a5", "a2", "a4", "a3", "a5"],
    122: ["a3", "a3", "a3", "a2", "a1"],
    130: ["a4", "a1", "a1", "a1", "a4"],
    131: ["a1", "a3", "a4", "a3", "a2"],
  };
  for (const [height, labels] of Object.entries(pinnedByHeight)) {
    assert.deepEqual(labelsOf(rowsAtHeight(rows, Number(height))), labels, `block ${height}`);
  }
  assert.equal(rows.filter((row) => row.height > 110 && stakeLabel(row.assignedStakeTxid) === "a6").length, 0);
  assert.equal(rows.filter((row) => row.height > 121 && stakeLabel(row.assignedStakeTxid) === "a5").length, 0);
  assert.equal(rows.filter((row) => row.height <= 130 && stakeLabel(row.assignedStakeTxid) === "a7").length, 0);
  assert.deepEqual(countByStake(rows), {
    a1: 46,
    a2: 48,
    a3: 43,
    a4: 47,
    a5: 28,
    a6: 9,
    a7: 19,
  });
});

test("rolling back the last 10 blocks and applying another branch reassigns them by the new hashes", async () => {
  const { stateRoot: mainRoot, assignments: mainRows } = await stableRun;
  const branchFromHeight = FIRST_LIST_HEIGHT + 38;
  const mainBlocks = withSyntheticPayloadCarriers(await listingBlocks());
  const branchBlocks = withSyntheticPayloadCarriers(await listingBlocks({ branch: "reorg", branchFromHeight }));
  const chainState = await createMarketChainStateForTesting({
    ...supply,
    config: marketConfig,
    startHeight: FIRST_LIST_HEIGHT,
    initialNodeLedger: stableNodeLedger(),
    verifyListing: async () => ({ valid: true }),
  });
  let rootBeforeBranch = null;
  for (const block of mainBlocks) {
    await chainState.apply(block);
    if (block.height === branchFromHeight - 1) rootBeforeBranch = chainState.stateRoot;
  }
  assert.equal(chainState.stateRoot, mainRoot);
  await chainState.rollbackTo(branchFromHeight - 1);
  assert.equal(chainState.stateRoot, rootBeforeBranch);
  assert.equal(chainState.ledger.listings.has(listingTxidAt(190)), false);
  for (const block of branchBlocks.filter((candidate) => candidate.height >= branchFromHeight)) {
    await chainState.apply(block);
  }
  const branchRows = assignmentRows({ ledger: chainState.ledger }, branchBlocks);
  const startingLedger = stableNodeLedger();
  for (const row of withBlockHashes(branchRows, branchBlocks)) {
    assert.equal(row.assignedStakeTxid, predictedStakeTxid(startingLedger, row), row.listingTxid);
  }
  assert.deepEqual(branchRows.slice(0, 190), mainRows.slice(0, 190));
  const changed = branchRows.filter((row, index) => row.assignedStakeTxid !== mainRows[index].assignedStakeTxid);
  assert.equal(changed.length, 43);
  assert.ok(changed.every((row) => row.height >= branchFromHeight));
  assert.deepEqual(labelsOf(mainRows.slice(190, 200)), ["a1", "a3", "a1", "a4", "a5", "a5", "a4", "a2", "a4", "a3"]);
  assert.deepEqual(labelsOf(branchRows.slice(190, 200)), ["a6", "a5", "a4", "a2", "a4", "a5", "a2", "a2", "a3", "a6"]);
  const fresh = await replay(await listingBlocks({ branch: "reorg", branchFromHeight }), stableNodeLedger());
  assert.equal(chainState.stateRoot, fresh.stateRoot);
  assert.equal(fresh.stateRoot, "dd3f3b2aa93ccc939571dd657db23b7df385988949536aecab7076e421ff24ca");
});

// One BUY of one listing, no referrer: seller 92%, node 3% plus the fixed buyer fee, no-referrer 5%.
function verifySingleBuy(listings, listingTxid, nodeFeeOutput) {
  const outputs = [
    { sats: 110_400_000, scriptHex: SELLER_SCRIPT },
    nodeFeeOutput,
    { sats: 330, scriptHex: SELLER_SCRIPT },
    { sats: 6_000_000, scriptHex: REGTEST_FALLBACK_SCRIPT },
  ];
  const payload = createMultiListingBuyPayload({
    anchors: [
      {
        listingTxid,
        lotIndex: 0,
        sellerOutputIndex: 0,
        nodeFeeOutputIndex: 1,
        anchorRefundOutputIndex: 2,
      },
    ],
    buyerPk: "123",
    buyerKeyIndex: "2",
    noReferrerOutputIndex: 3,
    buyerPaidOutputIndexes: [0, 3, 1],
    nodeFeeOutputIndexes: [1],
    fixedNodeFeeOutputIndex: 1,
    outputs,
  });
  return validateMultiListingBuyPayment({
    payload,
    tx: { outputs },
    listings,
    config: marketConfig,
  });
}

test("BUY pays the assigned script 3% of gross plus the fixed fee; an n = 0 LIST pays the fallback", async () => {
  const grossSats = 120_000_000n;
  // Node fee bps divide exactly here (120,000,000 * 300 / 10,000), so no rounding direction is involved.
  const nodeFeeSats = (grossSats * BigInt(NODE_FEE_BPS)) / 10_000n + BUYER_FIXED_FEE_SATS;
  assert.equal(nodeFeeSats, 3_602_500n);
  const { result } = await stableRun;
  const listings = result.ledger.listings;
  const sampled = [0, 1, 3, 7].map((listingIndex) => listings.get(listingTxidAt(listingIndex)));
  assert.deepEqual(
    sampled.map((listing) => stakeLabel(listing.assignedStakeTxid)),
    ["a3", "a2", "a5", "a4"],
  );
  for (const listing of sampled) {
    const scriptHex = payoutScript(`e${listing.assignedStakeTxid[1]}`);
    const accepted = verifySingleBuy(listings, listing.id, {
      sats: 3_602_500,
      scriptHex,
    });
    assert.equal(accepted.valid, true, accepted.reason);
    const short = verifySingleBuy(listings, listing.id, {
      sats: 3_602_499,
      scriptHex,
    });
    assert.equal(short.reason, "BUY merged node fee is incorrect");
    const otherScript = verifySingleBuy(listings, listing.id, {
      sats: 3_602_500,
      scriptHex: payoutScript("e1"),
    });
    assert.equal(otherScript.valid, listing.assignedStakeTxid === hash("a1"));
  }
  // Every stake's only DIGEST is at 99 with interval 50, so at H-1 = 150 no stake is valid and n = 0.
  const expiredLedger = stableNodeLedger();
  expiredLedger.params.digestIntervalBlocks = 50;
  const fallbackTxid = listingTxidAt(0);
  const fallbackRun = await replay(
    [
      {
        height: 151,
        blockHash: hash("f1"),
        transactions: [await listingTransaction(fallbackTxid)],
      },
    ],
    expiredLedger,
  );
  const fallbackListing = fallbackRun.ledger.listings.get(fallbackTxid);
  assert.equal(fallbackListing.assignedStakeTxid, null);
  assert.equal(fallbackListing.nodePayoutScriptHex, REGTEST_FALLBACK_SCRIPT);
  const fallbackOutput = {
    sats: 3_602_500,
    scriptHex: REGTEST_FALLBACK_SCRIPT,
  };
  const fallbackBuy = verifySingleBuy(fallbackRun.ledger.listings, fallbackTxid, fallbackOutput);
  assert.equal(fallbackBuy.valid, true, fallbackBuy.reason);
  const fallbackToNode = verifySingleBuy(fallbackRun.ledger.listings, fallbackTxid, {
    sats: 3_602_500,
    scriptHex: payoutScript("e1"),
  });
  assert.equal(fallbackToNode.reason, "BUY node fee script mismatch");
});

import test from "node:test";
import assert from "node:assert/strict";
import { assignListingNode } from "../../packages/zsat-core/src/index.mjs";
import { NETWORK_MARKET_PARAMETERS } from "../../packages/zsat-core/src/params/consensus.mjs";
import { stateDigest } from "../../packages/zsat-core/src/state/market-state.mjs";
import { validateMultiListingBuyPayment } from "../src/market-listing-verifier.mjs";
import { createListingPayload, createMultiListingBuyPayload } from "../src/market-payload.mjs";
import { createRefundRecognition } from "../src/market-settlement.mjs";
import { computeNoteTreeRoot } from "../src/note-tree.mjs";
import { replayMarketBlocksForTesting, createMarketChainStateForTesting } from "./helpers/market-replay-testing.mjs";
import { withSyntheticPayloadCarriers } from "./helpers/payload-carrier-fixture.mjs";

const REGTEST_FALLBACK_SCRIPT = NETWORK_MARKET_PARAMETERS.regtest.noReferrerPayoutScriptHex;
const supply = { initialMintedAtomic: 1_000_000_000_000_000n, initialCirculatingAtomic: 1_000_000_000_000_000n };
const marketConfig = {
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
const hash = (byteHex) => byteHex.repeat(32);
const payoutScript = (byteHex) => `5120${byteHex.repeat(32)}`;
const STAKE_BYTES = ["a1", "a2", "a3", "a4"];

function stakeRecord(byteHex, { stakedAtHeight = 0, payoutByteHex = byteHex } = {}) {
  return {
    stakeTxid: hash(byteHex),
    stakeAtomic: "100000000000",
    nodePayoutScriptHex: payoutScript(payoutByteHex),
    nodeSignPk: hash("cd"),
    stakedAtHeight,
    unstakeRequestedHeight: null,
    unstakeCompleted: false,
    digests: [],
  };
}

// A node ledger whose stakes all have a DIGEST at `digestHeight`, so each is valid from that height on.
function nodeLedgerWith(stakes, digestHeight = 1) {
  return {
    stakes: new Map(stakes.map((stake) => [stake.stakeTxid, stake])),
    digests: stakes.map((stake) => ({ stakeTxid: stake.stakeTxid, height: digestHeight })),
    digestConsensusByHeight: [],
    deviantStakeTxids: [],
    firstDigestDivergence: null,
    upgradeVoting: { proposals: [], latestSignals: [], failureCooldowns: [] },
    upgradeRequired: null,
    upgradeStatus: "CURRENT",
    marketOpenedAtHeight: 0,
    marketCandidateSinceHeight: 0,
    params: { digestIntervalBlocks: 144, minimumNodes: 1, marketWarmupBlocks: 0 },
  };
}

async function listingTransaction(txidByteHex, sellerByteHex = "44") {
  const seller = await createRefundRecognition({
    spendSecret: "456",
    seedHex: sellerByteHex.repeat(32),
    viewKeyIndex: 1,
  });
  const outputs = [{ sats: 330, scriptHex: payoutScript(sellerByteHex) }];
  const payload = createListingPayload({
    shareTableAtomic: ["100000000000"],
    sharePricesSats: [120000],
    currentPrice: 120,
    outputs,
    sellerRefundPk: seller.sellerRefundPk,
    sellerRefundViewPkHex: seller.sellerRefundViewPkHex,
    sellerRecognitionCiphertextHex: seller.ciphertextHex,
    rulesVersion: 1,
    noteRoot: await computeNoteTreeRoot([]),
  });
  return { txid: hash(txidByteHex), inputs: [], outputs, marketPayloadHex: payload.payloadHex };
}

function replay(blocks, initialNodeLedger, extra = {}) {
  return replayMarketBlocksForTesting({
    ...supply,
    blocks,
    config: marketConfig,
    ...(initialNodeLedger ? { initialNodeLedger } : {}),
    verifyListing: async () => ({ valid: true }),
    ...extra,
  });
}

function candidatesOf(stakes) {
  return stakes.map((stake) => ({ stakeTxid: stake.stakeTxid, nodePayoutScriptHex: stake.nodePayoutScriptHex }));
}

// The full-state path rebuilds the root from a fresh copy that has no incremental sparse-tree cache.
function fullPathStateRoot(result) {
  return stateDigest(structuredClone(result.ledger), structuredClone(result.nodeLedger)).stateRoot;
}

function listingFields(result, listingTxid) {
  const listing = result.ledger.listings.get(listingTxid);
  return { assignedStakeTxid: listing.assignedStakeTxid, nodePayoutScriptHex: listing.nodePayoutScriptHex };
}

test("a LIST with four candidate stakes is assigned the stake assignListingNode picks for block H", async () => {
  const stakes = STAKE_BYTES.map((byteHex) => stakeRecord(byteHex));
  const blocks = [
    { height: 1, blockHash: hash("b1"), transactions: [] },
    { height: 2, blockHash: hash("b2"), transactions: [await listingTransaction("11")] },
  ];
  const result = await replay(blocks, nodeLedgerWith(stakes));
  const predicted = assignListingNode({
    candidates: candidatesOf(stakes),
    blockHash: hash("b2"),
    listingTxid: hash("11"),
  });
  assert.equal(predicted.node.stakeTxid, hash("a1"));
  assert.deepEqual(listingFields(result, hash("11")), {
    assignedStakeTxid: hash("a1"),
    nodePayoutScriptHex: payoutScript("a1"),
  });
  const event = result.events.find((row) => row.type === "LIST");
  assert.equal(event.accepted, true);
  assert.equal(event.assignedStakeTxid, hash("a1"));
  assert.equal(fullPathStateRoot(result), result.stateRoot);
});

test("the LIST verifier gets the rule version active at the LIST's height", async () => {
  // No known upgrade has activated, so the LIST runs under the genesis version.
  const nodeLedger = nodeLedgerWith(STAKE_BYTES.map((byteHex) => stakeRecord(byteHex)));
  const seenRuleVersions = [];
  const blocks = [
    { height: 1, blockHash: hash("b1"), transactions: [] },
    { height: 2, blockHash: hash("b2"), transactions: [await listingTransaction("11")] },
  ];
  const result = await replay(blocks, nodeLedger, {
    verifyListing: async (context) => {
      seenRuleVersions.push(context.ruleVersion);
      return { valid: true };
    },
  });
  assert.deepEqual(seenRuleVersions, [1]);
  assert.equal(result.events.find((row) => row.type === "LIST").accepted, true);
});

test("two stakes sharing one payout script are two candidates", async () => {
  const stakes = [stakeRecord("a1", { payoutByteHex: "e0" }), stakeRecord("a2", { payoutByteHex: "e0" })];
  const blocks = [
    { height: 1, blockHash: hash("b1"), transactions: [] },
    { height: 2, blockHash: hash("b2"), transactions: [await listingTransaction("12")] },
  ];
  const result = await replay(blocks, nodeLedgerWith(stakes));
  const predicted = assignListingNode({
    candidates: candidatesOf(stakes),
    blockHash: hash("b2"),
    listingTxid: hash("12"),
  });
  assert.equal(predicted.index, 1);
  assert.deepEqual(listingFields(result, hash("12")), {
    assignedStakeTxid: hash("a2"),
    nodePayoutScriptHex: payoutScript("e0"),
  });
});

test("with no valid node the LIST stays valid and records the no-referrer fallback script", async () => {
  const blocks = [{ height: 1, blockHash: hash("b1"), transactions: [await listingTransaction("11")] }];
  const result = await replay(blocks, null);
  assert.equal(result.events.find((row) => row.type === "LIST").accepted, true);
  assert.deepEqual(listingFields(result, hash("11")), {
    assignedStakeTxid: null,
    nodePayoutScriptHex: "51209e3da9e7034f292933c7d6f69d3fb2d11a6804675fe07b348fe73359f7818b60",
  });
  assert.equal(fullPathStateRoot(result), result.stateRoot);
});

test("two LISTs in one block are assigned independently by their own txids", async () => {
  const stakes = STAKE_BYTES.map((byteHex) => stakeRecord(byteHex));
  const blocks = [
    { height: 1, blockHash: hash("b1"), transactions: [] },
    {
      height: 2,
      blockHash: hash("b2"),
      transactions: [await listingTransaction("11", "44"), await listingTransaction("12", "45")],
    },
  ];
  const result = await replay(blocks, nodeLedgerWith(stakes));
  for (const listingTxid of [hash("11"), hash("12")]) {
    const predicted = assignListingNode({ candidates: candidatesOf(stakes), blockHash: hash("b2"), listingTxid });
    assert.equal(result.ledger.listings.get(listingTxid).assignedStakeTxid, predicted.node.stakeTxid);
  }
  assert.deepEqual(
    [hash("11"), hash("12")].map((listingTxid) => result.ledger.listings.get(listingTxid).assignedStakeTxid),
    [hash("a1"), hash("a2")],
  );
  assert.equal(fullPathStateRoot(result), result.stateRoot);
});

test("a stake that becomes valid in block H is a candidate only for LISTs from block H + 1", async () => {
  // The only stake's first DIGEST is at height 2, so it is valid at height 2 but not at height 1.
  const stakes = [stakeRecord("a1")];
  const blocks = [
    { height: 1, blockHash: hash("b1"), transactions: [] },
    { height: 2, blockHash: hash("b2"), transactions: [await listingTransaction("11")] },
    { height: 3, blockHash: hash("b3"), transactions: [await listingTransaction("12", "45")] },
  ];
  const result = await replay(blocks, nodeLedgerWith(stakes, 2));
  assert.deepEqual(listingFields(result, hash("11")), {
    assignedStakeTxid: null,
    nodePayoutScriptHex: REGTEST_FALLBACK_SCRIPT,
  });
  assert.deepEqual(listingFields(result, hash("12")), {
    assignedStakeTxid: hash("a1"),
    nodePayoutScriptHex: payoutScript("a1"),
  });
  assert.equal(fullPathStateRoot(result), result.stateRoot);
});

test("a LIST in a block without a header hash stops replay as a chain sync error", async () => {
  await assert.rejects(
    replayMarketBlocksForTesting({
      ...supply,
      blocks: [{ height: 1, blockHash: undefined, block_hash: null, transactions: [await listingTransaction("11")] }],
      config: marketConfig,
      verifyListing: async () => ({ valid: true }),
    }),
    { message: `CHAIN_SYNC_ERROR: LIST ${hash("11")} node assignment needs its confirming block hash` },
  );
});

test("a reorg of the LIST block removes the assignment and the new branch reassigns by its own hash", async () => {
  const stakes = STAKE_BYTES.map((byteHex) => stakeRecord(byteHex));
  const listing = await listingTransaction("11");
  const chainState = await createMarketChainStateForTesting({
    ...supply,
    config: marketConfig,
    startHeight: 1,
    initialNodeLedger: nodeLedgerWith(stakes),
    verifyListing: async () => ({ valid: true }),
  });
  const [blockOne, branchA, branchB] = withSyntheticPayloadCarriers([
    { height: 1, blockHash: hash("b1"), transactions: [] },
    { height: 2, blockHash: hash("b2"), transactions: [listing] },
    { height: 2, blockHash: hash("d2"), transactions: [listing] },
  ]);
  await chainState.apply(blockOne);
  const rootBeforeList = chainState.stateRoot;
  await chainState.apply(branchA);
  assert.equal(chainState.ledger.listings.get(hash("11")).assignedStakeTxid, hash("a1"));
  await chainState.rollbackTo(1);
  assert.equal(chainState.stateRoot, rootBeforeList);
  assert.equal(chainState.ledger.listings.has(hash("11")), false);
  await chainState.apply(branchB);
  const predicted = assignListingNode({
    candidates: candidatesOf(stakes),
    blockHash: hash("d2"),
    listingTxid: hash("11"),
  });
  assert.equal(predicted.node.stakeTxid, hash("a4"));
  assert.equal(chainState.ledger.listings.get(hash("11")).assignedStakeTxid, hash("a4"));
  assert.equal(chainState.ledger.listings.get(hash("11")).nodePayoutScriptHex, payoutScript("a4"));
});

test("BUY pays the recorded node script even after the assigned node unstakes", async () => {
  const stakes = STAKE_BYTES.map((byteHex) => stakeRecord(byteHex));
  const blocks = [
    { height: 1, blockHash: hash("b1"), transactions: [] },
    { height: 2, blockHash: hash("b2"), transactions: [await listingTransaction("11")] },
  ];
  const listed = await replay(blocks, nodeLedgerWith(stakes));
  assert.equal(listed.ledger.listings.get(hash("11")).assignedStakeTxid, hash("a1"));
  const assignedStake = listed.nodeLedger.stakes.get(hash("a1"));
  assignedStake.unstakeRequestedHeight = 2;
  assignedStake.unstakeCompleted = true;
  const outputs = [
    { sats: 110400000, scriptHex: payoutScript("44") },
    { sats: 3602500, scriptHex: payoutScript("a1") },
    { sats: 330, scriptHex: payoutScript("44") },
    { sats: 6000000, scriptHex: REGTEST_FALLBACK_SCRIPT },
  ];
  const buyFields = {
    anchors: [
      { listingTxid: hash("11"), lotIndex: 0, sellerOutputIndex: 0, nodeFeeOutputIndex: 1, anchorRefundOutputIndex: 2 },
    ],
    buyerPk: "123",
    buyerKeyIndex: "2",
    noReferrerOutputIndex: 3,
    buyerPaidOutputIndexes: [0, 3, 1],
    nodeFeeOutputIndexes: [1],
    fixedNodeFeeOutputIndex: 1,
  };
  const verify = (buyOutputs) =>
    validateMultiListingBuyPayment({
      payload: createMultiListingBuyPayload({ ...buyFields, outputs: buyOutputs }),
      tx: { outputs: buyOutputs },
      listings: listed.ledger.listings,
      config: marketConfig,
    });
  const accepted = verify(outputs);
  assert.equal(accepted.valid, true, accepted.reason);
  const redirected = outputs.map((output, index) =>
    index === 1 ? { ...output, scriptHex: REGTEST_FALLBACK_SCRIPT } : output,
  );
  const rejected = verify(redirected);
  assert.equal(rejected.valid, false);
  assert.equal(rejected.reason, "BUY node fee script mismatch");
});

test("a LIST relayNodePayoutScriptHex credits spent vouchers to that relay node like TRANSFER", async () => {
  const stakes = STAKE_BYTES.map((byteHex) => stakeRecord(byteHex));
  const seller = await createRefundRecognition({ spendSecret: "456", seedHex: hash("44"), viewKeyIndex: 1 });
  const outputs = [{ sats: 330, scriptHex: payoutScript("44") }];
  const payload = createListingPayload({
    shareTableAtomic: ["100000000000"],
    sharePricesSats: [120000],
    currentPrice: 120,
    outputs,
    sellerRefundPk: seller.sellerRefundPk,
    sellerRefundViewPkHex: seller.sellerRefundViewPkHex,
    sellerRecognitionCiphertextHex: seller.ciphertextHex,
    rulesVersion: 1,
    noteRoot: await computeNoteTreeRoot([]),
    creditsSpent: 3,
    relayNodePayoutScriptHex: payoutScript("a4"),
  });
  const blocks = [
    { height: 1, blockHash: hash("b1"), transactions: [] },
    {
      height: 2,
      blockHash: hash("b2"),
      transactions: [{ txid: hash("11"), inputs: [], outputs, marketPayloadHex: payload.payloadHex }],
    },
  ];
  const result = await replay(blocks, nodeLedgerWith(stakes));
  assert.equal(result.ledger.listings.get(hash("11")).assignedStakeTxid, hash("a1"));
  assert.deepEqual(
    STAKE_BYTES.map((byteHex) => result.nodeLedger.stakes.get(hash(byteHex)).vouchersOwed ?? "0"),
    ["0", "0", "0", "3"],
  );
  assert.equal(fullPathStateRoot(result), result.stateRoot);
});

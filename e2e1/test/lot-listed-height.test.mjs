// /market/lots and /status-view give each lot listedHeight, the height of the block that confirmed its LIST. It is the
// lot's confirmedHeight from LIST replay (already part of the state root lot leaf), so a reorg that moves the LIST
// moves the height with it and a reorg that drops the LIST drops the lot.
import test from "node:test";
import assert from "node:assert/strict";
import { NETWORK_MARKET_PARAMETERS } from "../../packages/zsat-core/src/params/consensus.mjs";
import { buildStatusView } from "../../packages/zsat-core/src/status-view-raw.mjs";
import { createListingPayload } from "../src/market-payload.mjs";
import { createRefundRecognition } from "../src/market-settlement.mjs";
import { computeNoteTreeRoot } from "../src/note-tree.mjs";
import { marketLotsView, statusViewRawView } from "../node-api/views.mjs";
import { createMarketChainStateForTesting } from "./helpers/market-replay-testing.mjs";
import { withSyntheticPayloadCarriers } from "./helpers/payload-carrier-fixture.mjs";
import config from "../config.json" with { type: "json" };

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
const LISTING_TXID = hash("11");

function nodeLedgerWithOneStake() {
  const stake = {
    stakeTxid: hash("a1"),
    stakeAtomic: "100000000000",
    nodePayoutScriptHex: payoutScript("a1"),
    nodeSignPk: hash("cd"),
    stakedAtHeight: 0,
    unstakeRequestedHeight: null,
    unstakeCompleted: false,
    digests: [],
  };
  return {
    stakes: new Map([[stake.stakeTxid, stake]]),
    digests: [{ stakeTxid: stake.stakeTxid, height: 1 }],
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

async function listingTransaction() {
  const seller = await createRefundRecognition({ spendSecret: "456", seedHex: "44".repeat(32), viewKeyIndex: 1 });
  const outputs = [
    { sats: 330, scriptHex: payoutScript("44") },
    { sats: 330, scriptHex: payoutScript("45") },
  ];
  const payload = createListingPayload({
    shareTableAtomic: ["100000000000", "100000000000"],
    sharePricesSats: [120000, 120000],
    currentPrice: 120,
    outputs,
    sellerRefundPk: seller.sellerRefundPk,
    sellerRefundViewPkHex: seller.sellerRefundViewPkHex,
    sellerRecognitionCiphertextHex: seller.ciphertextHex,
    rulesVersion: 1,
    noteRoot: await computeNoteTreeRoot([]),
  });
  return { txid: LISTING_TXID, inputs: [], outputs, marketPayloadHex: payload.payloadHex };
}

// The lots of LISTING_TXID as /market/lots and the wallet's statusView (from /status-view) show them.
function shownLots(chainState) {
  const snapshot = {
    ledger: chainState.ledger,
    nodeLedger: chainState.nodeLedger,
    height: chainState.height,
    stateRoot: chainState.stateRoot,
  };
  const market = marketLotsView(snapshot, { limit: 500 })
    .lots.filter((lot) => lot.listingTxid === LISTING_TXID)
    .map((lot) => [lot.lotIndex, lot.listedHeight]);
  const raw = JSON.parse(JSON.stringify(statusViewRawView(snapshot, { network: "regtest" })));
  const wallet = buildStatusView(raw, { network: "regtest", config });
  const statusViewLots = (wallet.market.listings.find((listing) => listing.id === LISTING_TXID)?.lots ?? []).map(
    (lot) => [lot.lotIndex, lot.listedHeight],
  );
  return { market, statusViewLots };
}

test("listedHeight is the LIST's confirmation height and follows a reorg", async () => {
  const listing = await listingTransaction();
  const chainState = await createMarketChainStateForTesting({
    ...supply,
    config: marketConfig,
    startHeight: 1,
    initialNodeLedger: nodeLedgerWithOneStake(),
    verifyListing: async () => ({ valid: true }),
  });
  const [blockOne, branchA2, branchB2, branchB3] = withSyntheticPayloadCarriers([
    { height: 1, blockHash: hash("b1"), transactions: [] },
    { height: 2, blockHash: hash("b2"), transactions: [listing] },
    { height: 2, blockHash: hash("d2"), transactions: [] },
    { height: 3, blockHash: hash("d3"), transactions: [listing] },
  ]);
  await chainState.apply(blockOne);
  await chainState.apply(branchA2);
  const listed = chainState.ledger.listings.get(LISTING_TXID);
  assert.deepEqual(
    listed.lots.map((lot) => lot.confirmedHeight),
    [2, 2],
  );
  assert.deepEqual(shownLots(chainState), {
    market: [
      [0, 2],
      [1, 2],
    ],
    statusViewLots: [
      [0, 2],
      [1, 2],
    ],
  });

  // The reorg drops the LIST block: the lots leave both views.
  await chainState.rollbackTo(1);
  assert.deepEqual(shownLots(chainState), { market: [], statusViewLots: [] });

  // The other branch confirms the same LIST one block later: listedHeight moves with it.
  await chainState.apply(branchB2);
  await chainState.apply(branchB3);
  assert.deepEqual(shownLots(chainState), {
    market: [
      [0, 3],
      [1, 3],
    ],
    statusViewLots: [
      [0, 3],
      [1, 3],
    ],
  });
});

// One BUY transaction settles each lot it spends in an event of its own (core market-replay-spend.mjs). The explorer
// merges them into one transaction view; rejected events carry no price and add nothing to its total.
import assert from "node:assert/strict";
import test from "node:test";
import { createChainFollower } from "../node-api/chain-follower.mjs";
import { createExplorerBlockRecord } from "../node-api/explorer.mjs";
import { decodeZsatPayloadBrowser } from "../src/market-payload-browser.mjs";
import { computeMarketPayloadHbody } from "../../packages/zsat-core/src/encoding/market-payload-staking.mjs";
import { createMarketChainStateForTesting } from "../../packages/zsat-core/src/testing/market-chain-state.mjs";
import { createValidatedTestConfiguration } from "../../packages/zsat-core/src/testing/test-configuration.mjs";
import { m4ReplayCallbacks, readM4Fixture } from "./helpers/m4-note-scan-fixture.mjs";

const listingTxid = "11".repeat(32);
const buyTxid = "44".repeat(32);
const ledger = {
  listings: new Map([
    [
      listingTxid,
      {
        lots: [
          { valueAtomic: "900", priceSats: "700" },
          { valueAtomic: "500", priceSats: "600" },
        ],
      },
    ],
  ]),
  roundSales: [],
  noteCommitments: [],
  spentNullifiers: new Set(),
  mintedAtomic: 0n,
  circulatingAtomic: 0n,
  burnedAtomic: 0n,
  shieldedPoolAtomic: 0n,
  currentPrice: 0n,
};
const event = (type, lotIndex, accepted) => ({
  type,
  txid: buyTxid,
  txIndex: 1,
  accepted,
  listingId: listingTxid,
  lotIndex,
  burnAtomic: "0",
});
const transactionsOf = (events) =>
  createExplorerBlockRecord({
    block: { time: 1_800_000_000, transactions: [] },
    events,
    ledger,
    nodeLedger: { stakes: new Map() },
    height: 12,
    blockHash: "aa".repeat(32),
    stateRoot: "bb".repeat(32),
  }).transactions;
const rejected = (type) => ({
  txid: buyTxid,
  type,
  valid: false,
  reason: "transaction rejected by replay validation",
});
const firstLot = { amountAtomic: "900", priceSats: "700" };
const secondLot = { amountAtomic: "500", priceSats: "600" };

test("a BUY with every lot sold lists both lots and their total, as before", () => {
  assert.deepEqual(transactionsOf([event("BUY", 0, true), event("BUY", 1, true)]), [
    { txid: buyTxid, type: "BUY", valid: true, lots: [firstLot, secondLot], totalPriceSats: "1300", burnAtomic: "0" },
  ]);
});

test("a BUY whose lots are all rejected is one rejected transaction without a price", () => {
  assert.deepEqual(transactionsOf([event("BUY", 0, false), event("BUY", 1, false)]), [rejected("BUY")]);
});

test("a sold lot then a rejected one: the total is the sold lot's price", () => {
  assert.deepEqual(transactionsOf([event("BUY", 0, true), event("BUY", 1, false)]), [
    { txid: buyTxid, type: "BUY", valid: true, lots: [firstLot], totalPriceSats: "700", burnAtomic: "0" },
  ]);
});

test("a rejected lot then a sold one: the first event's verdict, the sold lot and its price", () => {
  assert.deepEqual(transactionsOf([event("BUY", 0, false), event("BUY", 1, true)]), [
    { ...rejected("BUY"), lots: [secondLot], totalPriceSats: "600" },
  ]);
});

test("UNKNOWN and BUY events of one transaction, in either order, give no price", () => {
  assert.deepEqual(transactionsOf([event("UNKNOWN", 0, false), event("BUY", 1, false)]), [rejected("UNKNOWN")]);
  assert.deepEqual(transactionsOf([event("BUY", 0, false), event("UNKNOWN", 1, false)]), [rejected("BUY")]);
});

// The m4 fixture's two-lot BUY in block 724 (6d952df4...), with its first seller output 1 sat short and the hbody
// recomputed for the new outputs: replay rejects both lots ("BUY seller payout 0 is incorrect") and refunds them.
let fixture = null;
const UNDERPAID_HEIGHT = 724;
const BUY_TXID = "6d952df485d5f489be14e61cce0cf3e01bf928f2830c8fd572400fe500df9e42";

function underpaidBuy() {
  const tx = fixture.blocks[UNDERPAID_HEIGHT].transactions.find((item) => item.txid === BUY_TXID);
  const payload = decodeZsatPayloadBrowser(tx.zsat_payload_hex);
  const outputs = tx.outputs.map((output, index) => (index === 0 ? { ...output, sats: output.sats - 1 } : output));
  const fields = { ...payload };
  for (const key of ["type", "version", "envelopeHex", "envelope", "hbody", "encodingVersion"]) delete fields[key];
  const hbody = computeMarketPayloadHbody({ type: "BUY", fields, outputs, envelope: payload.envelope });
  // The payload carries hbody as a 32-byte little-endian field element.
  const le = (value) => Buffer.from(BigInt(value).toString(16).padStart(64, "0"), "hex").reverse().toString("hex");
  assert.equal(tx.zsat_payload_hex.split(le(payload.hbody)).length, 2);
  return { ...tx, outputs, zsat_payload_hex: tx.zsat_payload_hex.replace(le(payload.hbody), le(hbody)) };
}

async function chainStateForFixture() {
  const testConfiguration = createValidatedTestConfiguration(fixture.config);
  return createMarketChainStateForTesting(
    { config: fixture.config, ...m4ReplayCallbacks(fixture.config, testConfiguration) },
    testConfiguration,
  );
}

test("a node follows past an underpaid two-lot BUY with the state roots of plain replay", async () => {
  fixture = await readM4Fixture();
  const tipHeight = UNDERPAID_HEIGHT + 1;
  const edited = underpaidBuy();
  const chain = fixture.blocks.slice(0, tipHeight + 1).map((block) => ({
    ...block,
    hash: block.block_hash,
    transactions: block.transactions.map((tx) => (tx.txid === BUY_TXID ? edited : tx)),
  }));
  const replay = await chainStateForFixture();
  const replayRoots = [];
  for (const block of chain) {
    await replay.apply(block);
    replayRoots.push(replay.stateRoot);
  }
  // The refunds of block 724 change the state, so the roots compared below are not just those of the block before.
  assert.notEqual(replayRoots[UNDERPAID_HEIGHT], replayRoots[UNDERPAID_HEIGHT - 1]);

  const chainState = await chainStateForFixture();
  const apply = chainState.apply;
  let buyEvents = [];
  chainState.apply = async (block) => {
    const root = await apply(block);
    if (block.height === UNDERPAID_HEIGHT) buyEvents = chainState.lastBlockEvents.filter((e) => e.txid === BUY_TXID);
    return root;
  };
  const follower = createChainFollower({
    chainState,
    network: "regtest",
    blockSource: {
      getTipHeight: async () => tipHeight,
      getBlockHash: async (height) => chain[height].hash,
      getMarketBlock: async (height) => chain[height],
    },
  });
  const previousWarn = console.warn;
  console.warn = () => {};
  try {
    assert.equal(await follower.sync(), tipHeight);
  } finally {
    console.warn = previousWarn;
  }
  assert.deepEqual(
    buyEvents.map((item) => [item.type, item.accepted, item.outcome, item.reason]),
    [
      ["BUY", false, "refunded", "BUY seller payout 0 is incorrect"],
      ["BUY", false, "refunded", "BUY seller payout 0 is incorrect"],
    ],
  );
  const records = await follower.read((snapshot) =>
    [UNDERPAID_HEIGHT, tipHeight].map((h) => snapshot.blockRecords.get(h)),
  );
  assert.deepEqual(
    records.map((record) => record.stateRoot),
    [replayRoots[UNDERPAID_HEIGHT], replayRoots[tipHeight]],
  );
  assert.deepEqual(
    records[0].explorer.transactions.find((transaction) => transaction.txid === BUY_TXID),
    { txid: BUY_TXID, type: "BUY", valid: false, reason: "transaction rejected by replay validation" },
  );
});

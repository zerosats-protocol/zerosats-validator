// Wallet scan v2 (M20): /market/lots carries blockHash and lotsDigest, a digest over every lot the query matches.
// Fixed vectors were cross-checked with a Python implementation (hashlib, struct.pack("<I", ...)).
import test from "node:test";
import assert from "node:assert/strict";
import { LOTS_DIGEST_DOMAIN, LOTS_DIGEST_VERSION, lotsDigest } from "../src/lots-digest.mjs";
import { marketLotsView } from "../node-api/views.mjs";
import { chainOf, startNode } from "./helpers/node-api-fixture.mjs";

const VECTOR_LOTS = [
  {
    listingTxid: "ab".repeat(32),
    lotIndex: 0,
    listedHeight: 12,
    status: "open",
    unitPriceSats: 15,
    valueAtomic: "1000",
    assignedStakeTxid: null,
    nodePayoutScriptHex: `5120${"77".repeat(32)}`,
    anchorSpentInMempool: false,
  },
  {
    listingTxid: "cd".repeat(32),
    lotIndex: 1,
    listedHeight: null,
    status: "upgrade_expired",
    unitPriceSats: 16,
    valueAtomic: "2500",
    assignedStakeTxid: "ef".repeat(32),
    nodePayoutScriptHex: null,
  },
];
const VECTOR_VIEW = { network: "regtest", height: 20, blockHash: "11".repeat(32) };

test("lotsDigest matches the fixed vectors", () => {
  assert.equal(LOTS_DIGEST_VERSION, 1);
  assert.equal(LOTS_DIGEST_DOMAIN, "ZSAT-LOTS-DIGEST-v1\0");
  assert.equal(
    lotsDigest({ ...VECTOR_VIEW, lots: VECTOR_LOTS }),
    "f1fcd1e76c0efec8691944305dc17395005ad6364e95eba714b1a4e886fbea74",
  );
  assert.equal(
    lotsDigest({ ...VECTOR_VIEW, minPriceSats: 10, lots: [] }),
    "86ca59ee8587350ea5c86bbea1c2661caf6277aebbbbebd093eb84adf479ace8",
  );
});

test("every digested field changes the digest; mempool and derived fields do not", () => {
  const reference = lotsDigest({ ...VECTOR_VIEW, lots: VECTOR_LOTS });
  const changeFirstLot = (fields) => [{ ...VECTOR_LOTS[0], ...fields }, VECTOR_LOTS[1]];
  const changes = {
    listingTxid: changeFirstLot({ listingTxid: "ac".repeat(32) }),
    lotIndex: changeFirstLot({ lotIndex: 1 }),
    listedHeight: changeFirstLot({ listedHeight: 11 }),
    listedHeightNull: changeFirstLot({ listedHeight: null }),
    assignedStakeTxidEmptyString: changeFirstLot({ assignedStakeTxid: "" }),
    status: changeFirstLot({ status: "upgrade_expired" }),
    unitPriceSats: changeFirstLot({ unitPriceSats: 16 }),
    valueAtomic: changeFirstLot({ valueAtomic: "1001" }),
    assignedStakeTxid: changeFirstLot({ assignedStakeTxid: "ef".repeat(32) }),
    nodePayoutScriptHex: changeFirstLot({ nodePayoutScriptHex: `5120${"78".repeat(32)}` }),
    omitted: [VECTOR_LOTS[1]],
    reordered: [VECTOR_LOTS[1], VECTOR_LOTS[0]],
    duplicated: [...VECTOR_LOTS, VECTOR_LOTS[1]],
  };
  for (const [name, lots] of Object.entries(changes)) {
    assert.notEqual(lotsDigest({ ...VECTOR_VIEW, lots }), reference, name);
  }
  for (const [name, view] of Object.entries({
    height: { ...VECTOR_VIEW, height: 21 },
    blockHash: { ...VECTOR_VIEW, blockHash: "12".repeat(32) },
    network: { ...VECTOR_VIEW, network: "signet" },
    minPrice: { ...VECTOR_VIEW, minPriceSats: 0 },
    blockHashEmptyString: { ...VECTOR_VIEW, blockHash: "" },
    maxPrice: { ...VECTOR_VIEW, maxPriceSats: 100 },
  })) {
    assert.notEqual(lotsDigest({ ...view, lots: VECTOR_LOTS }), reference, name);
  }
  const sameLots = changeFirstLot({
    anchorSpentInMempool: true,
    anchorSpendingTxid: "99".repeat(32),
    priceSats: "15000",
    presigned: true,
  });
  assert.equal(lotsDigest({ ...VECTOR_VIEW, lots: sameLots }), reference);
});

// Lots at several prices in three listings, put straight into a node's ledger as LIST replay would leave them.
function addLots(node) {
  const listings = [
    { id: "a1".repeat(32), prices: [15, 15, 17], assignedStakeTxid: null },
    { id: "b2".repeat(32), prices: [16, 15], assignedStakeTxid: "cd".repeat(32) },
    { id: "c3".repeat(32), prices: [20, 18], assignedStakeTxid: null },
  ];
  for (const [listingIndex, listing] of listings.entries()) {
    node.chainState.ledger.listings.set(listing.id, {
      id: listing.id,
      assignedStakeTxid: listing.assignedStakeTxid,
      nodePayoutScriptHex: `5120${String(listingIndex + 7).repeat(64)}`,
      sellerRefundPk: "123",
      sellerRefundViewPkHex: "22".repeat(32),
      rulesVersion: 1,
      lots: listing.prices.map((unitPriceSats, lotIndex) => ({
        lotIndex,
        unitPriceSats,
        priceSats: BigInt(unitPriceSats) * 1000n,
        valueAtomic: String(1000 + lotIndex),
        status: lotIndex === 1 && listingIndex === 2 ? "sold" : "open",
        confirmedHeight: 2 + listingIndex,
        anchorOutpoint: `${listing.id}:${lotIndex}`,
        anchorScriptHex: `5120${"88".repeat(32)}`,
      })),
    });
  }
}

// Every page of a /market/lots query, as a wallet reads it.
async function allLots(node, query) {
  const lots = [];
  let first;
  for (let offset = 0; ; offset += 2) {
    const { status, body } = await node.get(`/market/lots?limit=2&offset=${offset}${query}`);
    assert.equal(status, 200);
    first ??= body;
    assert.equal(body.lotsDigest, first.lotsDigest, "every page carries the digest of the whole query");
    lots.push(...body.lots);
    if (offset + 2 >= body.total) return { first, lots };
  }
}

test("nodes on one chain agree on lotsDigest, and a wallet recomputes it from every page of a query", async () => {
  const first = await startNode(chainOf(6));
  const second = await startNode(chainOf(6));
  addLots(first);
  addLots(second);
  try {
    for (const [query, minPriceSats, maxPriceSats] of [
      ["", null, null],
      ["&minPrice=16", 16, null],
      ["&minPrice=15&maxPrice=17", 15, 17],
    ]) {
      const fromFirst = await allLots(first, query);
      const fromSecond = await allLots(second, query);
      assert.equal(fromFirst.first.lotsDigestVersion, 1);
      assert.equal(fromFirst.first.height, 5);
      assert.match(fromFirst.first.blockHash, /^[0-9a-f]{64}$/);
      assert.equal(fromSecond.first.lotsDigest, fromFirst.first.lotsDigest, query);
      assert.equal(fromFirst.lots.length, fromFirst.first.total);
      const view = {
        network: "regtest",
        height: fromFirst.first.height,
        blockHash: fromFirst.first.blockHash,
        minPriceSats,
        maxPriceSats,
      };
      assert.equal(lotsDigest({ ...view, lots: fromFirst.lots }), fromFirst.first.lotsDigest, query);
      // A node that left a lot out of its pages no longer matches.
      assert.notEqual(lotsDigest({ ...view, lots: fromFirst.lots.slice(1) }), fromFirst.first.lotsDigest, query);
    }
    // A node that changed a node payout script shows it in its digest.
    const changed = await startNode(chainOf(6));
    try {
      addLots(changed);
      changed.chainState.ledger.listings.get("b2".repeat(32)).nodePayoutScriptHex = `5120${"99".repeat(32)}`;
      assert.notEqual((await allLots(changed, "")).first.lotsDigest, (await allLots(first, "")).first.lotsDigest);
    } finally {
      await changed.close();
    }
  } finally {
    await first.close();
    await second.close();
  }
});

test("a node computes a query's lotsDigest once per view and keeps nodes apart", () => {
  const blockRecords = (height, hash) => new Map([[height, { hash }]]);
  const ledgerWithOneLot = (unitPriceSats) => ({
    listings: new Map([
      [
        "a1".repeat(32),
        {
          id: "a1".repeat(32),
          assignedStakeTxid: null,
          nodePayoutScriptHex: `5120${"77".repeat(32)}`,
          lots: [{ lotIndex: 0, unitPriceSats, priceSats: 0n, valueAtomic: "1", status: "open", confirmedHeight: 1 }],
        },
      ],
    ]),
  });
  const ledger = ledgerWithOneLot(15);
  const snapshot = { height: 9, ledger, blockRecords: blockRecords(9, "09".repeat(32)) };
  const options = { limit: 10, network: "regtest" };
  const first = marketLotsView(snapshot, options).lotsDigest;
  // Within one view the digest comes from the cache (a ledger changes only with a new block).
  ledger.listings.get("a1".repeat(32)).lots[0].valueAtomic = "2";
  assert.equal(marketLotsView(snapshot, options).lotsDigest, first);
  // Other price bounds, a new block and another node's ledger are computed afresh.
  assert.notEqual(marketLotsView(snapshot, { ...options, minPriceSats: 1 }).lotsDigest, first);
  const next = { height: 10, ledger, blockRecords: blockRecords(10, "0a".repeat(32)) };
  const nextView = marketLotsView(next, options);
  assert.equal(
    nextView.lotsDigest,
    lotsDigest({ network: "regtest", height: 10, blockHash: "0a".repeat(32), lots: nextView.lots }),
  );
  const otherNode = { ...snapshot, ledger: ledgerWithOneLot(16) };
  const otherView = marketLotsView(otherNode, options);
  assert.equal(
    otherView.lotsDigest,
    lotsDigest({ network: "regtest", height: 9, blockHash: "09".repeat(32), lots: otherView.lots }),
  );
  assert.notEqual(otherView.lotsDigest, first);
});

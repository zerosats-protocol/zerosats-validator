import assert from "node:assert/strict";
import test from "node:test";
import { createExplorerBlockRecord, explorerBlocksView, explorerSeriesView } from "../node-api/explorer.mjs";
import { notesScanView } from "../node-api/views.mjs";
import config from "../config.json" with { type: "json" };
import { replayMarketBlocks } from "../src/market-chain-replay.mjs";
import { computeNoteTreeRoot } from "../src/note-tree.mjs";
import { withSyntheticPayloadCarriers } from "./helpers/payload-carrier-fixture.mjs";
import { encodeMarketPayload } from "../../packages/zsat-core/src/encoding/market-payload-codec.mjs";
import { Bytes } from "../../packages/zsat-core/src/encoding/bytes.mjs";
import { computeHbody } from "../../packages/zsat-core/src/encoding/hbody.mjs";
import goldenVectors from "../fixtures/encoding-v1/golden-vectors.json" with { type: "json" };

const listingTxid = "11".repeat(32);
const stakeTxid = "22".repeat(32);
const payoutScriptHex = `0014${"ab".repeat(20)}`;

test("explorer replay records expose each supported transaction type through public field allowlists", () => {
  const events = [
    {
      type: "MINT",
      txid: "01".repeat(32),
      accepted: true,
      mintedShares: 3,
      stage: 2,
      totalPriceSats: "1234",
      hasReferrer: true,
      buyerPk: "private-owner",
      rewardOwnerPk: "private-referrer",
    },
    { type: "CLAIM", txid: "02".repeat(32), accepted: true, records: ["entitlement-1", "entitlement-2"] },
    {
      type: "LIST",
      txid: listingTxid,
      accepted: true,
      lots: [{ amountAtomic: "900", priceSats: "700" }],
      sellerBurnAtomic: "10",
    },
    { type: "BUY", txid: "04".repeat(32), accepted: true, listingId: listingTxid, lotIndex: 0, burnAtomic: "0" },
    { type: "CANCEL", txid: "05".repeat(32), accepted: true, listingId: listingTxid, lotIndex: 0, burnAtomic: "0" },
    {
      type: "TRANSFER",
      txid: "06".repeat(32),
      accepted: true,
      nullifiers: ["31", "32"],
      outputCommitments: ["41", "42"],
      feePayerKind: "node relay",
      actualFeeSats: 51n,
    },
    {
      type: "STAKE",
      txid: stakeTxid,
      accepted: true,
      stakeAtomic: "5000",
      nodePayoutScriptHex: payoutScriptHex,
    },
    {
      type: "UNSTAKE",
      txid: "08".repeat(32),
      accepted: true,
      stakeAtomic: "5000",
      nodePayoutScriptHex: payoutScriptHex,
    },
    { type: "DIGEST", txid: "09".repeat(32), accepted: true, stateRoot: "root-hex", apiUrl: "https://node.invalid" },
    { type: "VOUCHER_BUY", txid: "0a".repeat(32), accepted: true, count: 4 },
  ];
  const ledger = {
    listings: new Map([[listingTxid, { lots: [{ valueAtomic: "900", priceSats: "700" }] }]]),
    roundSales: [{ height: 12, amountSats: "700" }],
    noteCommitments: ["41", "42"],
    spentNullifiers: new Set(["31", "32"]),
    mintedAtomic: 3000n,
    circulatingAtomic: 2900n,
    burnedAtomic: 10n,
    shieldedPoolAtomic: 2000n,
    currentPrice: 7n,
  };
  const nodeLedger = { stakes: new Map([[stakeTxid, { stakeAtomic: "5000", nodePayoutScriptHex: payoutScriptHex }]]) };
  const record = createExplorerBlockRecord({
    block: { time: 1_800_000_000, transactions: [] },
    events,
    ledger,
    nodeLedger,
    height: 12,
    blockHash: "aa".repeat(32),
    stateRoot: "bb".repeat(32),
  });
  const transactions = new Map(record.transactions.map((transaction) => [transaction.type, transaction]));

  assert.deepEqual(Object.keys(transactions.get("MINT")).sort(), [
    "hasReferrer",
    "paidSats",
    "shares",
    "stage",
    "txid",
    "type",
    "valid",
  ]);
  assert.deepEqual(transactions.get("MINT"), {
    txid: "01".repeat(32),
    type: "MINT",
    valid: true,
    shares: "3",
    stage: 2,
    paidSats: "1234",
    hasReferrer: true,
  });
  assert.deepEqual(transactions.get("CLAIM"), {
    txid: "02".repeat(32),
    type: "CLAIM",
    valid: true,
    entitlementCount: 2,
  });
  assert.deepEqual(transactions.get("LIST").lots, [{ amountAtomic: "900", priceSats: "700" }]);
  assert.equal(transactions.get("LIST").burnAtomic, "10");
  assert.deepEqual(transactions.get("BUY").lots, [{ amountAtomic: "900", priceSats: "700" }]);
  assert.equal(transactions.get("BUY").totalPriceSats, "700");
  assert.equal(transactions.get("BUY").burnAtomic, "0");
  assert.deepEqual(transactions.get("CANCEL").lots, [{ amountAtomic: "900", priceSats: "700" }]);
  assert.equal(transactions.get("CANCEL").burnAtomic, "0");
  assert.deepEqual(transactions.get("TRANSFER"), {
    txid: "06".repeat(32),
    type: "TRANSFER",
    valid: true,
    nullifiers: ["31", "32"],
    commitments: ["41", "42"],
    feePayer: "node relay",
    feeSats: "51",
  });
  assert.equal(transactions.get("STAKE").amountAtomic, "5000");
  assert.equal(transactions.get("STAKE").payoutScriptHex, payoutScriptHex);
  assert.equal(transactions.get("UNSTAKE").amountAtomic, "5000");
  assert.equal(transactions.get("DIGEST").stateRoot, "root-hex");
  assert.equal(transactions.get("DIGEST").apiUrl, "https://node.invalid");
  assert.equal(transactions.get("VOUCHER_BUY").count, "4");
  assert.deepEqual(Object.keys(transactions.get("CLAIM")).sort(), ["entitlementCount", "txid", "type", "valid"]);
  assert.equal(JSON.stringify(record).includes("private-owner"), false);
  assert.equal(JSON.stringify(record).includes("private-referrer"), false);
  assert.deepEqual(record.stats, {
    issuedAtomic: "3000",
    circulatingAtomic: "2900",
    burnedAtomic: "10",
    shieldedPoolAtomic: "2000",
    notesTotal: "2",
    nullifiersTotal: "2",
    priceSatsPerZsat: "7",
    tradeVolumeSats: "700",
    nodes: "0",
  });
});

test("explorer rejects a missing required ledger integer instead of reporting zero", () => {
  assert.throws(
    () =>
      createExplorerBlockRecord({
        block: { time: 1_800_000_000, transactions: [] },
        events: [],
        ledger: {
          circulatingAtomic: 0n,
          burnedAtomic: 0n,
          shieldedPoolAtomic: 0n,
          noteCommitments: [],
          spentNullifiers: new Set(),
          roundSales: [],
        },
        nodeLedger: { stakes: new Map() },
        height: 0,
        blockHash: "aa".repeat(32),
        stateRoot: "bb".repeat(32),
      }),
    { name: "TypeError", message: "explorer integer field is missing: mintedAtomic" },
  );
});

test("TRANSFER-only block changes explorer totals only for notes and nullifiers", () => {
  const baseLedger = {
    mintedAtomic: 3000n,
    circulatingAtomic: 2900n,
    burnedAtomic: 100n,
    shieldedPoolAtomic: 2000n,
    currentPrice: 7n,
    noteCommitments: ["old-note"],
    spentNullifiers: new Set(["old-nullifier"]),
    roundSales: [],
  };
  const transferLedger = {
    ...baseLedger,
    noteCommitments: [...baseLedger.noteCommitments, "new-note-1", "new-note-2"],
    spentNullifiers: new Set([...baseLedger.spentNullifiers, "new-nullifier-1", "new-nullifier-2"]),
  };
  const blockFields = {
    block: { time: 1_800_000_000, transactions: [] },
    nodeLedger: { stakes: new Map() },
    height: 12,
    blockHash: "aa".repeat(32),
    stateRoot: "bb".repeat(32),
  };
  const before = createExplorerBlockRecord({ ...blockFields, events: [], ledger: baseLedger }).stats;
  const after = createExplorerBlockRecord({
    ...blockFields,
    events: [{ type: "TRANSFER", txid: "11".repeat(32), accepted: true }],
    ledger: transferLedger,
  }).stats;

  assert.deepEqual(before, {
    issuedAtomic: "3000",
    circulatingAtomic: "2900",
    burnedAtomic: "100",
    shieldedPoolAtomic: "2000",
    notesTotal: "1",
    nullifiersTotal: "1",
    priceSatsPerZsat: "7",
    tradeVolumeSats: "0",
    nodes: "0",
  });
  assert.deepEqual(after, {
    issuedAtomic: "3000",
    circulatingAtomic: "2900",
    burnedAtomic: "100",
    shieldedPoolAtomic: "2000",
    notesTotal: "3",
    nullifiersTotal: "3",
    priceSatsPerZsat: "7",
    tradeVolumeSats: "0",
    nodes: "0",
  });
});

test("real replay marks self-paid and node-relayed TRANSFERs from their public payload field", async () => {
  const transferVector = goldenVectors.find((vector) => vector.type === "TRANSFER").input;
  const noteRoot = String(await computeNoteTreeRoot([]));
  const relayScriptHex = `5120${"44".repeat(32)}`;
  const transferRows = [
    { txid: "61".repeat(32), feePayerKind: "self", relayNodePayoutScriptHex: undefined, nullifier: "601" },
    { txid: "62".repeat(32), feePayerKind: "node relay", relayNodePayoutScriptHex: relayScriptHex, nullifier: "602" },
  ];
  const transactions = transferRows.map((row) => {
    const outputs = [{ sats: 100, scriptHex: "51" }];
    const envelope = Bytes.from(transferVector.envelopeHex, "hex");
    const noteCiphertext = Bytes.concat(
      transferVector.ciphertextsHex.map((ciphertext) => Bytes.from(ciphertext, "hex")),
    );
    const hbody = computeHbody({
      outputs: outputs.map((output) => ({ valueSats: output.sats, script: Bytes.from(output.scriptHex, "hex") })),
      envelope,
      noteCiphertext,
      ...(row.relayNodePayoutScriptHex === undefined ? {} : { relayNodePayoutScriptHex: row.relayNodePayoutScriptHex }),
    });
    const marketPayload = encodeMarketPayload("TRANSFER", {
      ...transferVector,
      root: noteRoot,
      hbody: hbody.toString(),
      proof: Uint8Array.from(Bytes.from(transferVector.proof, "hex")),
      nullifiers: [row.nullifier, `${row.nullifier}1`],
      outputCommitments: [`${row.nullifier}2`, `${row.nullifier}3`],
      ...(row.relayNodePayoutScriptHex === undefined ? {} : { relayNodePayoutScriptHex: row.relayNodePayoutScriptHex }),
    });
    return {
      txid: row.txid,
      inputs: [
        {
          txid: `${row.txid.slice(0, 2)}ff`.padEnd(64, "0"),
          vout: 0,
          prevout: { sats: 100, scriptHex: `0014${"ab".repeat(20)}` },
        },
      ],
      outputs,
      marketPayloadHex: marketPayload.toString("hex"),
    };
  });
  const block = { height: 0, blockHash: "63".repeat(32), time: 1_800_000_000, transactions };
  const replay = await replayMarketBlocks({
    config,
    blocks: withSyntheticPayloadCarriers([block]),
    verifyTransfer: async ({ payload }) => ({
      valid: true,
      root: payload.root,
      nullifiers: payload.nullifiers,
      outputCommitments: payload.outputCommitments,
    }),
  });
  const explorer = createExplorerBlockRecord({
    block,
    events: replay.events,
    ledger: replay.ledger,
    nodeLedger: replay.nodeLedger,
    height: 0,
    blockHash: block.blockHash,
    stateRoot: replay.stateRoot,
  });
  assert.deepEqual(
    explorer.transactions.map((transaction) => [transaction.txid, transaction.feePayer, transaction.feeSats]),
    [
      [transferRows[0].txid, "self", "0"],
      [transferRows[1].txid, "node relay", "0"],
    ],
  );
  assert.deepEqual(
    replay.events.map((event) => event.feePayerKind),
    ["self", "node relay"],
  );
});

test("volume series sums every block in a fixed bucket while other metrics use its final snapshot", () => {
  const blockRecords = new Map(
    [
      [144, "10", "100"],
      [145, "20", "200"],
      [287, "30", "300"],
    ].map(([height, tradeVolumeSats, issuedAtomic]) => [
      height,
      {
        height,
        explorer: {
          height,
          blockHash: "aa".repeat(32),
          stateRoot: "bb".repeat(32),
          stats: { tradeVolumeSats, issuedAtomic },
        },
      },
    ]),
  );
  const snapshot = {
    height: 287,
    stateRoot: "bb".repeat(32),
    blockRecords,
    explorerSeriesCache: new Map(),
  };
  assert.deepEqual(explorerSeriesView(snapshot, { metric: "volume", from: 144, to: 287, points: 500 }).points, [
    { height: 144, value: "60" },
  ]);
  assert.deepEqual(explorerSeriesView(snapshot, { metric: "issued", from: 144, to: 287, points: 500 }).points, [
    { height: 144, value: "300" },
  ]);
});

// Fable full review 12-11 (2) H-1: request walks are bounded by the recorded heights, not by the request's numbers.
function recordedSnapshot({ firstRecordedHeight, tip }) {
  const blockRecords = new Map();
  for (let height = firstRecordedHeight; height <= tip; height += 1) {
    blockRecords.set(height, {
      height,
      hash: height.toString(16).padStart(64, "0"),
      explorer: {
        height,
        blockHash: height.toString(16).padStart(64, "0"),
        timestamp: 1_700_000_000 + height,
        stateRoot: "bb".repeat(32),
        counts: {},
        stats: { tradeVolumeSats: "1", issuedAtomic: String(height) },
      },
    });
  }
  return { height: tip, stateRoot: "bb".repeat(32), firstRecordedHeight, blockRecords, explorerSeriesCache: new Map() };
}

test("explorer blocks: a cursor far above the tip answers at once, as the tip", () => {
  const snapshot = recordedSnapshot({ firstRecordedHeight: 330_000, tip: 334_600 });
  const fromTip = explorerBlocksView(snapshot, { cursor: null, limit: 50 });
  for (const cursor of ["9999999999", "4294967296", "334601", "334700"]) {
    const started = process.hrtime.bigint();
    const view = explorerBlocksView(snapshot, { cursor, limit: 50 });
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
    assert.ok(elapsedMs < 200, `cursor ${cursor} took ${elapsedMs} ms`);
    assert.deepEqual(view, fromTip, `cursor ${cursor}`);
  }
  assert.deepEqual(
    explorerBlocksView(snapshot, { cursor: "334600", limit: 2 }).blocks.map((block) => block.height),
    [334_599, 334_598],
  );
});

test("explorer blocks: a cursor at or below the first recorded height gives an empty page, no walk to 0", () => {
  const snapshot = recordedSnapshot({ firstRecordedHeight: 330_000, tip: 330_010 });
  for (const cursor of ["330000", "1", "0"]) {
    const view = explorerBlocksView(snapshot, { cursor, limit: 50 });
    assert.deepEqual(view.blocks, []);
    assert.equal(view.nextCursor, null);
  }
  const last = explorerBlocksView(snapshot, { cursor: "330002", limit: 50 });
  assert.deepEqual(
    last.blocks.map((block) => block.height),
    [330_001, 330_000],
  );
  // A snapshot that does not name its first recorded height keeps the old floor, 0.
  const { firstRecordedHeight, ...unnamed } = snapshot;
  assert.equal(firstRecordedHeight, 330_000);
  assert.deepEqual(explorerBlocksView(unnamed, { cursor: "330002", limit: 50 }), last);
});

test("explorer series and notes scan start at the first recorded height with the same answer", () => {
  const snapshot = recordedSnapshot({ firstRecordedHeight: 330_000, tip: 330_300 });
  const { firstRecordedHeight, ...unnamed } = snapshot;
  assert.equal(firstRecordedHeight, 330_000);
  const series = explorerSeriesView(snapshot, { metric: "volume", from: 0, to: 2 ** 32, points: 500 });
  const seriesUnnamed = explorerSeriesView(
    { ...unnamed, explorerSeriesCache: new Map() },
    { metric: "volume", from: 0, to: 2 ** 32, points: 500 },
  );
  assert.deepEqual(series, seriesUnnamed);
  assert.ok(series.points.length > 0);
  const scan = notesScanView(snapshot, { fromHeight: 0, limit: 10 });
  assert.deepEqual(scan, notesScanView(unnamed, { fromHeight: 0, limit: 10 }));
  assert.equal(scan.fromHeight, 0);
  assert.deepEqual(
    scan.blocks.map((block) => block.height),
    [330_000, 330_001, 330_002, 330_003, 330_004, 330_005, 330_006, 330_007, 330_008, 330_009],
  );
  assert.equal(scan.nextHeight, 330_010);
});

// Commit replacement recovery: the follower's compact recent spend index and the /outspend and /tx lookups.
import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_RECENT_SPEND_WINDOW_BLOCKS,
  createRecentSpendIndex,
  outpointKey,
} from "../node-api/recent-spend-index.mjs";
import { OutspendRequestError, createOutspendService } from "../node-api/outspend.mjs";

const txid = (byte) => byte.repeat(32);
const FUNDING = txid("f1");
const COMMIT = txid("c1");
const REPLACEMENT = txid("c2");
const CARRIER_SCRIPT = `5120${"aa".repeat(32)}`;

function block(transactions) {
  return transactions.map(([id, inputs]) => ({
    txid: id,
    inputs: inputs.map(([prevTxid, vout]) => ({ txid: prevTxid, vout, prevout: { sats: 1000, scriptHex: "00" } })),
  }));
}

test("the recent spend index finds spends by outpoint, keeps its window and drops reorged blocks", () => {
  const index = createRecentSpendIndex({ windowBlocks: 3 });
  assert.equal(DEFAULT_RECENT_SPEND_WINDOW_BLOCKS, 144);
  const coinbase = { txid: txid("0c"), inputs: [{ txid: "00".repeat(32), vout: 0xffffffff }] };
  index.addBlock(10, [coinbase, ...block([[REPLACEMENT, [[FUNDING, 1]]]])]);
  index.addBlock(
    11,
    block([
      [
        txid("d1"),
        [
          [txid("e1"), 0],
          [FUNDING, 2],
        ],
      ],
    ]),
  );
  assert.deepEqual(index.spendCandidates(FUNDING, 1), [{ height: 10, txIndex: 1, inputIndex: 0 }]);
  assert.deepEqual(index.spendCandidates(FUNDING, 2), [{ height: 11, txIndex: 0, inputIndex: 1 }]);
  assert.deepEqual(index.spendCandidates(FUNDING, 3), []);
  assert.deepEqual(index.transactionCandidates(REPLACEMENT), [{ height: 10, txIndex: 1 }]);
  // The coinbase input has no prevout and is not recorded; block 10 holds one key, block 11 two.
  assert.equal(index.byteLength(), (1 + 2) * 16 + (2 + 1) * 8);
  index.addBlock(12, []);
  index.addBlock(13, []);
  assert.equal(index.oldestHeight(), 11);
  assert.deepEqual(index.spendCandidates(FUNDING, 1), []);
  index.dropAbove(11);
  assert.equal(index.oldestHeight(), 11);
  assert.deepEqual(index.transactionCandidates(txid("d1")), [{ height: 11, txIndex: 0 }]);
  index.dropAbove(10);
  assert.equal(index.oldestHeight(), null);
  assert.notEqual(outpointKey(FUNDING, 1), outpointKey(FUNDING, 2));
  assert.throws(() => outpointKey("AB".repeat(32), 0), /lowercase hex/);
  assert.throws(() => createRecentSpendIndex({ windowBlocks: 0 }), /1 to 10000/);
});

test("the recent spend index stays compact: a full mainnet-sized 144-block window is about 22 MB", () => {
  // Mainnet blocks carry about 3,000 transactions and 8,000 inputs; 16 bytes per input and 8 per transaction.
  const index = createRecentSpendIndex();
  const transactions = Array.from({ length: 3_000 }, (_, txIndex) => ({
    txid: txIndex.toString(16).padStart(64, "0"),
    inputs: Array.from({ length: txIndex < 2_000 ? 3 : 2 }, (unused, inputIndex) => ({
      txid: (txIndex * 7 + inputIndex).toString(16).padStart(64, "1"),
      vout: inputIndex,
      prevout: { sats: 1, scriptHex: "00" },
    })),
  }));
  const before = process.memoryUsage().arrayBuffers;
  for (let height = 0; height < 150; height += 1) index.addBlock(height, transactions);
  const measured = process.memoryUsage().arrayBuffers - before;
  assert.equal(index.oldestHeight(), 6);
  assert.equal(index.byteLength(), 144 * (8_000 * 16 + 3_000 * 8));
  assert.equal(index.byteLength(), 21_888_000);
  // The measured typed-array memory is the same order: no per-entry objects or string keys.
  assert.ok(measured < 30_000_000, `measured ${measured} bytes of array buffers`);
});

function fakeChain({ mempoolSpender = null, blocks = {}, unspent = new Set() } = {}) {
  const calls = [];
  const transactions = new Map();
  for (const [hash, list] of Object.entries(blocks)) {
    for (const transaction of list) transactions.set(`${transaction.txid}@${hash}`, transaction);
  }
  const rpc = {
    calls,
    async call(method, params) {
      calls.push(method);
      if (method === "gettxspendingprevout") {
        const [{ txid: prevTxid, vout }] = params[0];
        const hit = mempoolSpender && mempoolSpender.prevTxid === prevTxid && mempoolSpender.vout === vout;
        return [{ txid: prevTxid, vout, ...(hit ? { spendingtxid: mempoolSpender.transaction.txid } : {}) }];
      }
      if (method === "getrawtransaction") {
        const [id, , blockHash] = params;
        const found =
          blockHash === undefined
            ? mempoolSpender?.transaction.txid === id
              ? mempoolSpender.transaction
              : null
            : (transactions.get(`${id}@${blockHash}`) ?? null);
        if (!found) throw Object.assign(new Error("No such transaction"), { code: -5 });
        return found;
      }
      if (method === "getblock") return { tx: blocks[params[0]].map((transaction) => transaction.txid) };
      if (method === "gettxout") return unspent.has(`${params[0]}:${params[1]}`) ? { value: "0.0001" } : null;
      throw new Error(`unexpected RPC ${method}`);
    },
  };
  return rpc;
}

function rawTransaction(id, inputs, outputs) {
  return {
    txid: id,
    hex: `02000000${id.slice(0, 8)}`,
    // As getrawtransaction answers with exactNumbers: every JSON number is decimal text.
    vin: inputs.map(([prevTxid, vout]) => ({ txid: prevTxid, vout: String(vout) })),
    vout: outputs.map(([sats, scriptHex], n) => ({
      n: String(n),
      value: (sats / 1e8).toFixed(8),
      scriptPubKey: { hex: scriptHex },
    })),
  };
}

function followerWith(index, height, hashes) {
  const blockRecords = new Map(Object.entries(hashes).map(([recordHeight, hash]) => [Number(recordHeight), { hash }]));
  return { read: async (reader) => reader({ height, blockRecords, spendIndex: index }) };
}

test("outspend finds a replaced commit in the mempool and returns the spending input", async () => {
  const replacement = rawTransaction(REPLACEMENT, [[FUNDING, 1]], [[50_000, CARRIER_SCRIPT]]);
  const rpc = fakeChain({ mempoolSpender: { prevTxid: FUNDING, vout: 1, transaction: replacement } });
  const service = createOutspendService({ rpc, follower: followerWith(createRecentSpendIndex(), 100, {}) });
  assert.deepEqual(await service.outspend(FUNDING, 1), {
    spent: true,
    spendingTxid: REPLACEMENT,
    vin: 0,
    confirmations: 0,
    height: null,
  });
  assert.deepEqual(await service.transaction(REPLACEMENT), {
    txid: REPLACEMENT,
    confirmations: 0,
    height: null,
    outputs: [{ vout: 0, sats: "50000", scriptHex: CARRIER_SCRIPT }],
    rawTransactionHex: `02000000${REPLACEMENT.slice(0, 8)}`,
  });
});

test("outspend confirms an index candidate against the block and rejects a colliding one", async () => {
  const blockHash = "b1".repeat(32);
  const otherHash = "b2".repeat(32);
  const replacement = rawTransaction(
    REPLACEMENT,
    [
      [txid("e1"), 0],
      [FUNDING, 1],
    ],
    [[49_000, CARRIER_SCRIPT]],
  );
  const unrelated = rawTransaction(txid("d9"), [[txid("e2"), 5]], [[1_000, "0014" + "11".repeat(20)]]);
  const index = createRecentSpendIndex();
  index.addBlock(98, block([[txid("d9"), [[txid("e2"), 5]]]]));
  index.addBlock(
    99,
    block([
      [
        REPLACEMENT,
        [
          [txid("e1"), 0],
          [FUNDING, 1],
        ],
      ],
    ]),
  );
  const rpc = fakeChain({ blocks: { [otherHash]: [unrelated], [blockHash]: [replacement] } });
  const service = createOutspendService({ rpc, follower: followerWith(index, 100, { 98: otherHash, 99: blockHash }) });
  assert.deepEqual(await service.outspend(FUNDING, 1), {
    spent: true,
    spendingTxid: REPLACEMENT,
    vin: 1,
    confirmations: 2,
    height: 99,
  });
  // A colliding candidate in the newer block: the block shows a different input there, so it is skipped and the
  // real spend in the older block is returned.
  const colliding = createRecentSpendIndex();
  colliding.addBlock(
    98,
    block([
      [
        REPLACEMENT,
        [
          [txid("e1"), 0],
          [FUNDING, 1],
        ],
      ],
    ]),
  );
  colliding.addBlock(99, block([[txid("d9"), [[FUNDING, 1]]]]));
  const collidingService = createOutspendService({
    rpc,
    follower: followerWith(colliding, 100, { 98: blockHash, 99: otherHash }),
  });
  assert.deepEqual(await collidingService.outspend(FUNDING, 1), {
    spent: true,
    spendingTxid: REPLACEMENT,
    vin: 1,
    confirmations: 3,
    height: 98,
  });
  assert.deepEqual(await service.transaction(REPLACEMENT), {
    txid: REPLACEMENT,
    confirmations: 2,
    height: 99,
    outputs: [{ vout: 0, sats: "49000", scriptHex: CARRIER_SCRIPT }],
    rawTransactionHex: `02000000${REPLACEMENT.slice(0, 8)}`,
  });
});

test("outspend reports an unspent outpoint, and refuses spends outside the window and bad outpoints", async () => {
  const rpc = fakeChain({ unspent: new Set([`${FUNDING}:4`]) });
  const service = createOutspendService({ rpc, follower: followerWith(createRecentSpendIndex(), 100, {}) });
  assert.deepEqual(await service.outspend(FUNDING, 4), { spent: false });
  const codeOf = async (promise) => {
    try {
      await promise;
      return "answered";
    } catch (error) {
      assert.ok(error instanceof OutspendRequestError);
      return error.code;
    }
  };
  assert.equal(await codeOf(service.outspend(FUNDING, 5)), "OUTSPEND_OUT_OF_WINDOW");
  assert.equal(await codeOf(service.outspend("AB".repeat(32), 0)), "OUTSPEND_BAD_OUTPOINT");
  assert.equal(await codeOf(service.outspend(FUNDING, 2 ** 32)), "OUTSPEND_BAD_OUTPOINT");
  assert.equal(await codeOf(service.transaction(COMMIT)), "TX_NOT_FOUND");
});

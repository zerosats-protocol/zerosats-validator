// The operator's read-only check of a relay's quote journal before an upgrade (scripts/check-relay-journal.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import { CHECK_VALUES, inspectRelayJournal } from "../scripts/check-relay-journal.mjs";
import { RELAY_ADVANCE_FINAL_CONFIRMATIONS, RELAY_CANCEL_REVEAL_BLOCKS } from "../node-api/relay-quotes.mjs";
import { RELAY_LOSS_WINDOW_BLOCKS } from "../node-api/relay-loss-guard.mjs";
import {
  RELAY_DEFAULT_LOSS_BUDGET_SATS,
  RELAY_DEFAULT_MAX_OUTSTANDING_SATS,
} from "../../packages/zsat-core/src/params/relay.mjs";

const TIP = 1_000;
const limits = { maxOutstandingSats: 5_000n, lossBudgetSats: 5_000n };
const oldRow = (revealTxid, advanceSats) => ({ quoteId: `q-${revealTxid}`, revealTxid, advanceSats });
const spends = (commitTxid) => ({ vin: [{ txid: "funding" }, { txid: commitTxid }] });

// bitcoind with these wallet transactions and mempool. Any method that is not a read fails the test.
function bitcoindWith({ wallet, mempool = [] }) {
  return {
    async call(method, [txid], { exactNumbers = false } = {}) {
      if (method === "getblockcount") return TIP;
      const found = { gettransaction: wallet[txid], getmempoolentry: mempool.includes(txid) ? {} : undefined };
      if (!Object.hasOwn(found, method)) throw new Error(`${method} is not a read the check may make`);
      if (!found[method]) throw Object.assign(new Error("not found"), { code: -5 });
      return exactNumbers
        ? JSON.parse(JSON.stringify(found[method]), (key, v) => (Number(v) ? String(v) : v))
        : found[method];
    },
  };
}

test("the check uses the relay's own values", () => {
  assert.equal(CHECK_VALUES.finalConfirmations, RELAY_ADVANCE_FINAL_CONFIRMATIONS);
  assert.equal(CHECK_VALUES.cancelBlocks, RELAY_CANCEL_REVEAL_BLOCKS);
  assert.equal(CHECK_VALUES.windowBlocks, RELAY_LOSS_WINDOW_BLOCKS);
  assert.equal(CHECK_VALUES.limitSats, RELAY_DEFAULT_MAX_OUTSTANDING_SATS);
  assert.equal(CHECK_VALUES.limitSats, RELAY_DEFAULT_LOSS_BUDGET_SATS);
});

test("an old journal's advances are sorted by what the guard will count", async () => {
  const journal = {
    version: 1,
    quotes: [
      {
        status: "active",
        quote: { commit: { feeSats: "200" }, reveal: { feeSats: "400" } },
        requestOutputs: [{ amountSats: "240" }],
      },
      { status: "cancelled" },
    ],
    pendingNullifiers: [],
    advanceLedger: [
      oldRow("settled", "900"),
      oldRow("recent", "910"),
      oldRow("waiting", "920"),
      oldRow("vanished", "4000"),
      oldRow("never", "930"),
      oldRow("dead", "940"),
      oldRow("foreign", "50"),
    ],
  };
  const wallet = {
    settled: { confirmations: 500, blockheight: 501 },
    recent: { confirmations: 3, blockheight: 998 },
    waiting: { confirmations: 0 },
    vanished: { confirmations: 0, decoded: spends("paid") },
    never: { confirmations: 0, decoded: spends("unpaid") },
    dead: { confirmations: -20, decoded: spends("old-paid") },
    paid: { confirmations: 5, blockheight: 996, fee: "-0.00000200" },
    unpaid: { confirmations: 0 },
    "old-paid": { confirmations: 900, blockheight: 101, fee: "-0.00000300" },
  };
  const before = structuredClone(journal);
  const report = await inspectRelayJournal({ journal, rpc: bitcoindWith({ wallet, mempool: ["waiting"] }), ...limits });
  assert.deepEqual(journal, before);
  assert.deepEqual(
    report.advances.map(({ state, commit, costSats }) => [state, commit, costSats]),
    [
      ["confirmed", undefined, undefined],
      ["confirmed", undefined, undefined],
      ["mempool", undefined, undefined],
      ["missing", "confirmed", 200n],
      ["missing", "unconfirmed", 0n],
      ["conflicted", "confirmed", 300n],
      ["missing", "unknown", 50n],
    ],
  );
  assert.equal(report.openQuoteSats, 840n);
  // 840 quoted, 920 waiting, and 4,980 whose reveals vanished; those leave and cost 250 (the old commit's fee is out of
  // the window).
  assert.deepEqual(report.atStart, { exposureSats: 6_740n, lossSats: 0n, paused: true });
  assert.deepEqual(report.afterMissingReveals, { exposureSats: 1_760n, lossSats: 250n, paused: false });
  assert.equal(report.recentConfirmedSats, 910n);
});

test("what the journal or bitcoind leaves out counts as it does in the node", async () => {
  const journal = {
    version: 1,
    // The node finishes a cancellation at startup, so this quote carries nothing then.
    quotes: [{ status: "cancelling" }],
    pendingNullifiers: [],
    advanceLedger: [oldRow("vanished", "400")],
    advanceLosses: [
      { quoteId: "no-height", lossSats: "70", height: null },
      { quoteId: "bad-amount", lossSats: "-5", height: 990 },
      { quoteId: "old", lossSats: "60", height: 100 },
      null,
    ],
  };
  const wallet = {
    vanished: { confirmations: 0, decoded: spends("paid") },
    paid: { confirmations: 5, blockheight: 996 },
  };
  const report = await inspectRelayJournal({ journal, rpc: bitcoindWith({ wallet }), ...limits });
  assert.equal(report.openQuoteSats, 0n);
  assert.equal(report.unreadableLosses, 3);
  assert.equal(report.atStart.lossSats, 10_070n);
  // No fee for the commit: the whole advance.
  assert.equal(report.afterMissingReveals.lossSats, 10_470n);
});

test("an unreadable amount stops the check instead of counting as nothing", async () => {
  const journal = { version: 1, quotes: [], pendingNullifiers: [], advanceLedger: [oldRow("x", "1.5")] };
  await assert.rejects(inspectRelayJournal({ journal, rpc: bitcoindWith({ wallet: {} }), ...limits }), /q-x/);
});

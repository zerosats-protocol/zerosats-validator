// The relay's loss guard: caps on unrecovered advances, the nullifier check before signing,
// and the advance ledger reconciled against what chain replay credited.
import test from "node:test";
import assert from "node:assert/strict";
import { schnorr } from "@noble/curves/secp256k1.js";
import {
  createRelayQuoteService,
  RELAY_ADVANCE_FINAL_CONFIRMATIONS,
  RELAY_COMMITTED_TIMEOUT_BLOCKS,
  RELAY_CANCEL_REVEAL_BLOCKS,
  RELAY_MISSING_REVEAL_BLOCKS,
  RELAY_UNREADABLE_STATUS_BLOCKS,
} from "../node-api/relay-quotes.mjs";
import { createRelayLossGuard, RELAY_LOSS_WINDOW_BLOCKS } from "../node-api/relay-loss-guard.mjs";

const ownPayoutScriptHex = `0014${"66".repeat(20)}`;
const changeScriptHex = `0014${"22".repeat(20)}`;
const marker = { scriptHex: "51024e73", amountSats: "240" };
const carrierSecretKey = new Uint8Array(32);
carrierSecretKey[31] = 1;
const carrierSigningPubKeyHex = Buffer.from(schnorr.getPublicKey(carrierSecretKey)).toString("hex");
// Commit fee 200 + reveal fee 400 + marker 240: what one relayed TRANSFER costs the node here.
const ADVANCE_SATS = 840n;
const hex32 = (number) => number.toString(16).padStart(64, "0");

function fixture(overrides = {}) {
  const state = { height: 100, journal: null, plans: 0, signed: [], released: [], alerts: [], outcomes: new Map() };
  const service = createRelayQuoteService({
    enabled: true,
    ownPayoutScriptHex,
    getHeight: async () => state.height,
    createFundingQuote: async ({ outputs }) => {
      state.plans += 1;
      const input = (offset) => ({
        txid: hex32(state.plans * 2 + offset),
        vout: 0,
        amountSats: "100000",
        scriptHex: changeScriptHex,
      });
      const change = { scriptHex: changeScriptHex, amountSats: "1000" };
      return {
        feeRateSatPerVb: "2",
        carrierSigningPubKeyHex,
        carrierSecretKey,
        commit: { inputs: [input(0)], vsize: 100, feeSats: "200", changeOutput: change },
        reveal: { inputs: [input(1)], vsize: 200, feeSats: "400", outputs: [...outputs, change] },
      };
    },
    validateDraft: async ({ quote }) => ({ valid: true, payload: { nullifiers: quote.nullifiers } }),
    releaseInputs: async (plan) => state.released.push(plan.inputKeys),
    saveQuoteJournal: async (value) => {
      state.journal = structuredClone(value);
    },
    signAndBroadcast: async ({ quote, onCommitPrepared, onCommitBroadcast }) => {
      state.signed.push(quote.quoteId);
      const ids = { commitTxid: hex32(1000 + state.signed.length), revealTxid: hex32(2000 + state.signed.length) };
      await onCommitPrepared?.(ids.commitTxid, "01000000", ids.revealTxid);
      await onCommitBroadcast?.(ids.commitTxid);
      return ids;
    },
    getRevealOutcome: async (revealTxid) => state.outcomes.get(revealTxid) ?? null,
    getConfirmation: async () => ({ confirmations: 0, height: null }),
    logAlert: (message) => state.alerts.push(message),
    ...overrides,
  });
  let nullifier = 100;
  const quote = () => {
    nullifier += 1;
    return service.createQuote(
      { operation: "TRANSFER", outputs: [marker], nullifiers: [String(nullifier)] },
      `client-${nullifier}`,
    );
  };
  const submit = (quoted) =>
    service.submit(
      {
        quoteId: quoted.quoteId,
        operation: "TRANSFER",
        outputs: quoted.reveal.outputs,
        creditsSpent: quoted.requiredVouchers,
        payload: { relayNodePayoutScriptHex: ownPayoutScriptHex, creditsSpent: quoted.requiredVouchers },
        payloadHex: "aabb",
      },
      `client-${quoted.quoteId}`,
    );
  return { state, service, quote, submit, relay: async () => submit(await quote()) };
}

const credited = (height, vouchers = "1") => ({ height, accepted: true, creditedVouchers: vouchers });
const rejected = (height) => ({ height, accepted: false, creditedVouchers: "0", reason: "nullifier already spent" });

test("the outstanding cap stops new quotes at the exact boundary and earlier quotes still go through", async () => {
  const { state, service, quote, submit } = fixture({ maxOutstandingSats: 2n * ADVANCE_SATS });
  const first = await quote();
  const second = await quote();
  await assert.rejects(quote(), { code: "RELAY_OUTSTANDING_LIMIT" });
  assert.equal(service.lossGuardStatus().paused, true);
  // Nothing was funded for the refused quote, and both earlier quotes are still honoured.
  assert.equal(state.plans, 2);
  await submit(first);
  await submit(second);
  assert.equal(state.signed.length, 2);
  // Broadcast but unconfirmed advances still count.
  await assert.rejects(quote(), { code: "RELAY_OUTSTANDING_LIMIT" });
  assert.equal(service.lossGuardStatus().exposureSats, 2n * ADVANCE_SATS);
  // One confirmed and credited advance is no longer owed, so one more quote fits.
  state.outcomes.set(hex32(2001), credited(100));
  await service.reconcileAdvanceLedger();
  assert.equal(service.lossGuardStatus().exposureSats, ADVANCE_SATS);
  await quote();
  assert.equal(service.lossGuardStatus().paused, true);
});

test("an advance that crosses the cap by one sat is refused after funding and its inputs are unlocked", async () => {
  const { state, quote } = fixture({ maxOutstandingSats: 2n * ADVANCE_SATS - 1n });
  await quote();
  await assert.rejects(quote(), { code: "RELAY_OUTSTANDING_LIMIT" });
  assert.equal(state.plans, 2);
  assert.deepEqual(state.released, [[`${hex32(4)}:0`, `${hex32(5)}:0`]]);
  assert.equal(state.journal.quotes.length, 1);
});

test("quotes created at the same time cannot pass the outstanding cap together", async () => {
  const { service, quote } = fixture({ maxOutstandingSats: 2n * ADVANCE_SATS });
  const results = await Promise.allSettled([quote(), quote(), quote(), quote()]);
  assert.deepEqual(results.map((result) => result.status).sort(), ["fulfilled", "fulfilled", "rejected", "rejected"]);
  assert.equal(service.lossGuardStatus().exposureSats, 2n * ADVANCE_SATS);
});

test("a cancelled quote gives its room back", async () => {
  const { service, quote } = fixture({ maxOutstandingSats: ADVANCE_SATS });
  const first = await quote();
  await assert.rejects(quote(), { code: "RELAY_OUTSTANDING_LIMIT" });
  await service.cancelQuote(first.quoteId);
  assert.equal(service.lossGuardStatus().exposureSats, 0n);
  await quote();
});

test("losses fill the rolling budget, pause new quotes, and leave it after the window", async () => {
  const { state, service, quote, relay } = fixture({ lossBudgetSats: 2n * ADVANCE_SATS });
  await relay();
  state.outcomes.set(hex32(2001), rejected(101));
  state.height = 101;
  await service.reconcileAdvanceLedger();
  assert.equal(service.lossGuardStatus().lossSats, ADVANCE_SATS);
  assert.equal(state.alerts.length, 1);
  assert.match(state.alerts[0], /lost 840 sats/);
  await relay();
  await assert.rejects(quote(), { code: "RELAY_LOSS_BUDGET_REACHED" });
  state.outcomes.set(hex32(2002), rejected(102));
  state.height = 102 + RELAY_ADVANCE_FINAL_CONFIRMATIONS - 1;
  await service.reconcileAdvanceLedger();
  assert.deepEqual(state.journal.advanceLedger, []);
  assert.deepEqual(
    state.journal.advanceLosses.map(({ revealTxid, lossSats, height }) => [revealTxid, lossSats, height]),
    [
      [hex32(2001), "840", 101],
      [hex32(2002), "840", 102],
    ],
  );
  await assert.rejects(quote(), { code: "RELAY_LOSS_BUDGET_REACHED" });
  // The last height at which the loss of block 101 counts, then the first at which it does not.
  state.height = 101 + RELAY_LOSS_WINDOW_BLOCKS - 1;
  await assert.rejects(quote(), { code: "RELAY_LOSS_BUDGET_REACHED" });
  state.height += 1;
  await quote();
});

test("the loss budget survives a restart", async () => {
  const first = fixture({ lossBudgetSats: ADVANCE_SATS });
  await first.relay();
  first.state.outcomes.set(hex32(2001), rejected(100));
  first.state.height = 100 + RELAY_ADVANCE_FINAL_CONFIRMATIONS - 1;
  await first.service.reconcileAdvanceLedger();
  const restarted = fixture({ lossBudgetSats: ADVANCE_SATS, loadQuoteJournal: async () => first.state.journal });
  restarted.state.height = first.state.height;
  await restarted.service.restoreActiveQuotes();
  await assert.rejects(restarted.quote(), { code: "RELAY_LOSS_BUDGET_REACHED" });
});

test("a journal written before the loss guard still loads, and its old advances are settled", async () => {
  const row = { quoteId: "old", revealTxid: hex32(77), advanceSats: "900", expectedVouchers: "1" };
  const { state, service } = fixture({
    loadQuoteJournal: async () => ({ version: 1, quotes: [], pendingNullifiers: [], advanceLedger: [row] }),
  });
  await service.restoreActiveQuotes();
  assert.equal(service.lossGuardStatus().exposureSats, 900n);
  state.outcomes.set(hex32(77), credited(50));
  await service.reconcileAdvanceLedger();
  assert.deepEqual(state.journal.advanceLedger, []);
  assert.deepEqual(state.alerts, []);
});

// The journal of an older release: rows without a commit, and no losses.
const oldRow = (number) => ({
  quoteId: `old-${number}`,
  revealTxid: hex32(5000 + number),
  advanceSats: ADVANCE_SATS.toString(),
  expectedVouchers: "1",
});
const journalWith = (fields) => ({ version: 1, quotes: [], pendingNullifiers: [], advanceLedger: [], ...fields });

// bitcoind as the missing-reveal tests need it: every reveal vanished, commits as in `commits` (default: absent), and
// the cancelling transactions the node sends.
function vanishedReveals({
  commits = new Map(),
  cancelTxid = (revealTxid) => `cancel-${revealTxid}`,
  ...overrides
} = {}) {
  const node = { cancelled: [], known: new Set(), conflicted: new Set(), spent: new Set(), checks: 0 };
  const made = fixture({
    isTransactionKnown: async (txid) => node.known.has(txid),
    getConfirmation: async (txid) => {
      node.checks += 1;
      return { confirmations: node.conflicted.has(txid) ? -RELAY_ADVANCE_FINAL_CONFIRMATIONS : 0, height: null };
    },
    getCommitStatus: async (txid) => (node.known.has(txid) ? "confirmed" : "absent"),
    getCommitPayment: async ({ revealTxid }) =>
      commits.get(revealTxid) ?? { status: "absent", height: null, feeSats: null },
    isNullifierSpent: async (nullifier) => node.spent.has(nullifier),
    cancelReveal: async ({ revealTxid }) => {
      node.cancelled.push(revealTxid);
      node.known.add(cancelTxid(revealTxid));
      return { txid: cancelTxid(revealTxid), feeSats: "90" };
    },
    ...overrides,
  });
  return { ...made, node };
}
const reconcileAt = async ({ state, service }, height) => {
  state.height = height;
  await service.reconcileAdvanceLedger();
};

test("after an upgrade, old advances whose reveals vanished stay at risk until cancelled", async () => {
  // 300 advances (252,000 sats) an older release never settled. Row 0's commit confirmed, the others' never did.
  const made = vanishedReveals({
    commits: new Map([[hex32(5000), { status: "confirmed", height: 990, feeSats: "200" }]]),
    loadQuoteJournal: async () =>
      made.state.journal ??
      journalWith({ advanceLedger: Array.from({ length: 300 }, (unused, index) => oldRow(index)) }),
  });
  const { state, service, quote, node } = made;
  state.height = 1_000;
  await service.restoreActiveQuotes();
  await service.reconcileAdvanceLedger();
  // An older release did not note the notes of these, so the node waits the whole time before it cancels them.
  await reconcileAt(made, 1_000 + RELAY_CANCEL_REVEAL_BLOCKS - 1);
  assert.deepEqual(service.lossGuardStatus(), { paused: true, exposureSats: 252_000n, lossSats: 0n });
  assert.deepEqual(node.cancelled, []);
  await assert.rejects(quote(), { code: "RELAY_OUTSTANDING_LIMIT" });

  await reconcileAt(made, 1_000 + RELAY_CANCEL_REVEAL_BLOCKS);
  assert.equal(node.cancelled.length, 300);
  // Sent, not confirmed: the reveals can still win.
  assert.equal(service.lossGuardStatus().exposureSats, 252_000n);
  await reconcileAt(made, 1_000 + RELAY_CANCEL_REVEAL_BLOCKS + 1);
  assert.equal(node.cancelled.length, 300);

  for (const revealTxid of node.cancelled) node.conflicted.add(revealTxid);
  await reconcileAt(made, 1_000 + RELAY_CANCEL_REVEAL_BLOCKS + 7);
  // 300 cancelling fees of 90 sats and one commit fee.
  assert.deepEqual(service.lossGuardStatus(), { paused: false, exposureSats: 0n, lossSats: 27_200n });
  assert.deepEqual(state.journal.advanceLedger, []);
  await quote();
});

test("reveals that vanish and return together never cost more than the budget", async () => {
  // N1 of the second review: reveals leave the mempool for good-looking stretches, and the node went on quoting.
  for (const commit of [{ status: "confirmed", height: 100, feeSats: "200" }, undefined]) {
    const commits = new Map();
    const limits = { maxOutstandingSats: 4n * ADVANCE_SATS, lossBudgetSats: 4n * ADVANCE_SATS };
    const made = vanishedReveals({ ...limits, commits, cancelReveal: async () => null });
    const { state, service, relay } = made;
    let admitted = 0;
    for (let round = 0; round < 8; round += 1) {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
          await relay();
          admitted += 1;
          if (commit) commits.set(hex32(2000 + admitted), commit);
        } catch (error) {
          assert.equal(error.code, "RELAY_OUTSTANDING_LIMIT");
        }
      }
      await service.reconcileAdvanceLedger();
      await reconcileAt(made, state.height + RELAY_MISSING_REVEAL_BLOCKS);
    }
    assert.equal(admitted, 4);
    // All return, and replay rejects them.
    for (let index = 1; index <= admitted; index += 1) state.outcomes.set(hex32(2000 + index), rejected(state.height));
    await reconcileAt(made, state.height + 1);
    assert.deepEqual(service.lossGuardStatus(), { paused: true, exposureSats: 0n, lossSats: 4n * ADVANCE_SATS });
  }
});

test("a vanished reveal whose note was spent elsewhere is cancelled as soon as it counts as missing", async () => {
  const commits = new Map([[hex32(2001), { status: "confirmed", height: 100, feeSats: "200" }]]);
  const made = vanishedReveals({ commits });
  const { state, service, relay, node } = made;
  await relay();
  node.spent.add("101");
  await service.reconcileAdvanceLedger();
  await reconcileAt(made, 100 + RELAY_MISSING_REVEAL_BLOCKS - 1);
  assert.deepEqual(node.cancelled, []);
  await reconcileAt(made, 100 + RELAY_MISSING_REVEAL_BLOCKS);
  assert.deepEqual(node.cancelled, [hex32(2001)]);
  assert.equal(state.journal.advanceLedger[0].cancelTxid, `cancel-${hex32(2001)}`);
  // The cancelling transaction is dropped as well: another one is sent.
  node.known.clear();
  await reconcileAt(made, 100 + RELAY_MISSING_REVEAL_BLOCKS + 1);
  assert.equal(node.cancelled.length, 2);
  node.conflicted.add(hex32(2001));
  await reconcileAt(made, 120);
  const [{ reason, lossSats, height }] = state.journal.advanceLosses;
  assert.deepEqual([reason, lossSats, height], ["REVEAL_CONFLICTED", "290", 120]);
  // The note is free to be relayed again.
  assert.deepEqual(state.journal.pendingNullifiers, []);
});

test("a vanished reveal that cannot be cancelled stays at risk, and the others are settled", async () => {
  const made = vanishedReveals({
    cancelReveal: async ({ revealTxid }) => {
      if (revealTxid === hex32(2001)) throw new Error("no carrier key");
      return { txid: "cancel", feeSats: "90" };
    },
  });
  await made.relay();
  await made.relay();
  await made.service.reconcileAdvanceLedger();
  await reconcileAt(made, 100 + RELAY_CANCEL_REVEAL_BLOCKS);
  assert.deepEqual(
    made.state.journal.advanceLedger.map(({ cancelTxid }) => cancelTxid),
    [undefined, "cancel"],
  );
  await reconcileAt(made, 5_000);
  assert.equal(made.service.lossGuardStatus().exposureSats, 2n * ADVANCE_SATS);
  // However late it returns, it is settled (N2 of the second review).
  made.state.outcomes.set(hex32(2001), rejected(5_001));
  await reconcileAt(made, 5_001);
  assert.equal(made.service.lossGuardStatus().lossSats, ADVANCE_SATS);
});

test("the wait for a vanished reveal and its cancellation go on over a restart", async () => {
  const first = vanishedReveals();
  await first.relay();
  await first.service.reconcileAdvanceLedger();
  const second = vanishedReveals({ loadQuoteJournal: async () => first.state.journal });
  await second.service.restoreActiveQuotes();
  await reconcileAt(second, 100 + RELAY_CANCEL_REVEAL_BLOCKS);
  assert.deepEqual(second.node.cancelled, [hex32(2001)]);
  const third = vanishedReveals({ loadQuoteJournal: async () => second.state.journal });
  third.node.known.add(`cancel-${hex32(2001)}`);
  await third.service.restoreActiveQuotes();
  await reconcileAt(third, 101 + RELAY_CANCEL_REVEAL_BLOCKS);
  assert.deepEqual(third.node.cancelled, []);
  assert.equal(third.service.lossGuardStatus().exposureSats, ADVANCE_SATS);
});

test("a vanished advance the previous release no longer counted is at risk again from the start", async () => {
  const row = { ...oldRow(1), observed: "missing", missingSinceHeight: 90, bookedLoss: "REVEAL_MISSING:200:80" };
  const booked = { quoteId: "old-1", lossSats: "200", height: 80, reason: "REVEAL_MISSING" };
  const made = vanishedReveals({
    loadQuoteJournal: async () => journalWith({ advanceLedger: [row], advanceLosses: [booked] }),
  });
  await made.service.restoreActiveQuotes();
  assert.equal(made.service.lossGuardStatus().exposureSats, ADVANCE_SATS);
  await made.service.reconcileAdvanceLedger();
  assert.deepEqual(made.service.lossGuardStatus(), { paused: false, exposureSats: ADVANCE_SATS, lossSats: 0n });
});

test("a vanished reveal that comes back is no longer missing, and no loss once it is credited", async () => {
  const made = vanishedReveals();
  const { state, service, relay, node } = made;
  await relay();
  await service.reconcileAdvanceLedger();
  node.known.add(hex32(2001));
  await reconcileAt(made, 100 + RELAY_CANCEL_REVEAL_BLOCKS - 1);
  // Gone once more: the wait starts again.
  node.known.clear();
  await reconcileAt(made, 100 + RELAY_CANCEL_REVEAL_BLOCKS);
  await reconcileAt(made, 101 + RELAY_CANCEL_REVEAL_BLOCKS);
  assert.deepEqual(node.cancelled, []);
  assert.equal(service.lossGuardStatus().exposureSats, ADVANCE_SATS);
  state.outcomes.set(hex32(2001), credited(state.height));
  await reconcileAt(made, 102 + RELAY_CANCEL_REVEAL_BLOCKS);
  assert.deepEqual(service.lossGuardStatus(), { paused: false, exposureSats: 0n, lossSats: 0n });
});

test("a missing reveal is checked once per block, not on every poll", async () => {
  const made = vanishedReveals();
  await made.relay();
  for (let poll = 0; poll < 5; poll += 1) await made.service.reconcileAdvanceLedger();
  assert.equal(made.node.checks, 1);
  await reconcileAt(made, 101);
  assert.equal(made.node.checks, 2);
});

test("a reveal that waits in the mempool stays at risk however long it takes", async () => {
  const { state, service, relay } = fixture({ isTransactionKnown: async () => true });
  await relay();
  for (const height of [100, 110, 5_000]) {
    state.height = height;
    await service.reconcileAdvanceLedger();
  }
  assert.equal(service.lossGuardStatus().exposureSats, ADVANCE_SATS);
});

test("an old advance whose commit cannot be found counts in full, and leaves the budget after the window", async () => {
  const { state, service } = fixture({
    loadQuoteJournal: async () => journalWith({ advanceLedger: [oldRow(1)] }),
    isTransactionKnown: async () => false,
  });
  await service.restoreActiveQuotes();
  await service.reconcileAdvanceLedger();
  state.height = 100 + RELAY_MISSING_REVEAL_BLOCKS;
  await service.reconcileAdvanceLedger();
  assert.equal(service.lossGuardStatus().lossSats, ADVANCE_SATS);
  state.height = 100 + RELAY_LOSS_WINDOW_BLOCKS;
  await service.reconcileAdvanceLedger();
  assert.equal(service.lossGuardStatus().lossSats, 0n);
});

test("an unreadable loss record pauses new quotes for one window and does not stop the node", async () => {
  const records = [
    { quoteId: "no-height", lossSats: "70", height: null },
    { quoteId: "bad-amount", lossSats: "-5", height: 1 },
    null,
  ];
  const { state, service, quote } = fixture({
    lossBudgetSats: 10_000n,
    loadQuoteJournal: async () => state.journal ?? journalWith({ advanceLosses: records }),
  });
  await service.restoreActiveQuotes();
  assert.equal(service.lossGuardStatus().lossSats, 20_070n);
  assert.equal(state.alerts.length, 3);
  assert.match(state.alerts[0], /advanceLosses\[0\].*counts as 70 sats.*stop the node, edit that row/);
  await assert.rejects(quote(), { code: "RELAY_LOSS_BUDGET_REACHED" });
  state.height = 100 + RELAY_LOSS_WINDOW_BLOCKS;
  await service.reconcileAdvanceLedger();
  assert.deepEqual(service.lossGuardStatus(), { paused: false, exposureSats: 0n, lossSats: 0n });
  await quote();
});

test("a confirmed reveal without a block height is undecided at first, and no loss lacks one", async () => {
  const made = fixture({ getConfirmation: async () => ({ confirmations: 50, height: null }) });
  await made.relay();
  await made.service.reconcileAdvanceLedger();
  assert.equal(made.service.lossGuardStatus().exposureSats, ADVANCE_SATS);
  assert.deepEqual(made.state.journal.advanceLosses, []);
  await reconcileAt(made, 100 + RELAY_UNREADABLE_STATUS_BLOCKS);
  assert.deepEqual(
    made.state.journal.advanceLosses.map(({ reason, height }) => [reason, height]),
    [["STATUS_UNREADABLE", 100 + RELAY_UNREADABLE_STATUS_BLOCKS]],
  );

  const guard = createRelayLossGuard({ exposureSats: () => 0n, logAlert: () => {} });
  guard.setHeight(300);
  guard.recordLoss({ quoteId: "q", revealTxid: hex32(1), lossSats: 5n, height: null, reason: "NOT_IN_REPLAY" });
  assert.equal(guard.journalRows()[0].height, 300);
});

test("a credited advance stays in the ledger until final, and a reorg can still turn it", async () => {
  const { state, service, relay } = fixture();
  await relay();
  state.outcomes.set(hex32(2001), credited(101));
  state.height = 101 + RELAY_ADVANCE_FINAL_CONFIRMATIONS - 2;
  await service.reconcileAdvanceLedger();
  assert.equal(state.journal.advanceLedger.length, 1);
  assert.equal(service.lossGuardStatus().exposureSats, 0n);
  // The block is reorganised and the other spend of the note wins.
  state.outcomes.set(hex32(2001), rejected(103));
  await service.reconcileAdvanceLedger();
  assert.equal(service.lossGuardStatus().lossSats, ADVANCE_SATS);
  state.height = 103 + RELAY_ADVANCE_FINAL_CONFIRMATIONS - 1;
  await service.reconcileAdvanceLedger();
  assert.deepEqual(state.journal.advanceLedger, []);
  assert.equal(state.alerts.length, 1);
});

test("an accepted reveal that credited no voucher is a loss, not a pending entry", async () => {
  const { state, service, relay } = fixture();
  await relay();
  // accountVoucherCredits returned false: the node's stake was not valid in the confirming block.
  state.outcomes.set(hex32(2001), { height: 100, accepted: true, creditedVouchers: "0" });
  state.height = 100 + RELAY_ADVANCE_FINAL_CONFIRMATIONS - 1;
  await service.reconcileAdvanceLedger();
  assert.deepEqual(state.journal.advanceLedger, []);
  assert.equal(state.journal.advanceLosses[0].reason, "VOUCHERS_NOT_CREDITED");
  assert.match(state.alerts[0], /VOUCHERS_NOT_CREDITED/);
});

test("a confirmed reveal that replay never reported is a loss once final", async () => {
  let confirmations = RELAY_ADVANCE_FINAL_CONFIRMATIONS - 1;
  const { state, service, relay } = fixture({ getConfirmation: async () => ({ confirmations, height: 100 }) });
  await relay();
  state.height = 100 + RELAY_ADVANCE_FINAL_CONFIRMATIONS - 1;
  await service.reconcileAdvanceLedger();
  assert.equal(service.lossGuardStatus().exposureSats, ADVANCE_SATS);
  confirmations += 1;
  // bitcoind is ahead: a node that has not replayed the block yet (a restart, a pause) must not call it a loss.
  state.height = 99;
  await service.reconcileAdvanceLedger();
  assert.equal(state.journal.advanceLedger.length, 1);
  assert.deepEqual(state.alerts, []);
  state.height = 100 + RELAY_ADVANCE_FINAL_CONFIRMATIONS - 1;
  await service.reconcileAdvanceLedger();
  assert.deepEqual(state.journal.advanceLedger, []);
  assert.equal(state.journal.advanceLosses[0].reason, "NOT_IN_REPLAY");
});

test("an advance whose commit was double-spent for good cost nothing and is dropped", async () => {
  let confirmations = 1 - RELAY_ADVANCE_FINAL_CONFIRMATIONS;
  const { state, service, relay } = fixture({ getConfirmation: async () => ({ confirmations, height: null }) });
  await relay();
  await service.reconcileAdvanceLedger();
  assert.equal(state.journal.advanceLedger.length, 1);
  confirmations -= 1;
  state.height += 1;
  await service.reconcileAdvanceLedger();
  assert.deepEqual(state.journal.advanceLedger, []);
  assert.deepEqual(state.journal.advanceLosses, []);
});

test("a reveal that can never confirm costs its commit's fee, in the block that took the commit", async () => {
  const { state, service, relay } = fixture({
    getConfirmation: async () => ({ confirmations: -RELAY_ADVANCE_FINAL_CONFIRMATIONS, height: null }),
    getCommitPayment: async () => ({ status: "confirmed", height: 93, feeSats: "200" }),
  });
  await relay();
  await service.reconcileAdvanceLedger();
  assert.deepEqual(state.journal.advanceLedger, []);
  const [{ reason, lossSats, height }] = state.journal.advanceLosses;
  assert.deepEqual([reason, lossSats, height], ["REVEAL_CONFLICTED", "200", 93]);
});

test("one advance whose status cannot be read does not stop the others from settling", async () => {
  const { state, service, relay } = fixture({
    getConfirmation: async () => {
      throw new Error("bitcoind unreachable");
    },
  });
  await relay();
  await relay();
  state.outcomes.set(hex32(2002), credited(90));
  await service.reconcileAdvanceLedger();
  assert.deepEqual(
    state.journal.advanceLedger.map((row) => row.revealTxid),
    [hex32(2001)],
  );
});

test("an advance whose status stays unreadable counts as lost in full, until it can be read", async () => {
  // N4 of the second review: bitcoind refuses the lookup for good, and the advance was outstanding without end.
  const node = { broken: true };
  const made = fixture({
    getConfirmation: async () => {
      if (node.broken) throw new Error("bitcoind refuses");
      return { confirmations: 0, height: null };
    },
    isTransactionKnown: async () => true,
  });
  const { state, service, relay } = made;
  await relay();
  await service.reconcileAdvanceLedger();
  await reconcileAt(made, 100 + RELAY_UNREADABLE_STATUS_BLOCKS - 1);
  assert.deepEqual(service.lossGuardStatus(), { paused: false, exposureSats: ADVANCE_SATS, lossSats: 0n });
  await reconcileAt(made, 100 + RELAY_UNREADABLE_STATUS_BLOCKS);
  await reconcileAt(made, 110);
  assert.deepEqual(service.lossGuardStatus(), { paused: false, exposureSats: 0n, lossSats: ADVANCE_SATS });
  assert.equal(state.alerts.length, 1);
  assert.match(state.alerts[0], /STATUS_UNREADABLE: bitcoind refuses/);
  // Booked once: it leaves the budget with the window, and is not booked again.
  await reconcileAt(made, 100 + RELAY_UNREADABLE_STATUS_BLOCKS + RELAY_LOSS_WINDOW_BLOCKS);
  await reconcileAt(made, 400);
  assert.equal(service.lossGuardStatus().lossSats, 0n);
  node.broken = false;
  await reconcileAt(made, 401);
  assert.deepEqual(service.lossGuardStatus(), { paused: false, exposureSats: ADVANCE_SATS, lossSats: 0n });
});

test("an advance that stays unreadable is reported once, also after its loss has left the window", async () => {
  const made = fixture({
    getConfirmation: async () => {
      throw new Error("bitcoind refuses");
    },
  });
  await made.relay();
  await made.service.reconcileAdvanceLedger();
  const booked = 100 + RELAY_UNREADABLE_STATUS_BLOCKS;
  for (const height of [booked, booked + 1, booked + RELAY_LOSS_WINDOW_BLOCKS, booked + RELAY_LOSS_WINDOW_BLOCKS + 1]) {
    await reconcileAt(made, height);
  }
  assert.equal(made.state.journal.advanceLedger.length, 1);
  assert.equal(made.service.lossGuardStatus().lossSats, 0n);
  assert.equal(made.state.alerts.length, 1);
});

test("a status that cannot be read for a while does not take back a loss already booked", async () => {
  const outcomes = [rejected(100), new Error("blocks 7 are not indexed"), rejected(100)];
  const made = fixture({
    getRevealOutcome: async () => {
      const outcome = outcomes.shift();
      if (outcome instanceof Error) throw outcome;
      return outcome;
    },
  });
  await made.relay();
  for (const height of [100, 101, 102]) {
    await reconcileAt(made, height);
    assert.deepEqual(made.service.lossGuardStatus(), { paused: false, exposureSats: 0n, lossSats: ADVANCE_SATS });
  }
  assert.equal(made.state.alerts.length, 1);
});

test("a loss that grows is reported again with what was reported before", async () => {
  const alerts = [];
  const guard = createRelayLossGuard({ exposureSats: () => 0n, logAlert: (message) => alerts.push(message) });
  const loss = { quoteId: "q", revealTxid: hex32(1), height: 10 };
  guard.recordLoss({ ...loss, lossSats: "200", reason: "REVEAL_CONFLICTED" });
  guard.recordLoss({ ...loss, lossSats: "200", reason: "REVEAL_CONFLICTED", height: 11 });
  assert.equal(alerts.length, 1);
  guard.recordLoss({ ...loss, lossSats: "840", reason: "REJECTED_BY_REPLAY" });
  assert.equal(alerts.length, 2);
  assert.match(alerts[1], /lost 840 sats on quote q \(REJECTED_BY_REPLAY; 200 sats were reported before\)/);
  guard.recordLoss({ ...loss, lossSats: "200", reason: "REVEAL_CONFLICTED" });
  assert.equal(alerts.length, 2);
  assert.equal(guard.status().lossSats, 200n);
});

test("more than 999 settled relays never fill the advance ledger", async () => {
  const { state, service } = fixture({
    loadQuoteJournal: async () => ({
      version: 1,
      quotes: [],
      pendingNullifiers: [],
      advanceLedger: Array.from({ length: 999 }, (unused, index) => ({
        quoteId: `old-${index}`,
        revealTxid: hex32(50_000 + index),
        advanceSats: "1",
        expectedVouchers: "1",
      })),
    }),
  });
  await service.restoreActiveQuotes();
  const request = { operation: "TRANSFER", outputs: [marker], nullifiers: ["5"] };
  await assert.rejects(service.createQuote(request), { code: "ADVANCE_LEDGER_FULL" });
  for (let index = 0; index < 999; index += 1) state.outcomes.set(hex32(50_000 + index), credited(50));
  await service.reconcileAdvanceLedger();
  await service.createQuote(request);
});

test("a note already spent by an unconfirmed transaction is refused before anything is signed", async () => {
  const asked = [];
  const conflict = { code: "NULLIFIER_ALREADY_SPENT", message: "spent in the mempool" };
  let answer = null;
  const { state, quote, submit } = fixture({
    findSpendConflict: async (query) => {
      asked.push(query);
      return answer;
    },
  });
  const quoted = await quote();
  answer = conflict;
  await assert.rejects(submit(quoted), conflict);
  assert.deepEqual(state.signed, []);
  assert.deepEqual(state.journal.quotes, []);
  assert.equal(state.released.length, 1);
  // The quote uses what the node already knows; the submission asks for a scan made after it arrived.
  assert.deepEqual(asked, [
    { nullifiers: ["101"], fresh: false },
    { nullifiers: ["101"], fresh: true },
  ]);
  await assert.rejects(quote(), conflict);
  assert.equal(state.plans, 1);
});

test("a failed nullifier check refuses the submission instead of signing unchecked", async () => {
  const { state, quote, submit } = fixture({
    findSpendConflict: async ({ fresh }) => {
      if (fresh) throw Object.assign(new Error("mempool unreadable"), { code: "NODE_SYNCING" });
      return null;
    },
  });
  await assert.rejects(submit(await quote()), { code: "NODE_SYNCING" });
  assert.deepEqual(state.signed, []);
});

test("a reveal is not retried once another transaction spends its note, and the commit's cost is booked", async () => {
  let answer = null;
  let revealAttempts = 0;
  const asked = [];
  const revealTxid = hex32(9);
  const { state, service, quote, submit } = fixture({
    findSpendConflict: async (query) => {
      asked.push(query);
      return answer;
    },
    isTransactionKnown: async (txid) => txid !== revealTxid,
    getCommitStatus: async () => "confirmed",
    signAndBroadcast: async ({ onCommitPrepared, onCommitBroadcast, revealOnly }) => {
      if (!revealOnly) {
        await onCommitPrepared(hex32(8), "01000000", revealTxid);
        await onCommitBroadcast(hex32(8));
      }
      revealAttempts += 1;
      throw new Error("reveal rejected");
    },
  });
  await assert.rejects(submit(await quote()), /reveal rejected/);
  answer = { code: "NULLIFIER_ALREADY_SPENT", message: "spent in the mempool" };
  await service.reconcileMempoolReservations();
  assert.equal(revealAttempts, 1);
  // The retry runs inside the poll that follows the chain, so it must not wait for the node to catch up.
  assert.deepEqual(asked.at(-1), { nullifiers: ["101"], fresh: true, ownRevealTxid: revealTxid, waitForTip: false });
  assert.equal(service.lossGuardStatus().exposureSats, ADVANCE_SATS);
  state.height += RELAY_COMMITTED_TIMEOUT_BLOCKS;
  await service.reconcileMempoolReservations();
  assert.equal(state.journal.quotes[0].status, "expired_committed");
  // The commit fee is gone; the carrier's 50,000 sats come back through a sweep, at most the quoted reveal fee.
  assert.equal(service.lossGuardStatus().exposureSats, 0n);
  assert.equal(service.lossGuardStatus().lossSats, 600n);
  assert.equal(state.journal.advanceLosses[0].reason, "REVEAL_NEVER_BROADCAST");
});

// A quote whose reveal bitcoind refused, at its timeout; `known` and `commitStatus` can change afterwards.
async function expiredQuote(commitStatusAtExpiry) {
  const node = { known: false, commitStatus: "confirmed", swept: 0 };
  const revealTxid = hex32(9);
  const made = fixture({
    isTransactionKnown: async (txid) => txid !== revealTxid || node.known,
    getCommitStatus: async () => node.commitStatus,
    isNullifierSpent: async () => true,
    sweepCarrierOutput: async () => {
      node.swept += 1;
      return hex32(10);
    },
    signAndBroadcast: async ({ onCommitPrepared, onCommitBroadcast, revealOnly }) => {
      if (!revealOnly) {
        await onCommitPrepared(hex32(8), "01000000", revealTxid);
        await onCommitBroadcast(hex32(8));
      }
      throw new Error("reveal rejected");
    },
  });
  await assert.rejects(made.relay(), /reveal rejected/);
  node.commitStatus = commitStatusAtExpiry;
  made.state.height += RELAY_COMMITTED_TIMEOUT_BLOCKS;
  await made.service.reconcileMempoolReservations();
  return { ...made, node, revealTxid };
}

test("a reveal that lands after its quote expired is no loss once its vouchers are credited", async () => {
  const { state, service, node, revealTxid } = await expiredQuote("mempool");
  assert.equal(service.lossGuardStatus().lossSats, 600n);
  node.known = true;
  // An expired quote is looked at once per block.
  state.height += 1;
  await service.reconcileMempoolReservations();
  await service.reconcileAdvanceLedger();
  assert.deepEqual(service.lossGuardStatus(), { paused: false, exposureSats: ADVANCE_SATS, lossSats: 0n });
  state.outcomes.set(revealTxid, credited(state.height));
  await service.reconcileAdvanceLedger();
  assert.deepEqual(service.lossGuardStatus(), { paused: false, exposureSats: 0n, lossSats: 0n });
});

test("a commit that had left the mempool at expiry costs nothing until it confirms after all", async () => {
  const { state, service, node } = await expiredQuote("absent");
  assert.equal(service.lossGuardStatus().lossSats, 0n);
  node.commitStatus = "confirmed";
  state.height += 1;
  await service.reconcileMempoolReservations();
  assert.equal(node.swept, 1);
  assert.equal(service.lossGuardStatus().lossSats, 600n);
});

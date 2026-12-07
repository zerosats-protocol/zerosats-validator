import test from "node:test";
import assert from "node:assert/strict";
import { schnorr } from "@noble/curves/secp256k1.js";
import {
  createRelayQuoteService,
  RELAY_CARRIER_SWEEP_DELAY_BLOCKS,
  RELAY_COMMITTED_TIMEOUT_BLOCKS,
  RELAY_DEAD_COMMIT_CONFIRMATIONS,
} from "../node-api/relay-quotes.mjs";
import { createMarketChainState } from "../../packages/zsat-core/src/state/market-chain-state.mjs";
import { chainOf, config, verifyMint } from "./helpers/node-api-fixture.mjs";

const secretKey = new Uint8Array(32);
secretKey[31] = 1;
const pubkey = Buffer.from(schnorr.getPublicKey(secretKey)).toString("hex");
const input = { txid: "11".repeat(32), vout: 0, amountSats: "100000", scriptHex: `0014${"22".repeat(20)}` };
const revealInput = { ...input, txid: "33".repeat(32) };
const output = { scriptHex: "51024e73", amountSats: "240" };
const change = { scriptHex: input.scriptHex, amountSats: "1000" };
const commitTxid = "44".repeat(32);
const revealTxid = "55".repeat(32);
const commitRawTransactionHex = "01000000";
const request = { operation: "TRANSFER", outputs: [output], nullifiers: ["101"] };

function fixture(overrides = {}) {
  let height = 10;
  let journal = { version: 1, quotes: [], pendingNullifiers: [], advanceLedger: [] };
  const calls = [];
  const options = {
    enabled: true,
    ownPayoutScriptHex: `0014${"66".repeat(20)}`,
    getHeight: async () => height,
    createFundingQuote: async () => ({
      feeRateSatPerVb: "2",
      carrierSigningPubKeyHex: pubkey,
      carrierSecretKey: secretKey,
      commit: { inputs: [input], vsize: 100, feeSats: "200", changeOutput: change },
      reveal: { inputs: [revealInput], vsize: 200, feeSats: "400", outputs: [output, change] },
    }),
    validateDraft: async ({ quote }) => ({ valid: true, payload: { nullifiers: quote.nullifiers } }),
    saveQuoteJournal: async (value) => {
      journal = structuredClone(value);
    },
    loadQuoteJournal: async () => journal,
    releaseInputs: async (plan) => calls.push(["release", ...plan.inputKeys]),
    restoreInputs: async () => calls.push(["restore"]),
    isTransactionKnown: async () => true,
    signAndBroadcast: async ({ onCommitPrepared, onCommitBroadcast, revealOnly }) => {
      if (!revealOnly) {
        await onCommitPrepared?.(commitTxid, commitRawTransactionHex);
        calls.push(["broadcast", "commit"]);
        await onCommitBroadcast(commitTxid);
      }
      calls.push(["broadcast", "reveal"]);
      throw new Error("reveal rejected");
    },
    ...overrides,
  };
  const service = createRelayQuoteService(options);
  return {
    service,
    calls,
    journal: () => journal,
    setHeight: (value) => {
      height = value;
    },
    draft: (quote) => ({
      quoteId: quote.quoteId,
      operation: "TRANSFER",
      outputs: quote.reveal.outputs,
      creditsSpent: quote.requiredVouchers,
      payload: { relayNodePayoutScriptHex: options.ownPayoutScriptHex, creditsSpent: quote.requiredVouchers },
    }),
  };
}

test("committed reveal failure expires by block height and persists unlocked outputs", async () => {
  const context = fixture({
    getCommitStatus: async () => "confirmed",
    releaseCommitOutputs: async (txid) => context.calls.push(["release-outputs", txid]),
  });
  const quote = await context.service.createQuote(request);
  await assert.rejects(context.service.submit(context.draft(quote)), /reveal rejected/);
  assert.equal(context.journal().quotes[0].status, "committed");
  assert.equal(context.journal().quotes[0].commitHeight, 10);
  context.setHeight(10 + RELAY_COMMITTED_TIMEOUT_BLOCKS - 1);
  await context.service.reconcileMempoolReservations();
  assert.equal(context.journal().quotes[0].status, "committed");
  context.setHeight(10 + RELAY_COMMITTED_TIMEOUT_BLOCKS);
  await context.service.reconcileMempoolReservations();
  assert.equal(context.journal().quotes[0].status, "expired_committed");
  assert.deepEqual(context.calls.at(-2), ["release-outputs", commitTxid]);
  assert.deepEqual(context.calls.at(-1), ["release", `${revealInput.txid}:0`]);
  const restarted = fixture({ loadQuoteJournal: async () => context.journal() });
  assert.equal(await restarted.service.restoreActiveQuotes(), 1);
  assert.equal(restarted.service.activeQuoteCount(), 0);
  assert.equal(restarted.journal().quotes[0].status, "expired_committed");
  assert.equal(restarted.calls.length, 0);
});

test("dropped commit releases all input locks after the block deadline", async () => {
  const context = fixture({ isTransactionKnown: async () => false });
  const quote = await context.service.createQuote(request);
  await assert.rejects(context.service.submit(context.draft(quote)), /reveal rejected/);
  context.setHeight(17);
  await context.service.reconcileMempoolReservations();
  assert.equal(context.journal().quotes[0].status, "expired_committed");
  assert.deepEqual(context.calls.at(-1), ["release", `${input.txid}:0`, `${revealInput.txid}:0`]);
});

test("retry replays an evicted commit before reveal", async () => {
  const context = fixture({
    isTransactionKnown: async () => false,
    areCommitInputsUnspent: async () => true,
    broadcastRawTransaction: async (rawHex) => {
      context.calls.push(["replay", rawHex]);
      return commitTxid;
    },
  });
  const quote = await context.service.createQuote(request);
  await assert.rejects(context.service.submit(context.draft(quote)), /reveal rejected/);
  await assert.rejects(context.service.retryReveal(quote.quoteId), /reveal rejected/);
  assert.deepEqual(context.calls.slice(-2), [
    ["replay", commitRawTransactionHex],
    ["broadcast", "reveal"],
  ]);
});

test("signed transaction mismatch rejects submit and releases both input locks", async () => {
  const context = fixture({
    signAndBroadcast: async () => {
      const error = new Error("signed vsize exceeds quote");
      error.code = "RELAY_SIGNED_TX_MISMATCH";
      throw error;
    },
  });
  const quote = await context.service.createQuote(request);
  await assert.rejects(context.service.submit(context.draft(quote)), { code: "RELAY_SIGNED_TX_MISMATCH" });
  assert.deepEqual(context.calls.at(-1), ["release", `${input.txid}:0`, `${revealInput.txid}:0`]);
  assert.equal(context.journal().quotes.length, 0);
});

test("retry exits when the evicted commit inputs were spent elsewhere", async () => {
  const context = fixture({
    isTransactionKnown: async () => false,
    areCommitInputsUnspent: async () => false,
  });
  const quote = await context.service.createQuote(request);
  await assert.rejects(context.service.submit(context.draft(quote)), /reveal rejected/);
  await assert.rejects(context.service.retryReveal(quote.quoteId), { code: "RELAY_COMMIT_CONFLICTED" });
  assert.equal(context.journal().quotes[0].status, "expired_committed");
  assert.deepEqual(context.calls.at(-1), ["release", `${input.txid}:0`, `${revealInput.txid}:0`]);
});

for (const known of [false, true]) {
  test(`restart recovers committing quote with commit known=${known}`, async () => {
    // The process dies right after the committing write: the journal on disk is the one taken at that moment.
    let journalAtCrash;
    const context = fixture({
      signAndBroadcast: async ({ onCommitPrepared }) => {
        await onCommitPrepared(commitTxid, commitRawTransactionHex);
        journalAtCrash = structuredClone(context.journal());
        throw new Error("crash window");
      },
    });
    const quote = await context.service.createQuote(request);
    await assert.rejects(context.service.submit(context.draft(quote)), /crash window/);
    assert.equal(journalAtCrash.quotes[0].status, "committing");
    const restarted = fixture({
      loadQuoteJournal: async () => journalAtCrash,
      isTransactionKnown: async () => known,
      areCommitInputsUnspent: async () => true,
      broadcastRawTransaction: async (rawHex) => {
        context.calls.push(["replay", rawHex]);
        return commitTxid;
      },
    });
    assert.equal(await restarted.service.restoreActiveQuotes(), 1);
    assert.equal(restarted.journal().quotes[0].status, "committed");
    assert.deepEqual(
      context.calls.filter((call) => call[0] === "replay"),
      known ? [] : [["replay", commitRawTransactionHex]],
    );
  });
}

test("restart finds a broadcast commit when the committed journal write was interrupted", async () => {
  let writes = 0;
  let saved;
  const context = fixture({
    saveQuoteJournal: async (snapshot) => {
      writes += 1;
      if (writes === 3) throw new Error("journal write interrupted");
      saved = structuredClone(snapshot);
    },
  });
  const quote = await context.service.createQuote(request);
  await assert.rejects(context.service.submit(context.draft(quote)), /journal write interrupted/);
  assert.equal(saved.quotes[0].status, "committing");
  const restarted = fixture({
    loadQuoteJournal: async () => saved,
    isTransactionKnown: async () => true,
    broadcastRawTransaction: async () => {
      throw new Error("duplicate commit broadcast");
    },
  });
  assert.equal(await restarted.service.restoreActiveQuotes(), 1);
  assert.equal(restarted.journal().quotes[0].status, "committed");
  assert.equal(restarted.calls.filter((call) => call[0] === "restore").length, 1);
});

// Fable review of a77e75ffb (RB1–RB3, RB5, RB6): each case below failed before its fix.

for (const [known, expected] of [
  [true, "committed"],
  [false, null],
]) {
  test(`RB1: a failed commit broadcast settles at once (commit known=${known})`, async () => {
    const context = fixture({
      isTransactionKnown: async () => known,
      signAndBroadcast: async ({ onCommitPrepared }) => {
        await onCommitPrepared(commitTxid, commitRawTransactionHex, revealTxid);
        // bitcoind's explicit rejection carries its numeric RPC code (-26: rejected by mempool policy).
        throw Object.assign(new Error("commit broadcast rejected"), { code: -26 });
      },
    });
    const quote = await context.service.createQuote(request);
    await assert.rejects(context.service.submit(context.draft(quote)), /commit broadcast rejected/);
    if (expected === null) {
      // Nothing was spent: the quote leaves the journal and both phases' inputs are unlocked.
      assert.deepEqual(context.journal().quotes, []);
      assert.deepEqual(context.calls.at(-1), ["release", `${input.txid}:0`, `${revealInput.txid}:0`]);
      assert.equal(context.service.activeQuoteCount(), 0);
    } else {
      assert.equal(context.journal().quotes[0].status, expected);
      assert.equal(context.journal().quotes[0].revealTxid, revealTxid);
      assert.equal(
        context.calls.some((call) => call[0] === "release"),
        false,
      );
    }
  });
}

test("RB1: a committing quote whose status cannot be read is released by the committed timeout", async () => {
  let statusAvailable = false;
  const context = fixture({
    isTransactionKnown: async () => false,
    getCommitStatus: async () => {
      if (!statusAvailable) throw new Error("bitcoind unreachable");
      return "absent";
    },
    signAndBroadcast: async ({ onCommitPrepared }) => {
      await onCommitPrepared(commitTxid, commitRawTransactionHex, revealTxid);
      throw new Error("commit broadcast timed out");
    },
  });
  const quote = await context.service.createQuote(request);
  await assert.rejects(context.service.submit(context.draft(quote)), /commit broadcast timed out/);
  assert.equal(context.journal().quotes[0].status, "committing");
  statusAvailable = true;
  context.setHeight(10 + RELAY_COMMITTED_TIMEOUT_BLOCKS);
  await context.service.reconcileMempoolReservations();
  assert.equal(context.journal().quotes[0].status, "expired_committed");
  assert.deepEqual(context.calls.at(-1), ["release", `${input.txid}:0`, `${revealInput.txid}:0`]);
});

test("RB2: a rejected commit replay at restart keeps the quote committing and the node starts", async () => {
  const committing = fixture({
    signAndBroadcast: async ({ onCommitPrepared }) => {
      await onCommitPrepared(commitTxid, commitRawTransactionHex, revealTxid);
      throw new Error("crash window");
    },
    getCommitStatus: async () => {
      throw new Error("process is about to die");
    },
  });
  const quote = await committing.service.createQuote(request);
  await assert.rejects(committing.service.submit(committing.draft(quote)), /crash window/);
  const restarted = fixture({
    loadQuoteJournal: async () => committing.journal(),
    isTransactionKnown: async () => false,
    areCommitInputsUnspent: async () => true,
    broadcastRawTransaction: async () => {
      throw new Error("min relay fee not met");
    },
  });
  assert.equal(await restarted.service.restoreActiveQuotes(), 1);
  assert.equal(restarted.journal().quotes[0].status, "committing");
  assert.equal(restarted.service.activeQuoteCount(), 1);
  assert.deepEqual(restarted.calls, [["restore"]]);
  restarted.setHeight(10 + RELAY_COMMITTED_TIMEOUT_BLOCKS);
  await restarted.service.reconcileMempoolReservations();
  assert.equal(restarted.journal().quotes[0].status, "expired_committed");
  assert.deepEqual(restarted.calls.at(-1), ["release", `${input.txid}:0`, `${revealInput.txid}:0`]);
});

test("RB3: an expired_committed quote sharing a nullifier with a new quote does not stop restart", async () => {
  const context = fixture({ isTransactionKnown: async () => false });
  const first = await context.service.createQuote(request);
  await assert.rejects(context.service.submit(context.draft(first)), /reveal rejected/);
  context.setHeight(10 + RELAY_COMMITTED_TIMEOUT_BLOCKS);
  await context.service.reconcileMempoolReservations();
  assert.equal(context.journal().quotes[0].status, "expired_committed");
  // The same nullifier is free again and is quoted by a new active quote.
  const second = await context.service.createQuote(request);
  assert.notEqual(second.quoteId, first.quoteId);
  assert.deepEqual(
    context.journal().quotes.map(({ status, nullifiers }) => [status, nullifiers]),
    [
      ["expired_committed", ["101"]],
      ["active", ["101"]],
    ],
  );
  // Restored after the active quote that now holds the nullifier, the expired entry must not count as a conflict.
  const journal = context.journal();
  const restarted = fixture({ loadQuoteJournal: async () => ({ ...journal, quotes: [...journal.quotes].reverse() }) });
  restarted.setHeight(10 + RELAY_COMMITTED_TIMEOUT_BLOCKS);
  assert.equal(await restarted.service.restoreActiveQuotes(), 2);
  assert.equal(restarted.service.activeQuoteCount(), 1);
});

test("RB5: concurrent expiry passes release a committed quote once", async () => {
  let releaseOutputsCalls = 0;
  const context = fixture({
    getCommitStatus: async () => "confirmed",
    isTransactionKnown: async (txid) => txid !== revealTxid,
    releaseCommitOutputs: async () => {
      releaseOutputsCalls += 1;
      await new Promise((resolve) => setImmediate(resolve));
    },
  });
  const quote = await context.service.createQuote(request);
  await assert.rejects(context.service.submit(context.draft(quote)), /reveal rejected/);
  context.setHeight(10 + RELAY_COMMITTED_TIMEOUT_BLOCKS);
  await Promise.all([context.service.reconcileMempoolReservations(), context.service.reconcileMempoolReservations()]);
  assert.equal(releaseOutputsCalls, 1);
  assert.equal(context.calls.filter((call) => call[0] === "release").length, 1);
  assert.equal(context.journal().quotes[0].status, "expired_committed");
});

test("RB6: a reveal already in the mempool is booked at the timeout instead of expiring the quote", async () => {
  const recorded = [];
  const context = fixture({
    getCommitStatus: async () => "confirmed",
    recordAdvance: async (entry) => recorded.push(entry),
    signAndBroadcast: async ({ onCommitPrepared, onCommitBroadcast }) => {
      await onCommitPrepared(commitTxid, commitRawTransactionHex, revealTxid);
      await onCommitBroadcast(commitTxid);
      // bitcoind accepted the reveal but the RPC answer was lost.
      throw new Error("reveal RPC timed out");
    },
  });
  const quote = await context.service.createQuote(request);
  await assert.rejects(context.service.submit(context.draft(quote)), /reveal RPC timed out/);
  context.setHeight(10 + RELAY_COMMITTED_TIMEOUT_BLOCKS);
  await context.service.reconcileMempoolReservations();
  assert.deepEqual(context.journal().quotes, []);
  assert.deepEqual(context.journal().pendingNullifiers, [
    {
      nullifier: "101",
      revealTxid,
      plan: { commit: { inputs: [input] }, reveal: { inputs: [revealInput] } },
      commitTxid,
    },
  ]);
  assert.deepEqual(
    recorded.map(({ quoteId, revealTxid: txid, advanceSats }) => [quoteId, txid, advanceSats]),
    [[quote.quoteId, revealTxid, context.journal().advanceLedger[0].advanceSats]],
  );
  assert.equal(
    context.calls.some((call) => call[0] === "release"),
    false,
  );
});

test("RB6: retry books a reveal bitcoind already knows instead of signing it again", async () => {
  const context = fixture({
    signAndBroadcast: async ({ onCommitPrepared, onCommitBroadcast, revealOnly }) => {
      if (revealOnly) throw new Error("reveal must not be signed again");
      await onCommitPrepared(commitTxid, commitRawTransactionHex, revealTxid);
      await onCommitBroadcast(commitTxid);
      throw new Error("reveal RPC timed out");
    },
  });
  const quote = await context.service.createQuote(request);
  await assert.rejects(context.service.submit(context.draft(quote)), /reveal RPC timed out/);
  assert.deepEqual(await context.service.retryReveal(quote.quoteId), { commitTxid, revealTxid });
  assert.deepEqual(context.journal().quotes, []);
  assert.equal(context.journal().advanceLedger.length, 1);
  assert.equal(context.journal().advanceLedger[0].revealTxid, revealTxid);
});

test("RB4: each poll retries a committed reveal and books it once bitcoind accepts it", async () => {
  let revealAttempts = 0;
  const context = fixture({
    getCommitStatus: async () => "confirmed",
    isTransactionKnown: async (txid) => txid !== revealTxid,
    signAndBroadcast: async ({ onCommitPrepared, onCommitBroadcast, revealOnly }) => {
      if (!revealOnly) {
        await onCommitPrepared(commitTxid, commitRawTransactionHex, revealTxid);
        await onCommitBroadcast(commitTxid);
      }
      revealAttempts += 1;
      if (revealAttempts < 3) throw new Error("reveal rejected: mempool full");
      return { commitTxid, revealTxid };
    },
  });
  const quote = await context.service.createQuote(request);
  await assert.rejects(context.service.submit(context.draft(quote)), /mempool full/);
  await context.service.reconcileMempoolReservations();
  assert.equal(revealAttempts, 2);
  assert.equal(context.journal().quotes[0].status, "committed");
  assert.equal(context.service.activeQuoteCount(), 1);
  // A second poll at the same height does not retry again.
  await context.service.reconcileMempoolReservations();
  assert.equal(revealAttempts, 2);
  context.setHeight(11);
  await context.service.reconcileMempoolReservations();
  assert.equal(revealAttempts, 3);
  assert.deepEqual(context.journal().quotes, []);
  assert.equal(context.journal().advanceLedger[0].revealTxid, revealTxid);
  assert.deepEqual(
    context.journal().pendingNullifiers.map(({ nullifier, revealTxid: txid }) => [nullifier, txid]),
    [["101", revealTxid]],
  );
});

test("RB4: the automatic retry stops at the committed timeout", async () => {
  let revealAttempts = 0;
  const context = fixture({
    getCommitStatus: async () => "confirmed",
    isTransactionKnown: async (txid) => txid !== revealTxid,
    signAndBroadcast: async ({ onCommitPrepared, onCommitBroadcast, revealOnly }) => {
      if (!revealOnly) {
        await onCommitPrepared(commitTxid, commitRawTransactionHex, revealTxid);
        await onCommitBroadcast(commitTxid);
      }
      revealAttempts += 1;
      throw new Error("reveal rejected");
    },
  });
  const quote = await context.service.createQuote(request);
  await assert.rejects(context.service.submit(context.draft(quote)), /reveal rejected/);
  context.setHeight(10 + RELAY_COMMITTED_TIMEOUT_BLOCKS);
  await context.service.reconcileMempoolReservations();
  assert.equal(revealAttempts, 1);
  assert.equal(context.journal().quotes[0].status, "expired_committed");
});

test("RB1: a commit failing without a bitcoind rejection stays committing until bitcoind knows it", async () => {
  let commitKnown = false;
  const context = fixture({
    isTransactionKnown: async (txid) => txid === commitTxid && commitKnown,
    getCommitStatus: async () => (commitKnown ? "mempool" : "absent"),
    signAndBroadcast: async ({ onCommitPrepared }) => {
      await onCommitPrepared(commitTxid, commitRawTransactionHex, revealTxid);
      throw Object.assign(new Error("socket hang up"), { code: "BITCOIND_RPC_TRANSPORT" });
    },
  });
  const quote = await context.service.createQuote(request);
  await assert.rejects(context.service.submit(context.draft(quote)), /socket hang up/);
  assert.equal(context.journal().quotes[0].status, "committing");
  assert.equal(
    context.calls.some((call) => call[0] === "release"),
    false,
  );
  commitKnown = true;
  await context.service.reconcileMempoolReservations();
  assert.equal(context.journal().quotes[0].status, "committed");
});

test("RB7: a poll during submit's reveal broadcast neither retries it nor lets submit release it", async () => {
  let finishReveal;
  let revealAttempts = 0;
  const context = fixture({
    getCommitStatus: async () => "confirmed",
    isTransactionKnown: async (txid) => txid !== revealTxid,
    signAndBroadcast: async ({ onCommitPrepared, onCommitBroadcast, revealOnly }) => {
      if (!revealOnly) {
        await onCommitPrepared(commitTxid, commitRawTransactionHex, revealTxid);
        await onCommitBroadcast(commitTxid);
      }
      revealAttempts += 1;
      await new Promise((resolve) => {
        finishReveal = resolve;
      });
      throw new Error("reveal rejected");
    },
  });
  const quote = await context.service.createQuote(request);
  const submitting = context.service.submit(context.draft(quote));
  await new Promise((resolve) => setImmediate(resolve));
  await context.service.reconcileMempoolReservations();
  await assert.rejects(context.service.retryReveal(quote.quoteId), { code: "QUOTE_IN_PROGRESS" });
  assert.equal(revealAttempts, 1);
  finishReveal();
  await assert.rejects(submitting, /reveal rejected/);
  // The commit was broadcast, so the quote and its carrier key stay journaled as committed.
  assert.equal(context.journal().quotes[0].status, "committed");
  assert.equal(typeof context.journal().quotes[0].plan.carrierSecretKeyHex, "string");
  assert.equal(
    context.calls.some((call) => call[0] === "release"),
    false,
  );
});

test("RB8: a reveal booked by submit and seen again by a retry is booked once", async () => {
  const recorded = [];
  let firstRevealOutcome = "accepted-but-answer-lost";
  const context = fixture({
    recordAdvance: async (entry) => recorded.push(entry.quoteId),
    signAndBroadcast: async ({ onCommitPrepared, onCommitBroadcast }) => {
      await onCommitPrepared(commitTxid, commitRawTransactionHex, revealTxid);
      await onCommitBroadcast(commitTxid);
      if (firstRevealOutcome === "accepted-but-answer-lost") throw new Error("reveal RPC timed out");
      return { commitTxid, revealTxid };
    },
  });
  const quote = await context.service.createQuote(request);
  await assert.rejects(context.service.submit(context.draft(quote)), /timed out/);
  firstRevealOutcome = "accepted";
  await context.service.retryReveal(quote.quoteId);
  await context.service.reconcileMempoolReservations();
  assert.deepEqual(recorded, [quote.quoteId]);
  assert.equal(context.journal().advanceLedger.length, 1);
});

test("RB9: an expiry whose unlock RPC fails stays expiring and finishes on a later poll", async () => {
  let unlockFails = true;
  const context = fixture({
    isTransactionKnown: async () => false,
    releaseInputs: async (plan) => {
      if (unlockFails) throw new Error("lockunspent failed");
      context.calls.push(["release", ...plan.inputKeys]);
    },
  });
  const quote = await context.service.createQuote(request);
  await assert.rejects(context.service.submit(context.draft(quote)), /reveal rejected/);
  context.setHeight(10 + RELAY_COMMITTED_TIMEOUT_BLOCKS);
  await context.service.reconcileMempoolReservations();
  assert.equal(context.journal().quotes[0].status, "expiring");
  assert.equal(context.journal().quotes[0].expiryCommitStatus, "absent");
  assert.equal(context.service.activeQuoteCount(), 0);
  // A restart in between keeps the quote expiring without reserving anything.
  const restarted = fixture({ loadQuoteJournal: async () => context.journal() });
  assert.equal(await restarted.service.restoreActiveQuotes(), 1);
  assert.equal(restarted.journal().quotes[0].status, "expiring");
  assert.deepEqual(restarted.calls, []);
  unlockFails = false;
  await context.service.reconcileMempoolReservations();
  assert.equal(context.journal().quotes[0].status, "expired_committed");
  assert.deepEqual(context.calls.at(-1), ["release", `${input.txid}:0`, `${revealInput.txid}:0`]);
});

test("RB4: a block with a carrier sweep (no P2A, so no payload) replays to the same state root", async () => {
  const sweep = {
    txid: "5e".repeat(32),
    inputs: [{ txid: commitTxid, vout: 0, prevout: { sats: 50_000, scriptHex: `5120${"77".repeat(32)}` } }],
    outputs: [{ sats: 49_700, scriptHex: `0014${"22".repeat(20)}` }],
  };
  const replayRoot = async (blocks) => {
    const chainState = await createMarketChainState({ config, claimAware: false, verifyMint });
    for (const block of blocks) await chainState.apply(block);
    return chainState.stateRoot;
  };
  const plain = chainOf(3);
  const withSweep = chainOf(3);
  withSweep[2] = { ...withSweep[2], transactions: [...withSweep[2].transactions, sweep] };
  assert.equal(await replayRoot(withSweep), await replayRoot(plain));
});

// An expired quote whose commit confirmed: its reveal was never accepted and bitcoind does not know it.
async function expiredConfirmedCarrier(overrides = {}) {
  const sweepTxid = "5e".repeat(32);
  const state = { nullifierSpent: false, sweepStatus: "absent", carrierUnspent: true, sweeps: [] };
  const context = fixture({
    isTransactionKnown: async (txid) => txid !== revealTxid,
    getCommitStatus: async (txid) => (txid === sweepTxid ? state.sweepStatus : "confirmed"),
    areCommitInputsUnspent: async () => state.carrierUnspent,
    isNullifierSpent: async () => state.nullifierSpent,
    sweepCarrierOutput: async (args) => {
      state.sweeps.push({ commitTxid: args.commitTxid, quoteId: args.quote.quoteId });
      return sweepTxid;
    },
    signAndBroadcast: async ({ onCommitPrepared, onCommitBroadcast, revealOnly }) => {
      if (!revealOnly) {
        await onCommitPrepared(commitTxid, commitRawTransactionHex, revealTxid);
        await onCommitBroadcast(commitTxid);
      }
      throw new Error("reveal rejected");
    },
    ...overrides,
  });
  const quote = await context.service.createQuote(request);
  await assert.rejects(context.service.submit(context.draft(quote)), /reveal rejected/);
  const expiryHeight = 10 + RELAY_COMMITTED_TIMEOUT_BLOCKS;
  context.setHeight(expiryHeight);
  await context.service.reconcileMempoolReservations();
  assert.equal(context.journal().quotes[0].status, "expired_committed");
  assert.equal(context.journal().quotes[0].expiredHeight, expiryHeight);
  return { context, quote, state, sweepTxid, expiryHeight };
}

test("RB4: a confirmed carrier is swept after its nullifiers are spent and forgotten once swept", async () => {
  const { context, quote, state, sweepTxid, expiryHeight } = await expiredConfirmedCarrier();
  context.setHeight(expiryHeight + 1);
  await context.service.reconcileMempoolReservations();
  assert.deepEqual(state.sweeps, []);
  state.nullifierSpent = true;
  context.setHeight(expiryHeight + 2);
  await context.service.reconcileMempoolReservations();
  assert.deepEqual(state.sweeps, [{ commitTxid, quoteId: quote.quoteId }]);
  assert.equal(context.journal().quotes[0].sweepTxid, sweepTxid);
  // Unconfirmed sweep: the entry and its carrier key stay.
  state.sweepStatus = "mempool";
  context.setHeight(expiryHeight + 3);
  await context.service.reconcileMempoolReservations();
  assert.equal(context.journal().quotes.length, 1);
  state.sweepStatus = "confirmed";
  context.setHeight(expiryHeight + 4);
  await context.service.reconcileMempoolReservations();
  assert.deepEqual(context.journal().quotes, []);
  assert.equal(state.sweeps.length, 1);
});

test("RB4: unspent nullifiers delay the sweep by RELAY_CARRIER_SWEEP_DELAY_BLOCKS", async () => {
  const { context, quote, state, expiryHeight } = await expiredConfirmedCarrier();
  context.setHeight(expiryHeight + RELAY_CARRIER_SWEEP_DELAY_BLOCKS - 1);
  await context.service.reconcileMempoolReservations();
  assert.deepEqual(state.sweeps, []);
  context.setHeight(expiryHeight + RELAY_CARRIER_SWEEP_DELAY_BLOCKS);
  await context.service.reconcileMempoolReservations();
  assert.deepEqual(state.sweeps, [{ commitTxid, quoteId: quote.quoteId }]);
});

test("RB4: an evicted sweep is sent again, and a carrier spent elsewhere is forgotten", async () => {
  const { context, state, expiryHeight } = await expiredConfirmedCarrier();
  state.nullifierSpent = true;
  context.setHeight(expiryHeight + 1);
  await context.service.reconcileMempoolReservations();
  assert.equal(state.sweeps.length, 1);
  state.sweepStatus = "absent";
  context.setHeight(expiryHeight + 2);
  await context.service.reconcileMempoolReservations();
  assert.equal(context.journal().quotes[0].sweepTxid, undefined);
  state.carrierUnspent = false;
  context.setHeight(expiryHeight + 3);
  await context.service.reconcileMempoolReservations();
  assert.equal(state.sweeps.length, 1);
  assert.deepEqual(context.journal().quotes, []);
});

test("RB4: a reveal that lands after expiry is booked instead of swept", async () => {
  let revealKnown = false;
  const recorded = [];
  const { context, quote, state, expiryHeight } = await expiredConfirmedCarrier({
    isTransactionKnown: async (txid) => txid !== revealTxid || revealKnown,
    recordAdvance: async (entry) => recorded.push(entry.quoteId),
  });
  revealKnown = true;
  state.nullifierSpent = true;
  context.setHeight(expiryHeight + 1);
  await context.service.reconcileMempoolReservations();
  assert.deepEqual(state.sweeps, []);
  assert.deepEqual(recorded, [quote.quoteId]);
  assert.deepEqual(context.journal().quotes, []);
});

test("RB10: a dead-commit entry is deleted six blocks after its inputs are spent on chain", async () => {
  let spentOnChain = false;
  const context = fixture({
    isTransactionKnown: async () => false,
    getCommitStatus: async () => "absent",
    // Spent in the mempool only: the mempool-aware check says spent, the chain check still says unspent.
    areCommitInputsUnspent: async () => false,
    areInputsUnspentOnChain: async () => !spentOnChain,
    signAndBroadcast: async ({ onCommitPrepared, onCommitBroadcast }) => {
      await onCommitPrepared(commitTxid, commitRawTransactionHex, revealTxid);
      await onCommitBroadcast(commitTxid);
      throw new Error("reveal rejected");
    },
  });
  const quote = await context.service.createQuote(request);
  await assert.rejects(context.service.submit(context.draft(quote)), /reveal rejected/);
  const expiry = 10 + RELAY_COMMITTED_TIMEOUT_BLOCKS;
  context.setHeight(expiry);
  await context.service.reconcileMempoolReservations();
  assert.equal(context.journal().quotes[0].status, "expired_committed");
  // A spend that is only in the mempool keeps the entry and its carrier key.
  context.setHeight(expiry + 1);
  await context.service.reconcileMempoolReservations();
  assert.equal(context.journal().quotes.length, 1);
  assert.equal(context.journal().quotes[0].deadCommitSeenHeight, undefined);
  spentOnChain = true;
  context.setHeight(expiry + 2);
  await context.service.reconcileMempoolReservations();
  assert.equal(context.journal().quotes[0].deadCommitSeenHeight, expiry + 2);
  context.setHeight(expiry + 2 + RELAY_DEAD_COMMIT_CONFIRMATIONS - 1);
  await context.service.reconcileMempoolReservations();
  assert.equal(context.journal().quotes.length, 1);
  context.setHeight(expiry + 2 + RELAY_DEAD_COMMIT_CONFIRMATIONS);
  await context.service.reconcileMempoolReservations();
  assert.deepEqual(context.journal().quotes, []);
});

test("N5: an operator reveal retry is refused when its payload misses the next block's rules", async () => {
  const refused = [];
  const context = fixture({
    isTransactionKnown: async () => false,
    areCommitInputsUnspent: async () => true,
    broadcastRawTransaction: async () => commitTxid,
    retryPayloadRefusal: async (payloadHex) => {
      refused.push(payloadHex);
      return {
        code: "RULE_VERSION_MISMATCH",
        message: "TRANSFER payload carries rule version 1; the next block requires 2",
      };
    },
  });
  const quote = await context.service.createQuote(request);
  await assert.rejects(context.service.submit(context.draft(quote)), /reveal rejected/);
  const broadcastsBefore = context.calls.filter(([kind]) => kind === "broadcast").length;
  await assert.rejects(context.service.retryReveal(quote.quoteId), {
    code: "RULE_VERSION_MISMATCH",
    message: "TRANSFER payload carries rule version 1; the next block requires 2",
  });
  assert.equal(refused.length, 1);
  assert.equal(context.calls.filter(([kind]) => kind === "broadcast").length, broadcastsBefore);
});

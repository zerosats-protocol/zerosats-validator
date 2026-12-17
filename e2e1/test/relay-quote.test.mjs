import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createRelayQuoteService,
  RELAY_MAINNET_BLOCKERS,
  RELAY_RELEASE_RETRY_MAX_MILLISECONDS,
  assertRelayAllowedOnNetwork,
} from "../node-api/relay-quotes.mjs";
import { createRelayQuoteJournal } from "../node-api/relay-journal.mjs";
import { validateProtocolRelayOutputs } from "../wallet-api/relay-rules.mjs";
import { requiredFullPrivateListVouchers, requiredVouchers } from "../../packages/zsat-core/src/params/consensus.mjs";
import {
  createPrivateRelayQuoteRequest,
  createPrivateRelaySubmitDraft,
  privateRelayOutputsForProof,
} from "../wallet-api/relay-draft.mjs";
import { Bytes } from "../../packages/zsat-core/src/encoding/bytes.mjs";
import { computeHbody } from "../../packages/zsat-core/src/encoding/hbody.mjs";
import { schnorr } from "@noble/curves/secp256k1.js";
import {
  P2A_MARKER_SATS,
  P2A_MARKER_SCRIPT_HEX,
  ANCHOR_REFUND_SATS_PER_SHARE,
} from "../../packages/zsat-core/src/params/consensus.mjs";

const payoutScriptHex = `0014${"11".repeat(20)}`;
const changeScriptHex = `0014${"22".repeat(20)}`;
const output = { scriptHex: P2A_MARKER_SCRIPT_HEX, amountSats: P2A_MARKER_SATS.toString() };
const listMarker = { scriptHex: P2A_MARKER_SCRIPT_HEX, amountSats: P2A_MARKER_SATS.toString() };
const input = {
  txid: "33".repeat(32),
  vout: 0,
  amountSats: "100000",
  scriptHex: changeScriptHex,
};
const revealInput = {
  txid: "66".repeat(32),
  vout: 1,
  amountSats: "5000",
  scriptHex: changeScriptHex,
};
const carrierSecretKey = new Uint8Array(32);
carrierSecretKey[31] = 1;
const carrierSigningPubKeyHex = Buffer.from(schnorr.getPublicKey(carrierSecretKey)).toString("hex");
const request = {
  operation: "TRANSFER",
  outputs: [output],
  estimatedCommitVsize: 100,
  estimatedRevealVsize: 200,
  nullifiers: ["101", "102"],
};

test("TRANSFER relay uses the shared 240-sat P2A marker in protocol config", async () => {
  for (const configPath of ["../config.json", "../config.signet.json"]) {
    const config = JSON.parse(await readFile(new URL(configPath, import.meta.url), "utf8"));
    assert.equal(config.mint.p2a_marker_sats, 240);
    assert.equal(config.transfer.anchor_sats, config.mint.p2a_marker_sats);
  }
  assert.deepEqual(validateProtocolRelayOutputs("TRANSFER", [output]), [output]);
});

function createService(overrides = {}) {
  let nowMs = 1_000;
  let height = 10;
  const submitted = [];
  const service = createRelayQuoteService({
    enabled: true,
    ownPayoutScriptHex: payoutScriptHex,
    getHeight: () => height,
    getFeeRateSatPerVb: async () => 2,
    createFundingQuote: async ({ operation, outputs }) => ({
      feeRateSatPerVb: "2",
      carrierSigningPubKeyHex,
      carrierSecretKey,
      commit: {
        inputs: [input],
        vsize: 100,
        feeSats: "200",
        changeOutput: { scriptHex: changeScriptHex, amountSats: "1000" },
      },
      reveal: {
        inputs: [revealInput],
        vsize: 200,
        feeSats: "400",
        outputs: [...outputs, { scriptHex: changeScriptHex, amountSats: "4360" }],
      },
      operation,
    }),
    validateDraft: async ({ quote }) => ({ valid: true, payload: { nullifiers: quote.nullifiers } }),
    signAndBroadcast: async (draft) => {
      submitted.push(draft);
      return { commitTxid: "44".repeat(32), revealTxid: "55".repeat(32) };
    },
    now: () => nowMs,
    maxQuotes: 20,
    ...overrides,
  });
  return {
    service,
    submitted,
    setNow: (value) => (nowMs = value),
    setHeight: (value) => (height = value),
  };
}

test("relay quote returns two-phase inputs, fresh change, fee, payout script, and expiry", async () => {
  const { service } = createService();
  const quote = await service.createQuote(request, "connection-a");

  assert.equal(quote.operation, "TRANSFER");
  assert.equal(quote.commit.inputs[0].txid, input.txid);
  assert.equal(quote.commit.changeOutput.scriptHex, changeScriptHex);
  assert.equal(quote.reveal.outputs.length, 2);
  assert.equal(quote.feeRateSatPerVb, "2");
  assert.equal(quote.nodePayoutScriptHex, payoutScriptHex);
  assert.equal(quote.carrierSigningPubKeyHex, carrierSigningPubKeyHex);
  assert.equal(quote.expiresHeight, 11);
  assert.equal(quote.expiresAt, 121_000);
});

test("relay quote rejects a 1 BTC external payout output", async () => {
  const { service } = createService();
  await assert.rejects(
    service.createQuote({ ...request, outputs: [{ scriptHex: `0014${"33".repeat(20)}`, amountSats: "100000000" }] }),
    { code: "UNSUPPORTED_RELAY_OUTPUTS" },
  );
});

test("relay submit rejects an expired quote and releases its inputs", async () => {
  let released = 0;
  const { service, setNow } = createService({ releaseInputs: async () => (released += 1) });
  const quote = await service.createQuote(request, "connection-a");
  setNow(121_000);

  await assert.rejects(service.submit({ quoteId: quote.quoteId }, "connection-a"), {
    code: "QUOTE_EXPIRED",
  });
  assert.equal(released, 1);
});

test("relay quote enforces node-wide concurrency and per-connection rate limits", async (t) => {
  await t.test("active quote limit", async () => {
    const { service } = createService({ maxQuotes: 1 });
    await service.createQuote(request, "connection-a");

    await assert.rejects(service.createQuote(request, "connection-b"), { code: "QUOTE_LIMIT" });
  });
  await t.test("per-connection rate limit", async () => {
    const { service } = createService({ requestsPerMinute: 1 });
    await service.createQuote(request, "connection-a");

    await assert.rejects(service.createQuote(request, "connection-a"), { code: "RATE_LIMITED" });
  });
  await t.test("a client's cancellation counts against its rate limit; the node's own does not", async () => {
    const { service } = createService({ requestsPerMinute: 2 });
    const quote = await service.createQuote(request, "connection-a");
    await assert.rejects(service.cancelQuote("unknown-quote", "connection-a"), { code: "QUOTE_NOT_CANCELLABLE" });
    // Third request of this client within the minute: refused before the quote is looked at.
    await assert.rejects(service.cancelQuote(quote.quoteId, "connection-a"), { code: "RATE_LIMITED" });
    // Another client is not affected, and neither is a cancellation without a client (the node's own).
    await assert.rejects(service.cancelQuote("unknown-quote", "connection-b"), { code: "QUOTE_NOT_CANCELLABLE" });
    assert.deepEqual(await service.cancelQuote(quote.quoteId), { cancelled: true });
  });
});

test("relay submit rejects changed proof-bound outputs before signing", async () => {
  const { service, submitted } = createService();
  const quote = await service.createQuote(request, "connection-a");

  await assert.rejects(
    service.submit(
      {
        quoteId: quote.quoteId,
        operation: "TRANSFER",
        outputs: [{ ...output, amountSats: "241" }, ...quote.reveal.outputs.slice(1)],
        creditsSpent: requiredVouchers(300, 2).toString(),
        payload: { relayNodePayoutScriptHex: payoutScriptHex },
      },
      "connection-a",
    ),
    { code: "QUOTE_OUTPUT_MISMATCH" },
  );
  assert.equal(submitted.length, 0);
});

test("relay submit rejects insufficient vouchers and a payout script not owned by this node", async (t) => {
  for (const [name, script, creditsSpent, expectedCode] of [
    ["insufficient vouchers", payoutScriptHex, "1", "INSUFFICIENT_VOUCHERS"],
    ["wrong payout script", `0014${"99".repeat(20)}`, "1", "PAYOUT_SCRIPT_MISMATCH"],
  ]) {
    await t.test(name, async () => {
      const { service, submitted } = createService();
      const quote = await service.createQuote(request, "connection-a");

      await assert.rejects(
        service.submit(
          {
            quoteId: quote.quoteId,
            operation: "TRANSFER",
            outputs: quote.reveal.outputs,
            creditsSpent: expectedCode === "INSUFFICIENT_VOUCHERS" ? "0" : quote.requiredVouchers,
            payload: { relayNodePayoutScriptHex: script, creditsSpent: quote.requiredVouchers },
          },
          "connection-a",
        ),
        { code: expectedCode },
      );
      assert.equal(submitted.length, 0);
    });
  }
});

test("a node whose payout script is not a valid staked node's refuses quotes before funding anything", async () => {
  let payoutStaked = false;
  let fundingCalls = 0;
  const { service } = createService({
    isOwnPayoutStaked: async () => payoutStaked,
    createFundingQuote: async () => {
      fundingCalls += 1;
      throw new Error("funding must not be requested for a refused quote");
    },
  });
  await assert.rejects(service.createQuote(request, "connection-a"), { code: "RELAY_NODE_NOT_STAKED" });
  assert.equal(fundingCalls, 0);
  assert.equal(service.activeQuoteCount(), 0);

  // Once the chain counts the payout script as valid, the same request is quoted (its nullifiers were not reserved).
  payoutStaked = true;
  const { service: stakedService } = createService({ isOwnPayoutStaked: async () => payoutStaked });
  const quote = await stakedService.createQuote(request, "connection-a");
  assert.equal(quote.nodePayoutScriptHex, payoutScriptHex);
});

test("relay quote rejects a UTXO reserved by another live quote", async () => {
  const releasedKeys = [];
  const { service } = createService({
    releaseInputs: async (plan) =>
      releasedKeys.push(
        [...(plan.commit?.inputs ?? []), ...(plan.reveal?.inputs ?? [])].map((row) => `${row.txid}:${row.vout}`),
      ),
  });
  await service.createQuote(request, "connection-a");

  await assert.rejects(service.createQuote({ ...request, nullifiers: ["401", "402"] }, "connection-b"), {
    code: "UTXO_ALREADY_RESERVED",
  });
  assert.deepEqual(releasedKeys, [[]]);
});

function recordReleasedOutpoints(released) {
  return async (plan) =>
    released.push(
      [...(plan.commit?.inputs ?? []), ...(plan.reveal?.inputs ?? [])].map((row) => `${row.txid}:${row.vout}`),
    );
}

const freshRevealInput = { ...revealInput, txid: "77".repeat(32), vout: 2 };

// Every plan funds its commit from `input`; the first plan's reveal uses `revealInput`, later ones a fresh input, so
// a second quote conflicts on its commit input only.
function fundingThatReusesTheCommitInput() {
  let fundingCalls = 0;
  return async ({ operation, outputs }) => {
    fundingCalls += 1;
    return {
      feeRateSatPerVb: "2",
      carrierSigningPubKeyHex,
      carrierSecretKey,
      commit: {
        inputs: [input],
        vsize: 100,
        feeSats: "200",
        changeOutput: { scriptHex: changeScriptHex, amountSats: "1000" },
      },
      reveal: {
        inputs: [fundingCalls === 1 ? revealInput : freshRevealInput],
        vsize: 200,
        feeSats: "400",
        outputs: [...outputs, { scriptHex: changeScriptHex, amountSats: "4360" }],
      },
      operation,
    };
  };
}

test("a conflicting quote releases the inputs it locked but not a live quote's input", async () => {
  const released = [];
  const { service } = createService({
    releaseInputs: recordReleasedOutpoints(released),
    createFundingQuote: fundingThatReusesTheCommitInput(),
  });
  await service.createQuote(request, "connection-a");
  await assert.rejects(service.createQuote({ ...request, nullifiers: ["401", "402"] }, "connection-b"), {
    code: "UTXO_ALREADY_RESERVED",
  });
  // The fresh reveal input comes after the conflicting commit input; it is released too.
  assert.deepEqual(released, [[`${freshRevealInput.txid}:${freshRevealInput.vout}`]]);
});

test("a quote that conflicts with a cancelled quote's reservation releases every input it locked", async () => {
  const released = [];
  let saves = 0;
  const { service } = createService({
    // Writes: 1 quote created, 2 "cancelling", 3 "cancelled" tombstone (fails after the unlock).
    saveQuoteJournal: async () => {
      saves += 1;
      if (saves === 3) throw new Error("tombstone journal unavailable");
    },
    releaseInputs: recordReleasedOutpoints(released),
    createFundingQuote: fundingThatReusesTheCommitInput(),
  });
  const cancelled = await service.createQuote(request, "connection-a");
  await assert.rejects(service.cancelQuote(cancelled.quoteId), /tombstone journal unavailable/);
  released.length = 0;

  // The cancelled quote's inputs are unlocked but stay reserved until its retry, so the wallet offers its commit input.
  await assert.rejects(service.createQuote({ ...request, nullifiers: ["401", "402"] }, "connection-b"), {
    code: "UTXO_ALREADY_RESERVED",
  });
  assert.deepEqual(released, [[`${input.txid}:${input.vout}`, `${freshRevealInput.txid}:${freshRevealInput.vout}`]]);
});

test("relay quote reserves note nullifiers before funding and rejects reuse", async () => {
  let finishFunding;
  const fundingGate = new Promise((resolve) => (finishFunding = resolve));
  const { service } = createService({
    createFundingQuote: async ({ operation, outputs }) => {
      await fundingGate;
      return {
        feeRateSatPerVb: "2",
        carrierSigningPubKeyHex,
        carrierSecretKey,
        commit: {
          inputs: [input],
          vsize: 100,
          feeSats: "200",
          changeOutput: { scriptHex: changeScriptHex, amountSats: "1000" },
        },
        reveal: {
          inputs: [revealInput],
          vsize: 200,
          feeSats: "400",
          outputs: [...outputs, { scriptHex: changeScriptHex, amountSats: "4360" }],
        },
        operation,
      };
    },
  });
  const first = service.createQuote(request);
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(service.createQuote(request), { code: "NULLIFIER_ALREADY_RESERVED" });
  finishFunding();
  await first;
});

test("cancelled active quote releases its nullifiers and funding locks before a replacement quote", async () => {
  let journal;
  let released = 0;
  const { service } = createService({
    saveQuoteJournal: async (value) => (journal = value),
    releaseInputs: async () => (released += 1),
  });
  const first = await service.createQuote(request);
  await assert.rejects(service.createQuote(request), { code: "NULLIFIER_ALREADY_RESERVED" });

  assert.deepEqual(await service.cancelQuote(first.quoteId), { cancelled: true });
  assert.equal(released, 1);
  assert.equal(journal.quotes.length, 0);
  const replacement = await service.createQuote(request);
  assert.notEqual(replacement.quoteId, first.quoteId);
  assert.equal(journal.quotes.length, 1);
});

test("cancel keeps a quote reserved when wallet unlock fails and refuses committed quotes", async () => {
  let failUnlock = true;
  const { service } = createService({
    releaseInputs: async () => {
      if (failUnlock) throw new Error("wallet unlock unavailable");
    },
  });
  const quote = await service.createQuote(request);
  await assert.rejects(service.cancelQuote(quote.quoteId), /wallet unlock unavailable/);
  await assert.rejects(service.createQuote(request), { code: "NULLIFIER_ALREADY_RESERVED" });
  failUnlock = false;
  assert.deepEqual(await service.cancelQuote(quote.quoteId), { cancelled: true });
  await assert.rejects(service.cancelQuote(quote.quoteId), { code: "QUOTE_NOT_CANCELLABLE" });
});

test("a second cancel cannot overlap the first wallet unlock", async () => {
  let finishUnlock;
  const unlockGate = new Promise((resolve) => (finishUnlock = resolve));
  const { service } = createService({ releaseInputs: async () => unlockGate });
  const quote = await service.createQuote(request);
  const first = service.cancelQuote(quote.quoteId);
  await assert.rejects(service.cancelQuote(quote.quoteId), { code: "QUOTE_IN_PROGRESS" });
  await assert.rejects(service.createQuote(request), { code: "NULLIFIER_ALREADY_RESERVED" });
  finishUnlock();
  assert.deepEqual(await first, { cancelled: true });
  const replacement = await service.createQuote(request);
  assert.notEqual(replacement.quoteId, quote.quoteId);
});

test("a failed cancellation journal write keeps the quote reserved for retry", async () => {
  let saves = 0;
  let journal;
  const { service } = createService({
    saveQuoteJournal: async (value) => {
      saves += 1;
      if (saves === 2) throw new Error("journal unavailable");
      journal = value;
    },
  });
  const quote = await service.createQuote(request);
  await assert.rejects(service.cancelQuote(quote.quoteId), /journal unavailable/);
  await assert.rejects(service.createQuote(request), { code: "NULLIFIER_ALREADY_RESERVED" });
  assert.equal(journal.quotes.length, 1);
  assert.deepEqual(await service.cancelQuote(quote.quoteId), { cancelled: true });
  assert.equal(journal.quotes.length, 0);
});

test("a durable cancellation tombstone cannot restore a quote after cleanup write fails", async () => {
  let saves = 0;
  let journal;
  const { service } = createService({
    saveQuoteJournal: async (value) => {
      saves += 1;
      // Writes: 1 quote created, 2 "cancelling" before the unlock, 3 "cancelled" tombstone, 4 cleanup.
      if (saves === 4) throw new Error("cleanup journal unavailable");
      journal = value;
    },
  });
  const quote = await service.createQuote(request);
  // The cancellation itself is complete (tombstone durable, inputs unlocked): the failed cleanup is not an error.
  assert.deepEqual(await service.cancelQuote(quote.quoteId), { cancelled: true });
  assert.equal(journal.quotes.length, 1);
  assert.equal(journal.quotes[0].status, "cancelled");

  const { service: restarted } = createService({ loadQuoteJournal: async () => journal });
  assert.equal(await restarted.restoreActiveQuotes(), 0);
  const replacement = await restarted.createQuote(request);
  assert.notEqual(replacement.quoteId, quote.quoteId);
});

test("cancel journals cancelling before it unlocks, and a failed write unlocks nothing", async () => {
  const events = [];
  let saves = 0;
  const { service } = createService({
    saveQuoteJournal: async (value) => {
      saves += 1;
      if (saves === 2) {
        events.push("save failed");
        throw new Error("journal unavailable");
      }
      events.push(`save [${value.quotes.map((row) => row.status).join(",")}]`);
    },
    releaseInputs: async () => {
      events.push("unlock");
    },
  });
  const quote = await service.createQuote(request);
  await assert.rejects(service.cancelQuote(quote.quoteId), /journal unavailable/);
  assert.deepEqual(events, ["save [active]", "save failed"]);
  // The quote is neither usable nor released while its cancellation is not yet durable.
  await assert.rejects(service.submit({ quoteId: quote.quoteId }), { code: "QUOTE_EXPIRED" });
  await assert.rejects(service.createQuote(request), { code: "NULLIFIER_ALREADY_RESERVED" });

  assert.deepEqual(await service.cancelQuote(quote.quoteId), { cancelled: true });
  assert.deepEqual(events, [
    "save [active]",
    "save failed",
    "save [cancelling]",
    "unlock",
    "save [cancelled]",
    "save []",
  ]);
});

test("a failed cancelled tombstone write after the unlock is retried without a second unlock", async () => {
  let saves = 0;
  let unlocks = 0;
  let journal;
  const { service } = createService({
    saveQuoteJournal: async (value) => {
      saves += 1;
      // Writes: 1 quote created, 2 "cancelling" before the unlock, 3 "cancelled" tombstone.
      if (saves === 3) throw new Error("tombstone journal unavailable");
      journal = value;
    },
    releaseInputs: async () => {
      unlocks += 1;
    },
  });
  const quote = await service.createQuote(request);
  await assert.rejects(service.cancelQuote(quote.quoteId), /tombstone journal unavailable/);
  assert.equal(unlocks, 1);
  assert.deepEqual(
    journal.quotes.map((row) => row.status),
    ["cancelling"],
  );
  await assert.rejects(service.createQuote(request), { code: "NULLIFIER_ALREADY_RESERVED" });

  assert.deepEqual(await service.cancelQuote(quote.quoteId), { cancelled: true });
  assert.equal(unlocks, 1);
  assert.equal(journal.quotes.length, 0);
});

// The journal as it is on disk after each write of one cancellation: [0] quote created ("active"), [1] "cancelling"
// written before the unlock, [2] "cancelled" tombstone, [3] row removed. A crash between two writes leaves the earlier
// one on disk, so [1] is also what a crash during or right after the wallet unlock leaves.
async function journalAfterEachCancellationWrite() {
  const snapshots = [];
  const { service } = createService({
    saveQuoteJournal: async (value) => {
      snapshots.push(structuredClone(value));
    },
  });
  const quote = await service.createQuote(request);
  assert.deepEqual(await service.cancelQuote(quote.quoteId), { cancelled: true });
  assert.deepEqual(
    snapshots.map((snapshot) => snapshot.quotes.map((row) => row.status)),
    [["active"], ["cancelling"], ["cancelled"], []],
  );
  return snapshots;
}

function restartFrom(journalOnDisk, overrides = {}) {
  const relocked = [];
  const unlocked = [];
  const saved = [];
  const { service } = createService({
    // Through JSON, as relay-journal.mjs writes and reads the file.
    loadQuoteJournal: async () => JSON.parse(JSON.stringify(journalOnDisk)),
    saveQuoteJournal: async (value) => {
      saved.push(structuredClone(value));
    },
    restoreInputs: async (plan) => {
      relocked.push(...plan.commit.inputs.map((item) => item.txid), ...plan.reveal.inputs.map((item) => item.txid));
    },
    releaseInputs: async (plan) => {
      unlocked.push(...plan.commit.inputs.map((item) => item.txid), ...plan.reveal.inputs.map((item) => item.txid));
    },
    ...overrides,
  });
  return { service, relocked, unlocked, saved };
}

test("a restart before the cancelling write restores the quote with its locks", async () => {
  const [beforeCancellingWrite] = await journalAfterEachCancellationWrite();
  const restart = restartFrom(beforeCancellingWrite);
  assert.equal(await restart.service.restoreActiveQuotes(), 1);
  assert.deepEqual(restart.relocked, [input.txid, revealInput.txid]);
  assert.deepEqual(restart.unlocked, []);
  await assert.rejects(restart.service.createQuote(request), { code: "NULLIFIER_ALREADY_RESERVED" });
});

test("a restart after the cancelling write unlocks the inputs and does not restore the quote", async () => {
  const [, afterCancellingWrite] = await journalAfterEachCancellationWrite();
  const cancelledQuoteId = afterCancellingWrite.quotes[0].quote.quoteId;
  const restart = restartFrom(afterCancellingWrite);
  assert.equal(await restart.service.restoreActiveQuotes(), 0);
  assert.deepEqual(restart.unlocked, [input.txid, revealInput.txid]);
  assert.deepEqual(restart.relocked, []);
  assert.deepEqual(
    restart.saved.map((snapshot) => snapshot.quotes.length),
    [0],
  );
  await assert.rejects(restart.service.submit({ quoteId: cancelledQuoteId }), { code: "QUOTE_EXPIRED" });
  const replacement = await restart.service.createQuote(request);
  assert.notEqual(replacement.quoteId, cancelledQuoteId);
  assert.equal(replacement.operation, "TRANSFER");
});

test("a restart after the cancelled tombstone or the cleanup write touches no wallet lock", async () => {
  const [, , afterTombstone, afterCleanup] = await journalAfterEachCancellationWrite();
  for (const journalOnDisk of [afterTombstone, afterCleanup]) {
    const restart = restartFrom(journalOnDisk);
    assert.equal(await restart.service.restoreActiveQuotes(), 0);
    assert.deepEqual(restart.unlocked, []);
    assert.deepEqual(restart.relocked, []);
    const replacement = await restart.service.createQuote(request);
    assert.equal(replacement.operation, "TRANSFER");
  }
});

test("a restart releases a cancelling row that has no carrier key", async () => {
  const [, afterCancellingWrite] = await journalAfterEachCancellationWrite();
  delete afterCancellingWrite.quotes[0].plan.carrierSecretKeyHex;
  const restart = restartFrom(afterCancellingWrite);
  assert.equal(await restart.service.restoreActiveQuotes(), 0);
  assert.deepEqual(restart.unlocked, [input.txid, revealInput.txid]);
  assert.deepEqual(restart.relocked, []);
});

// The active row as the journal holds it, expired while the node was down (its wall-clock expiry has passed).
async function expiredActiveJournal() {
  const [activeJournal] = await journalAfterEachCancellationWrite();
  activeJournal.quotes[0].quote.expiresAt = 0;
  return activeJournal;
}

test("a restart releases an active quote that expired while the node was down", async () => {
  const restart = restartFrom(await expiredActiveJournal());
  assert.equal(await restart.service.restoreActiveQuotes(), 0);
  assert.deepEqual(restart.unlocked, [input.txid, revealInput.txid]);
  assert.deepEqual(restart.relocked, []);
  assert.deepEqual(
    restart.saved.map((snapshot) => snapshot.quotes.length),
    [0],
  );
});

test("a restart releases an expired active quote that has no carrier key", async () => {
  const journalOnDisk = await expiredActiveJournal();
  delete journalOnDisk.quotes[0].plan.carrierSecretKeyHex;
  const restart = restartFrom(journalOnDisk);
  assert.equal(await restart.service.restoreActiveQuotes(), 0);
  assert.deepEqual(restart.unlocked, [input.txid, revealInput.txid]);
  assert.deepEqual(restart.relocked, []);
});

test("a restart stops, keeping the row, when an expired active quote cannot be released", async () => {
  const journalOnDisk = await expiredActiveJournal();
  const failed = restartFrom(journalOnDisk, {
    releaseInputs: async () => {
      throw new Error("wallet rpc unavailable");
    },
  });
  await assert.rejects(
    failed.service.restoreActiveQuotes(),
    /expired relay quote .+ could not release its inputs: wallet rpc unavailable/,
  );
  assert.deepEqual(failed.saved, []);
  const unreadable = structuredClone(journalOnDisk);
  unreadable.quotes[0].plan.reveal.inputs = [];
  await assert.rejects(
    restartFrom(unreadable).service.restoreActiveQuotes(),
    /expired relay quote .+ has unreadable funding inputs/,
  );
});

test("a restart keeps a cancelling row in the journal when its unlock fails", async () => {
  const [, afterCancellingWrite] = await journalAfterEachCancellationWrite();
  const failed = restartFrom(afterCancellingWrite, {
    releaseInputs: async () => {
      throw new Error("wallet rpc unavailable");
    },
  });
  await assert.rejects(
    failed.service.restoreActiveQuotes(),
    /cancelling relay quote .+ could not release its inputs: wallet rpc unavailable/,
  );
  // Startup stopped before any journal write, so the next start finds the same row and unlocks it.
  assert.deepEqual(failed.saved, []);
  const retried = restartFrom(afterCancellingWrite);
  assert.equal(await retried.service.restoreActiveQuotes(), 0);
  assert.deepEqual(retried.unlocked, [input.txid, revealInput.txid]);
});

test("a restart refuses a cancelling row whose funding inputs cannot be read", async () => {
  const [, afterCancellingWrite] = await journalAfterEachCancellationWrite();
  afterCancellingWrite.quotes[0].plan.commit.inputs = [];
  const restart = restartFrom(afterCancellingWrite);
  await assert.rejects(
    restart.service.restoreActiveQuotes(),
    /cancelling relay quote .+ has unreadable funding inputs/,
  );
  assert.deepEqual(restart.unlocked, []);
  assert.deepEqual(restart.saved, []);
});

test("an unreadable cancelling row stops startup before any other row is restored", async () => {
  const [beforeCancellingWrite, afterCancellingWrite] = await journalAfterEachCancellationWrite();
  const unreadableRow = structuredClone(afterCancellingWrite.quotes[0]);
  unreadableRow.plan.reveal.inputs = [];
  // The active row comes first in the file; it must still not be locked or registered when startup stops.
  const journalOnDisk = { ...afterCancellingWrite, quotes: [beforeCancellingWrite.quotes[0], unreadableRow] };
  const restart = restartFrom(journalOnDisk);
  await assert.rejects(
    restart.service.restoreActiveQuotes(),
    /cancelling relay quote .+ has unreadable funding inputs/,
  );
  assert.deepEqual(restart.relocked, []);
  assert.deepEqual(restart.unlocked, []);
  assert.deepEqual(restart.saved, []);
});

test("a restart finishes one interrupted cancellation and restores the other quotes", async () => {
  let journal;
  let planIndex = 0;
  let finishUnlock;
  const unlockGate = new Promise((resolve) => (finishUnlock = resolve));
  const distinctFunding = async ({ operation, outputs }) => {
    planIndex += 1;
    return {
      feeRateSatPerVb: "2",
      carrierSigningPubKeyHex,
      carrierSecretKey,
      commit: {
        inputs: [{ ...input, txid: planIndex.toString(16).padStart(2, "0").repeat(32) }],
        vsize: 100,
        feeSats: "200",
        changeOutput: { scriptHex: changeScriptHex, amountSats: "1000" },
      },
      reveal: {
        inputs: [{ ...revealInput, txid: (planIndex + 100).toString(16).padStart(2, "0").repeat(32) }],
        vsize: 200,
        feeSats: "400",
        outputs: [...outputs, { scriptHex: changeScriptHex, amountSats: "4360" }],
      },
      operation,
    };
  };
  const { service } = createService({
    saveQuoteJournal: async (value) => (journal = structuredClone(value)),
    createFundingQuote: distinctFunding,
    releaseInputs: async () => unlockGate,
  });
  const cancelled = await service.createQuote(request);
  // The node stops while the wallet unlock of the first quote is still in flight.
  const interruptedCancel = service.cancelQuote(cancelled.quoteId);
  const other = await service.createQuote({ ...request, nullifiers: ["201", "202"] });
  assert.deepEqual(
    journal.quotes.map((row) => [row.quote.quoteId, row.status]),
    [
      [cancelled.quoteId, "cancelling"],
      [other.quoteId, "active"],
    ],
  );

  const restart = restartFrom(journal, { createFundingQuote: distinctFunding });
  assert.equal(await restart.service.restoreActiveQuotes(), 1);
  // Plan 1 (the interrupted cancellation) is unlocked; only plan 2 is locked again.
  assert.deepEqual(restart.unlocked, ["01".repeat(32), "65".repeat(32)]);
  assert.deepEqual(restart.relocked, ["02".repeat(32), "66".repeat(32)]);
  assert.deepEqual(
    restart.saved.map((snapshot) => snapshot.quotes.map((row) => [row.quote.quoteId, row.status])),
    [[[other.quoteId, "active"]]],
  );
  await assert.rejects(restart.service.createQuote({ ...request, nullifiers: ["201", "202"] }), {
    code: "NULLIFIER_ALREADY_RESERVED",
  });

  finishUnlock();
  assert.deepEqual(await interruptedCancel, { cancelled: true });
});

// Two quotes with distinct funding inputs, as the journal holds them after both were created.
async function twoRowJournal() {
  let journal;
  let planIndex = 0;
  const { service } = createService({
    saveQuoteJournal: async (value) => (journal = structuredClone(value)),
    createFundingQuote: async ({ operation, outputs }) => {
      planIndex += 1;
      return {
        feeRateSatPerVb: "2",
        carrierSigningPubKeyHex,
        carrierSecretKey,
        commit: {
          inputs: [{ ...input, txid: planIndex.toString(16).padStart(2, "0").repeat(32) }],
          vsize: 100,
          feeSats: "200",
          changeOutput: { scriptHex: changeScriptHex, amountSats: "1000" },
        },
        reveal: {
          inputs: [{ ...revealInput, txid: (planIndex + 100).toString(16).padStart(2, "0").repeat(32) }],
          vsize: 200,
          feeSats: "400",
          outputs: [...outputs, { scriptHex: changeScriptHex, amountSats: "4360" }],
        },
        operation,
      };
    },
  });
  await service.createQuote(request, "connection-a");
  await service.createQuote({ ...request, nullifiers: ["103", "104"] }, "connection-b");
  return JSON.parse(JSON.stringify(journal));
}

function asCommitting(row, commitTxid) {
  Object.assign(row, { status: "committing", commitTxid, commitRawTransactionHex: "00", commitHeight: 10 });
}

test("a startup that stops midway leaves the journal on disk untouched: no restored row is written early", async () => {
  await test("a recovered commit is not saved before a later committed row is restored", async () => {
    const journalOnDisk = await twoRowJournal();
    asCommitting(journalOnDisk.quotes[0], "aa".repeat(32));
    Object.assign(journalOnDisk.quotes[1], { status: "committed", commitTxid: "bb".repeat(32), commitHeight: 10 });
    let restores = 0;
    const restart = restartFrom(journalOnDisk, {
      getCommitStatus: async () => "mempool",
      restoreInputs: async () => {
        restores += 1;
        if (restores === 2) throw new Error("bitcoind connection refused");
      },
    });
    await assert.rejects(restart.service.restoreActiveQuotes(), /bitcoind connection refused/);
    assert.deepEqual(restart.saved, []);
  });

  await test("a later expired row whose unlock fails is not dropped by an earlier row's save", async () => {
    const journalOnDisk = await twoRowJournal();
    asCommitting(journalOnDisk.quotes[0], "aa".repeat(32));
    journalOnDisk.quotes[1].quote.expiresAt = 0;
    const restart = restartFrom(journalOnDisk, {
      getCommitStatus: async () => "mempool",
      releaseInputs: async () => {
        throw new Error("wallet rpc unavailable");
      },
    });
    await assert.rejects(restart.service.restoreActiveQuotes(), /expired relay quote .+ could not release its inputs/);
    assert.deepEqual(restart.saved, []);
  });

  await test("a restored quote that expires during the restore writes nothing until the restore is done", async () => {
    const journalOnDisk = await twoRowJournal();
    // One millisecond of life left when the restore starts (the service clock reads 1000).
    journalOnDisk.quotes[0].quote.expiresAt = 1_001;
    let restores = 0;
    const restart = restartFrom(journalOnDisk, {
      restoreInputs: async () => {
        restores += 1;
        if (restores === 2) {
          await new Promise((resolve) => setTimeout(resolve, 30));
          throw new Error("bitcoind connection refused");
        }
      },
    });
    await assert.rejects(restart.service.restoreActiveQuotes(), /bitcoind connection refused/);
    assert.deepEqual(restart.saved, []);
  });
});

test("a complete startup writes the journal once, with every restored row", async () => {
  const journalOnDisk = await twoRowJournal();
  asCommitting(journalOnDisk.quotes[0], "aa".repeat(32));
  const restart = restartFrom(journalOnDisk, { getCommitStatus: async () => "mempool" });
  assert.equal(await restart.service.restoreActiveQuotes(), 2);
  assert.deepEqual(
    restart.saved.map((snapshot) => snapshot.quotes.map((row) => row.status)),
    [["committed", "active"]],
  );
});

test("a journal row that is not an object stops startup with a journal error", async () => {
  const { service } = createService({
    loadQuoteJournal: async () => ({ version: 1, quotes: [null], pendingNullifiers: [], advanceLedger: [] }),
  });
  await assert.rejects(service.restoreActiveQuotes(), /relay quote journal has a row that is not an object/);
});

test("an expired quote is unlocked before its journal row is dropped", async () => {
  const events = [];
  const { service, setNow } = createService({
    saveQuoteJournal: async (value) => {
      events.push(`save [${value.quotes.map((row) => row.status).join(",")}]`);
    },
    releaseInputs: async () => {
      events.push("unlock");
    },
  });
  await service.createQuote(request);
  setNow(1_000_000);
  // The next quote request expires the first quote, then quotes the same nullifiers again.
  const replacement = await service.createQuote(request);
  assert.equal(replacement.operation, "TRANSFER");
  assert.deepEqual(events, [
    "save [active]",
    "save [cancelling]",
    "unlock",
    "save [cancelled]",
    "save []",
    "save [active]",
  ]);
});

test("an expiry whose journal write fails keeps the quote reserved and locked, without rejecting", async () => {
  let saves = 0;
  let unlocks = 0;
  const { service, setNow } = createService({
    saveQuoteJournal: async () => {
      saves += 1;
      // Writes: 1 quote created, 2 the "cancelling" write of the expiry (fails).
      if (saves === 2) throw new Error("EIO: journal unavailable");
    },
    releaseInputs: async () => {
      unlocks += 1;
    },
  });
  const expired = await service.createQuote(request);
  setNow(1_000_000);
  // The failed release is reported on stderr, not thrown; the request then fails on the still-reserved nullifier.
  await assert.rejects(service.createQuote(request), { code: "NULLIFIER_ALREADY_RESERVED" });
  assert.equal(unlocks, 0);
  await assert.rejects(service.submit({ quoteId: expired.quoteId }), { code: "QUOTE_EXPIRED" });

  // The retry (the node's timer, or a wallet's cancel) completes the release once the journal is writable.
  assert.deepEqual(await service.cancelQuote(expired.quoteId), { cancelled: true });
  assert.equal(unlocks, 1);
  assert.equal(service.activeQuoteCount(), 0);
});

test("a release that keeps failing is retried after 30 s, then at doubling intervals up to 8 minutes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let attempts = 0;
  let journalWorks = true;
  const { service } = createService({
    saveQuoteJournal: async () => {
      if (journalWorks) return;
      attempts += 1;
      throw new Error("EIO: journal unavailable");
    },
  });
  const quote = await service.createQuote(request);
  journalWorks = false;
  await assert.rejects(service.cancelQuote(quote.quoteId), /EIO/);
  assert.equal(attempts, 1);

  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const waitsInSeconds = [30, 60, 120, 240, 480, 480];
  for (const [index, seconds] of waitsInSeconds.entries()) {
    t.mock.timers.tick(seconds * 1000 - 1);
    await settle();
    assert.equal(attempts, index + 1, `no retry before ${seconds} s`);
    t.mock.timers.tick(1);
    await settle();
    assert.equal(attempts, index + 2, `retry after ${seconds} s`);
  }
  assert.equal(RELAY_RELEASE_RETRY_MAX_MILLISECONDS, 480_000);

  // The wallet's own cancellation is not held back by the wait, and completes once the journal works again.
  journalWorks = true;
  assert.deepEqual(await service.cancelQuote(quote.quoteId), { cancelled: true });
  assert.equal(service.activeQuoteCount(), 0);
});

test("a quote whose first journal write fails unlocks the inputs it locked", async () => {
  const released = [];
  const { service } = createService({
    saveQuoteJournal: async () => {
      throw new Error("ENOSPC: no space left on device");
    },
    releaseInputs: recordReleasedOutpoints(released),
  });
  await assert.rejects(service.createQuote(request), /ENOSPC/);
  assert.deepEqual(released, [[`${input.txid}:${input.vout}`, `${revealInput.txid}:${revealInput.vout}`]]);
  assert.equal(service.activeQuoteCount(), 0);
});

test("a failed unlock of a quote that was never kept is retried on the next poll", async () => {
  const released = [];
  let unlockFailures = 1;
  const { service } = createService({
    saveQuoteJournal: async () => {
      if (released.length === 0 && unlockFailures === 1) throw new Error("ENOSPC: no space left on device");
    },
    releaseInputs: async (plan) => {
      if (unlockFailures > 0) {
        unlockFailures -= 1;
        throw new Error("bitcoind unreachable");
      }
      await recordReleasedOutpoints(released)(plan);
    },
  });
  // The wallet is told why the quote failed, not that the unlock after it failed as well.
  await assert.rejects(service.createQuote(request), /ENOSPC/);
  assert.deepEqual(released, []);

  await service.reconcileMempoolReservations();
  assert.deepEqual(released, [[`${input.txid}:${input.vout}`, `${revealInput.txid}:${revealInput.vout}`]]);
  await service.reconcileMempoolReservations();
  assert.equal(released.length, 1);
});

test("a height failure leaves no reservation, and a later quote takes over an input whose unlock failed", async () => {
  const released = [];
  let heightFailures = 1;
  let unlockFailures = 1;
  const { service } = createService({
    getHeight: () => {
      if (heightFailures > 0) {
        heightFailures -= 1;
        throw new Error("height unavailable");
      }
      return 10;
    },
    releaseInputs: async (plan) => {
      if (unlockFailures > 0) {
        unlockFailures -= 1;
        throw new Error("unlock answer lost");
      }
      await recordReleasedOutpoints(released)(plan);
    },
  });
  await assert.rejects(service.createQuote(request), /height unavailable/);

  // The lost unlock had worked: the wallet offers the same inputs again and the new quote owns their locks.
  const quote = await service.createQuote({ ...request, nullifiers: ["401", "402"] });
  assert.equal(quote.commit.inputs[0].txid, input.txid);
  await service.reconcileMempoolReservations();
  assert.deepEqual(released, []);
  assert.equal(service.activeQuoteCount(), 1);
});

test("an input whose unlock failed is still released while a cancelled quote keeps its reservation", async () => {
  const released = [];
  let saves = 0;
  let unlockFails = false;
  const { service } = createService({
    // Writes: 1 quote created, 2 "cancelling", 3 "cancelled" tombstone (fails after the unlock), later ones succeed.
    saveQuoteJournal: async () => {
      saves += 1;
      if (saves === 3) throw new Error("tombstone journal unavailable");
    },
    releaseInputs: async (plan) => {
      if (unlockFails) throw new Error("bitcoind unreachable");
      await recordReleasedOutpoints(released)(plan);
    },
    createFundingQuote: fundingThatReusesTheCommitInput(),
  });
  const cancelled = await service.createQuote(request, "connection-a");
  await assert.rejects(service.cancelQuote(cancelled.quoteId), /tombstone journal unavailable/);
  released.length = 0;

  // The wallet offers the cancelled quote's commit input again; the new quote conflicts and its unlock fails.
  unlockFails = true;
  await assert.rejects(service.createQuote({ ...request, nullifiers: ["401", "402"] }, "connection-b"), {
    code: "UTXO_ALREADY_RESERVED",
  });
  unlockFails = false;
  await service.reconcileMempoolReservations();
  assert.deepEqual(released, [[`${input.txid}:${input.vout}`, `${freshRevealInput.txid}:${freshRevealInput.vout}`]]);
});

test("cancel refuses a quote once submit has claimed it", async () => {
  let finishValidation;
  const validationGate = new Promise((resolve) => (finishValidation = resolve));
  const { service } = createService({
    validateDraft: async ({ quote }) => {
      await validationGate;
      return { valid: true, payload: { nullifiers: quote.nullifiers } };
    },
  });
  const quote = await service.createQuote(request);
  const submission = service.submit({
    quoteId: quote.quoteId,
    operation: "TRANSFER",
    outputs: quote.reveal.outputs,
    creditsSpent: quote.requiredVouchers,
    payload: { relayNodePayoutScriptHex: payoutScriptHex, creditsSpent: quote.requiredVouchers },
  });
  await assert.rejects(service.cancelQuote(quote.quoteId), { code: "QUOTE_NOT_CANCELLABLE" });
  finishValidation();
  await submission;
  await assert.rejects(service.cancelQuote(quote.quoteId), { code: "QUOTE_NOT_CANCELLABLE" });
});

test("startup restores active quote inputs and nullifier reservations", async () => {
  let journal;
  let restoreCount = 0;
  const first = createService({ saveQuoteJournal: async (value) => (journal = value) });
  await first.service.createQuote(request);
  const restarted = createService({
    loadQuoteJournal: async () => journal,
    restoreInputs: async (plan) => {
      restoreCount += plan.inputKeys.length;
    },
  });
  assert.equal(await restarted.service.restoreActiveQuotes(), 1);
  assert.equal(restoreCount, 2);
  await assert.rejects(restarted.service.createQuote(request), { code: "NULLIFIER_ALREADY_RESERVED" });
});

test("real journal file restores active quote reservations and preserves advance ledger", async () => {
  const directory = await mkdtemp(join(tmpdir(), "relay-journal-test-"));
  const journal = createRelayQuoteJournal(join(directory, "quotes.json"));
  let planIndex = 0;
  const first = createService({
    loadQuoteJournal: journal.load,
    saveQuoteJournal: journal.save,
    createFundingQuote: async ({ operation, outputs }) => {
      planIndex += 1;
      return {
        feeRateSatPerVb: "2",
        carrierSigningPubKeyHex,
        carrierSecretKey,
        commit: {
          inputs: [{ ...input, txid: planIndex.toString(16).padStart(2, "0").repeat(32) }],
          vsize: 100,
          feeSats: "200",
          changeOutput: { scriptHex: changeScriptHex, amountSats: "1000" },
        },
        reveal: {
          inputs: [{ ...revealInput, txid: (planIndex + 100).toString(16).padStart(2, "0").repeat(32) }],
          vsize: 200,
          feeSats: "400",
          outputs: [...outputs, { scriptHex: changeScriptHex, amountSats: "4360" }],
        },
        operation,
      };
    },
  });
  try {
    const quote = await first.service.createQuote(request, "198.51.100.7");
    const submittedQuote = await first.service.createQuote({ ...request, nullifiers: ["201"] }, "198.51.100.7");
    await first.service.submit({
      quoteId: submittedQuote.quoteId,
      operation: "TRANSFER",
      outputs: submittedQuote.reveal.outputs,
      creditsSpent: submittedQuote.requiredVouchers,
      payload: { relayNodePayoutScriptHex: payoutScriptHex, creditsSpent: submittedQuote.requiredVouchers },
    });
    const persisted = await journal.load();
    assert.equal(persisted.quotes[0].quote.quoteId, quote.quoteId);
    assert.equal(persisted.pendingNullifiers[0].nullifier, "201");
    assert.equal(persisted.advanceLedger[0].advanceSats, "840");

    const restored = createService({ loadQuoteJournal: journal.load, saveQuoteJournal: journal.save });
    assert.equal(await restored.service.restoreActiveQuotes(), 1);
    await assert.rejects(restored.service.createQuote(request, "198.51.100.7"), {
      code: "NULLIFIER_ALREADY_RESERVED",
    });
    await assert.rejects(restored.service.createQuote({ ...request, nullifiers: ["201"] }, "198.51.100.7"), {
      code: "NULLIFIER_ALREADY_RESERVED",
    });
    const restoredJournal = await journal.load();
    assert.equal(restoredJournal.advanceLedger[0].advanceSats, "840");
    assert.equal(restoredJournal.quotes.length, 1);
    assert.equal(restoredJournal.pendingNullifiers[0].nullifier, "201");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("commit broadcast keeps quote reserved and reveal can be retried", async () => {
  let attempt = 0;
  const { service } = createService({
    signAndBroadcast: async ({ onCommitBroadcast, revealOnly = false }) => {
      attempt += 1;
      if (!revealOnly) await onCommitBroadcast("44".repeat(32));
      if (attempt === 1) throw new Error("reveal broadcast failed");
      return { commitTxid: "44".repeat(32), revealTxid: "55".repeat(32) };
    },
  });
  const quote = await service.createQuote(request, "connection-a");
  const draft = {
    quoteId: quote.quoteId,
    operation: "TRANSFER",
    outputs: quote.reveal.outputs,
    creditsSpent: quote.requiredVouchers,
    payload: { relayNodePayoutScriptHex: payoutScriptHex, creditsSpent: quote.requiredVouchers },
  };
  await assert.rejects(service.submit(draft), /reveal broadcast failed/);
  await assert.rejects(service.createQuote({ ...request, nullifiers: ["301"] }), { code: "UTXO_ALREADY_RESERVED" });
  const result = await service.retryReveal(quote.quoteId);
  assert.equal(result.revealTxid, "55".repeat(32));
  assert.equal(service.activeQuoteCount(), 0);
});

test("restart preserves committed reveal retry and expiry releases only unspent inputs", async (t) => {
  await t.test("committed quote can retry after restart", async () => {
    let journal;
    let releaseCalls = 0;
    const first = createService({
      loadQuoteJournal: async () => journal ?? { version: 1, quotes: [], pendingNullifiers: [], advanceLedger: [] },
      saveQuoteJournal: async (value) => (journal = value),
      releaseInputs: async () => (releaseCalls += 1),
      signAndBroadcast: async ({ onCommitBroadcast }) => {
        await onCommitBroadcast("44".repeat(32));
        throw new Error("reveal unavailable");
      },
    });
    const quote = await first.service.createQuote(request);
    await assert.rejects(
      first.service.submit({
        quoteId: quote.quoteId,
        operation: "TRANSFER",
        outputs: quote.reveal.outputs,
        creditsSpent: quote.requiredVouchers,
        payload: { relayNodePayoutScriptHex: payoutScriptHex, creditsSpent: quote.requiredVouchers },
      }),
      /reveal unavailable/,
    );
    const restarted = createService({
      loadQuoteJournal: async () => journal,
      saveQuoteJournal: async (value) => (journal = value),
      releaseInputs: async () => (releaseCalls += 1),
      signAndBroadcast: async ({ revealOnly }) => {
        assert.equal(revealOnly, true);
        return { commitTxid: "44".repeat(32), revealTxid: "55".repeat(32) };
      },
    });
    assert.equal(await restarted.service.restoreActiveQuotes(), 1);
    assert.equal((await restarted.service.retryReveal(quote.quoteId)).revealTxid, "55".repeat(32));
    assert.equal(releaseCalls, 0);
  });

  await t.test("expired journal quote releases its inputs during startup", async () => {
    let journal;
    let releases = 0;
    const first = createService({
      loadQuoteJournal: async () => journal ?? { version: 1, quotes: [], pendingNullifiers: [], advanceLedger: [] },
      saveQuoteJournal: async (value) => (journal = value),
    });
    await first.service.createQuote(request);
    const restarted = createService({
      loadQuoteJournal: async () => journal,
      saveQuoteJournal: async (value) => (journal = value),
      now: () => 200_000,
      releaseInputs: async (plan) => {
        releases += plan.inputKeys.length;
      },
    });
    assert.equal(await restarted.service.restoreActiveQuotes(), 0);
    assert.equal(releases, 2);
  });
});

test("per-client quote limit is two even when node-wide capacity remains", async () => {
  let fundingIndex = 0;
  const { service } = createService({
    createFundingQuote: async ({ operation, outputs }) => {
      fundingIndex += 1;
      return {
        feeRateSatPerVb: "2",
        carrierSigningPubKeyHex,
        carrierSecretKey,
        commit: {
          inputs: [{ ...input, txid: fundingIndex.toString(16).padStart(2, "0").repeat(32) }],
          vsize: 100,
          feeSats: "200",
          changeOutput: { scriptHex: changeScriptHex, amountSats: "1000" },
        },
        reveal: {
          inputs: [{ ...revealInput, txid: (fundingIndex + 200).toString(16).padStart(2, "0").repeat(32) }],
          vsize: 200,
          feeSats: "400",
          outputs: [...outputs, { scriptHex: changeScriptHex, amountSats: "4360" }],
        },
        operation,
      };
    },
  });
  await service.createQuote({ ...request, nullifiers: ["401"] }, "203.0.113.9");
  await service.createQuote({ ...request, nullifiers: ["402"] }, "203.0.113.9");
  await assert.rejects(service.createQuote({ ...request, nullifiers: ["403"] }, "203.0.113.9"), {
    code: "QUOTE_LIMIT",
  });
});

for (const [title, knownTxids, expectedPending] of [
  ["mempool nullifier reservation is released when neither the commit nor the reveal is known", [], 0],
  ["mempool nullifier reservation is kept while the commit is known and the reveal is not", ["commit"], 2],
  ["mempool nullifier reservation is kept while the reveal is known (mempool or confirmed)", ["reveal"], 2],
]) {
  test(title, async () => {
    let journal;
    const broadcast = {};
    const { service } = createService({
      loadQuoteJournal: async () => journal ?? { version: 1, quotes: [], pendingNullifiers: [], advanceLedger: [] },
      saveQuoteJournal: async (value) => (journal = value),
      isTransactionKnown: async (txid) =>
        knownTxids.some((phase) => broadcast[phase] !== undefined && broadcast[phase] === txid),
      isNullifierSpent: async () => false,
    });
    const quote = await service.createQuote(request, "203.0.113.9");
    const result = await service.submit({
      quoteId: quote.quoteId,
      operation: "TRANSFER",
      outputs: quote.reveal.outputs,
      creditsSpent: quote.requiredVouchers,
      payload: { relayNodePayoutScriptHex: payoutScriptHex, creditsSpent: quote.requiredVouchers },
    });
    broadcast.commit = result.commitTxid;
    broadcast.reveal = result.revealTxid;
    await assert.rejects(service.createQuote(request), { code: "NULLIFIER_ALREADY_RESERVED" });
    await service.reconcileMempoolReservations();
    assert.equal(journal.pendingNullifiers.length, expectedPending);
    // The client's connection key is memory-only: neither the quote nor the journal carries it.
    assert.equal("clientKey" in quote, false);
    assert.equal(JSON.stringify(journal).includes("203.0.113.9"), false);
  });
}

test("overlapping journal saves finish with the newest snapshot", async () => {
  const writes = [];
  let releaseFirst;
  const firstWriteGate = new Promise((resolve) => (releaseFirst = resolve));
  let fundingIndex = 0;
  const { service } = createService({
    createFundingQuote: async ({ operation, outputs }) => {
      fundingIndex += 1;
      const txidFor = (offset) => (fundingIndex + offset).toString(16).padStart(2, "0").repeat(32);
      return {
        feeRateSatPerVb: "2",
        carrierSigningPubKeyHex,
        carrierSecretKey,
        commit: {
          inputs: [{ ...input, txid: txidFor(0) }],
          vsize: 100,
          feeSats: "200",
          changeOutput: { scriptHex: changeScriptHex, amountSats: "1000" },
        },
        reveal: {
          inputs: [{ ...revealInput, txid: txidFor(100) }],
          vsize: 200,
          feeSats: "400",
          outputs: [...outputs, { scriptHex: changeScriptHex, amountSats: "4360" }],
        },
        operation,
      };
    },
    saveQuoteJournal: async (value) => {
      if (writes.length === 0) {
        writes.push("first-started");
        await firstWriteGate;
      }
      writes.push(value.quotes.length);
    },
  });
  const first = service.createQuote(request, "connection-a");
  const second = service.createQuote({ ...request, nullifiers: ["777"] }, "connection-b");
  releaseFirst();
  await Promise.all([first, second]);
  assert.equal(writes.at(-1), 2);
});

test("relay quote releases wallet locks when its funding plan fails validation", async () => {
  let released = 0;
  const { service } = createService({
    createFundingQuote: async () => ({ commit: { inputs: [input] }, reveal: { inputs: [revealInput] } }),
    releaseInputs: async () => {
      released += 1;
    },
  });

  await assert.rejects(service.createQuote(request, "connection-a"), { code: "INVALID_QUOTE" });
  assert.equal(released, 1);
});

test("relay submit signs and broadcasts a valid full-private draft", async () => {
  let releasedInputs = 0;
  let journal;
  const { service, submitted } = createService({
    releaseInputs: async () => (releasedInputs += 1),
    saveQuoteJournal: async (value) => (journal = structuredClone(value)),
    getRevealOutcome: async () => ({ height: 10, accepted: true, creditedVouchers: "1" }),
  });
  const quote = await service.createQuote(request, "connection-a");
  const result = await service.submit(
    {
      quoteId: quote.quoteId,
      operation: "TRANSFER",
      outputs: quote.reveal.outputs,
      creditsSpent: requiredVouchers(300, 2).toString(),
      payload: { relayNodePayoutScriptHex: payoutScriptHex, creditsSpent: quote.requiredVouchers },
    },
    "connection-a",
  );

  assert.deepEqual(result, { commitTxid: "44".repeat(32), revealTxid: "55".repeat(32) });
  assert.equal(submitted.length, 1);
  assert.equal(releasedInputs, 0);
  assert.deepEqual(journal.advanceLedger, [
    {
      quoteId: quote.quoteId,
      revealTxid: result.revealTxid,
      advanceSats: "840",
      expectedVouchers: quote.requiredVouchers,
      commitTxid: result.commitTxid,
      commitFeeSats: "200",
      nullifiers: quote.nullifiers,
    },
  ]);
  // One confirmation: the advance is credited, and its row stays until a reorg can no longer change that.
  await service.reconcileAdvanceLedger();
  assert.equal(journal.advanceLedger[0].observed, "credited");
  assert.equal(service.lossGuardStatus().exposureSats, 0n);
});

test("relay quote rejects a two-phase advance above the 50,000-sat operational cap", async () => {
  let released = 0;
  const { service } = createService({
    releaseInputs: async () => {
      released += 1;
    },
    createFundingQuote: async ({ outputs }) => ({
      feeRateSatPerVb: "2",
      carrierSigningPubKeyHex,
      carrierSecretKey,
      commit: {
        inputs: [input],
        vsize: 13_000,
        feeSats: "26000",
        changeOutput: { scriptHex: changeScriptHex, amountSats: "1000" },
      },
      reveal: {
        inputs: [revealInput],
        vsize: 13_000,
        feeSats: "26000",
        outputs: [...outputs, { scriptHex: changeScriptHex, amountSats: "4360" }],
      },
    }),
  });
  await assert.rejects(service.createQuote(request), { code: "RELAY_ADVANCE_LIMIT" });
  assert.equal(released, 1);
});

test("relay submit atomically claims a quote while proof validation is pending", async () => {
  let beginValidation;
  let finishValidation;
  const validationStarted = new Promise((resolve) => (beginValidation = resolve));
  const validationGate = new Promise((resolve) => (finishValidation = resolve));
  const { service } = createService({
    validateDraft: async () => {
      beginValidation();
      await validationGate;
      return { valid: true, payload: { nullifiers: ["101", "102"] } };
    },
  });
  const quote = await service.createQuote(request);
  const draft = {
    quoteId: quote.quoteId,
    operation: "TRANSFER",
    outputs: quote.reveal.outputs,
    creditsSpent: quote.requiredVouchers,
    payload: { relayNodePayoutScriptHex: payoutScriptHex, creditsSpent: quote.requiredVouchers },
  };
  const first = service.submit(draft);
  await validationStarted;
  await assert.rejects(service.submit(draft), { code: "QUOTE_IN_PROGRESS" });
  finishValidation();
  await first;
});

test("relay quote limit reserves slots before asynchronous funding selection", async () => {
  let fundingCount = 0;
  let releaseFunding;
  const gate = new Promise((resolve) => (releaseFunding = resolve));
  const { service } = createService({
    createFundingQuote: async ({ operation, outputs }) => {
      fundingCount += 1;
      const planIndex = fundingCount;
      await gate;
      return {
        feeRateSatPerVb: "2",
        carrierSigningPubKeyHex,
        carrierSecretKey,
        commit: {
          inputs: [{ ...input, txid: planIndex.toString(16).padStart(2, "0").repeat(32) }],
          vsize: 100,
          feeSats: "200",
          changeOutput: { scriptHex: changeScriptHex, amountSats: "1000" },
        },
        reveal: {
          inputs: [{ ...revealInput, txid: (planIndex + 100).toString(16).padStart(2, "0").repeat(32) }],
          vsize: 200,
          feeSats: "400",
          outputs: [...outputs, { scriptHex: changeScriptHex, amountSats: "4360" }],
        },
        operation,
      };
    },
  });
  const requests = Array.from({ length: 50 }, (_, index) =>
    service.createQuote({ ...request, nullifiers: [String(1000 + index)] }, `connection-${index}`),
  );
  const settledRequests = Promise.allSettled(requests);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fundingCount, 20);
  releaseFunding();
  const results = await settledRequests;
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 20);
  assert.equal(
    results.filter((result) => result.status === "rejected" && result.reason.code === "QUOTE_LIMIT").length,
    30,
  );
});

test("full-private LIST quote charges two-phase fees and node-funded anchor principal", () => {
  assert.equal(requiredFullPrivateListVouchers(300, 2, 2), 1n);
});

test("node validates and broadcasts a full-private LIST quote with zero user BTC inputs", async () => {
  const anchor = { scriptHex: `5120${"44".repeat(32)}`, amountSats: ANCHOR_REFUND_SATS_PER_SHARE.toString() };
  const { service, submitted } = createService({
    createFundingQuote: async ({ outputs }) => ({
      feeRateSatPerVb: "2",
      carrierSigningPubKeyHex,
      carrierSecretKey,
      commit: {
        inputs: [input],
        vsize: 100,
        feeSats: "200",
        changeOutput: { scriptHex: changeScriptHex, amountSats: "1000" },
      },
      reveal: {
        inputs: [revealInput],
        vsize: 200,
        feeSats: "400",
        outputs: [...outputs, { scriptHex: changeScriptHex, amountSats: "4030" }],
      },
    }),
  });
  const quote = await service.createQuote(
    {
      operation: "LIST",
      outputs: [listMarker, anchor],
      lotCount: 1,
      estimatedCommitVsize: 100,
      estimatedRevealVsize: 200,
      nullifiers: ["201"],
    },
    "connection-list",
  );
  const result = await service.submit(
    {
      quoteId: quote.quoteId,
      operation: "LIST",
      outputs: quote.reveal.outputs,
      creditsSpent: quote.requiredVouchers,
      payload: { relayNodePayoutScriptHex: payoutScriptHex, creditsSpent: quote.requiredVouchers },
    },
    "connection-list",
  );

  assert.deepEqual(result, { commitTxid: "44".repeat(32), revealTxid: "55".repeat(32) });
  assert.equal(submitted.length, 1);
  assert.equal(quote.requiredVouchers, requiredFullPrivateListVouchers(300, 2, 1).toString());
});

test("relay submit rejects a LIST that names this node only in the removed nodePayoutScriptHex field", async () => {
  const anchor = { scriptHex: `5120${"44".repeat(32)}`, amountSats: ANCHOR_REFUND_SATS_PER_SHARE.toString() };
  const { service, submitted } = createService({
    createFundingQuote: async ({ outputs }) => ({
      feeRateSatPerVb: "2",
      carrierSigningPubKeyHex,
      carrierSecretKey,
      commit: {
        inputs: [input],
        vsize: 100,
        feeSats: "200",
        changeOutput: { scriptHex: changeScriptHex, amountSats: "1000" },
      },
      reveal: {
        inputs: [revealInput],
        vsize: 200,
        feeSats: "400",
        outputs: [...outputs, { scriptHex: changeScriptHex, amountSats: "4030" }],
      },
    }),
  });
  const quote = await service.createQuote(
    {
      operation: "LIST",
      outputs: [listMarker, anchor],
      lotCount: 1,
      estimatedCommitVsize: 100,
      estimatedRevealVsize: 200,
      nullifiers: ["201"],
    },
    "connection-list-legacy",
  );
  assert.equal(quote.nodePayoutScriptHex, payoutScriptHex);
  await assert.rejects(
    service.submit(
      {
        quoteId: quote.quoteId,
        operation: "LIST",
        outputs: quote.reveal.outputs,
        creditsSpent: quote.requiredVouchers,
        payload: { nodePayoutScriptHex: payoutScriptHex, creditsSpent: quote.requiredVouchers },
      },
      "connection-list-legacy",
    ),
    { code: "PAYOUT_SCRIPT_MISMATCH", message: "draft payout script does not belong to this node" },
  );
  assert.equal(submitted.length, 0);
});

test("relay quote rejects a LIST anchor above its protocol amount", async () => {
  const { service } = createService();
  await assert.rejects(
    service.createQuote({
      operation: "LIST",
      outputs: [listMarker, { scriptHex: `5120${"44".repeat(32)}`, amountSats: "331" }],
      lotCount: 1,
      estimatedCommitVsize: 100,
      estimatedRevealVsize: 200,
      nullifiers: ["202"],
    }),
    { code: "UNSUPPORTED_RELAY_OUTPUTS" },
  );
});

test("wallet quote helpers bind node change and payout script before TRANSFER proof creation", () => {
  const quoteRequest = createPrivateRelayQuoteRequest({
    operation: "TRANSFER",
    outputs: [output],
    estimatedCommitVsize: 100,
    estimatedRevealVsize: 200,
    nullifiers: ["101", "102"],
  });
  const quote = {
    ...quoteRequest,
    quoteId: "quote-id",
    nodePayoutScriptHex: payoutScriptHex,
    feeRateSatPerVb: "2",
    requiredVouchers: "1",
    commit: {
      vsize: 100,
      feeSats: "200",
      inputs: [input],
      changeOutput: { scriptHex: changeScriptHex, amountSats: "1000" },
    },
    reveal: {
      vsize: 200,
      feeSats: "400",
      inputs: [revealInput],
      outputs: [output, { scriptHex: changeScriptHex, amountSats: "4360" }],
    },
    totalVsize: 300,
    expiresAt: 121_000,
    expiresHeight: 11,
  };
  const outputs = privateRelayOutputsForProof({ quote, baseOutputs: [output] });
  const envelopeHex = "010203";
  const ciphertextsHex = ["22".repeat(176), "33".repeat(176)];
  const hbody = computeHbody({
    outputs: outputs.map((row) => ({ valueSats: row.amountSats, script: Bytes.from(row.scriptHex, "hex") })),
    envelope: Bytes.from(envelopeHex, "hex"),
    noteCiphertext: Bytes.concat(ciphertextsHex.map((ciphertext) => Bytes.from(ciphertext, "hex"))),
    relayNodePayoutScriptHex: payoutScriptHex,
  });
  const payload = {
    type: "TRANSFER",
    version: 1,
    hbody: hbody.toString(),
    envelopeHex,
    ciphertextsHex,
    relayNodePayoutScriptHex: payoutScriptHex,
    creditsSpent: "1",
  };
  const draft = createPrivateRelaySubmitDraft({
    quote,
    payload,
    payloadHex: "aabb",
    outputs,
    creditsSpent: "1",
    commitVsize: 100,
    revealVsize: 200,
    nowMs: 100_000,
  });

  assert.deepEqual(quoteRequest.outputs, [output]);
  assert.equal(outputs[1].amountSats, "4360");
  assert.equal(draft.quoteId, "quote-id");
  assert.equal(draft.payload.relayNodePayoutScriptHex, payoutScriptHex);
  assert.equal(draft.creditsSpent, "1");
});

test("wallet rejects expired relay quotes and does not send client vsize estimates", () => {
  const quote = {
    quoteId: "quote-id",
    operation: "TRANSFER",
    nodePayoutScriptHex: payoutScriptHex,
    feeRateSatPerVb: "2",
    requiredVouchers: "1",
    commit: {
      vsize: 100,
      feeSats: "200",
      inputs: [input],
      changeOutput: { scriptHex: changeScriptHex, amountSats: "1000" },
    },
    reveal: {
      vsize: 200,
      feeSats: "400",
      inputs: [revealInput],
      outputs: [output, { scriptHex: changeScriptHex, amountSats: "4360" }],
    },
    totalVsize: 300,
    expiresAt: 100,
    expiresHeight: 11,
  };
  assert.throws(() => privateRelayOutputsForProof({ quote, baseOutputs: [output], nowMs: 100 }), /expired/);
  const quoteRequest = createPrivateRelayQuoteRequest({
    operation: "TRANSFER",
    outputs: [output],
    estimatedCommitVsize: 0,
    estimatedRevealVsize: 1,
    nullifiers: ["501"],
  });
  assert.equal("estimatedCommitVsize" in quoteRequest, false);
  assert.equal("estimatedRevealVsize" in quoteRequest, false);
});

test("the relay is refused on mainnet, by network name or by genesis block, and allowed on signet and regtest", () => {
  const mainnetGenesis = "000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f";
  const signetGenesis = "00000008819873e925422c1ff0f99f7cc9bbb232af63a077a480a3633bee1ef6";
  const regtestGenesis = "0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206";
  assert.equal(RELAY_MAINNET_BLOCKERS.filter((reason) => reason.includes("double relay")).length, 1);
  for (const [network, genesisHash] of [
    ["mainnet", null],
    ["mainnet", mainnetGenesis],
    ["mainnet", signetGenesis],
    ["signet", mainnetGenesis],
    ["regtest", mainnetGenesis],
  ]) {
    assert.throws(
      () => assertRelayAllowedOnNetwork(network, genesisHash),
      /ZSAT_RELAY_ENABLED is refused on mainnet: .*double relay/,
    );
  }
  for (const [network, genesisHash] of [
    ["signet", null],
    ["signet", signetGenesis],
    ["regtest", null],
    ["regtest", regtestGenesis],
  ]) {
    assert.doesNotThrow(() => assertRelayAllowedOnNetwork(network, genesisHash));
  }
});

test("previewFees gives the voucher count the node quote charges, quoted and as a pre-quote estimate", async () => {
  const { previewFees } = await import("../src/wallet-preview-browser.mjs");
  const anchor = { scriptHex: `5120${"44".repeat(32)}`, amountSats: ANCHOR_REFUND_SATS_PER_SHARE.toString() };
  const statusView = { config: { market: { anchor_refund_sats_per_share: 330 } }, market: { currentPrice: 120 } };
  const lots = [{ unitPriceSats: 120, valueAtomic: "100000000000000000" }];
  const cases = [
    { operation: "TRANSFER", request: { ...request, nullifiers: ["301"] } },
    {
      operation: "LIST",
      request: {
        operation: "LIST",
        outputs: [anchor, listMarker],
        lotCount: 1,
        estimatedCommitVsize: 100,
        estimatedRevealVsize: 200,
        nullifiers: ["302"],
      },
    },
  ];
  for (const { operation, request: quoteRequest } of cases) {
    const { service } = createService();
    const quote = await service.createQuote(quoteRequest, `preview-${operation}`);
    const common = {
      operation,
      feeRateSatVb: Number(quote.feeRateSatPerVb),
      estimatedVsize: quote.totalVsize,
      privacyMode: "full_private",
      availableCredits: 100,
      statusView,
      lots,
    };
    const quoted = previewFees({ ...common, relayQuote: quote });
    const estimated = previewFees(common);
    assert.equal(String(quoted.requiredVouchers), quote.requiredVouchers, operation);
    assert.equal(String(estimated.requiredVouchers), quote.requiredVouchers, operation);
    assert.equal(estimated.requiredVouchersEstimated, true);
    assert.equal(estimated.relayQuoteRequired, true);
  }
});

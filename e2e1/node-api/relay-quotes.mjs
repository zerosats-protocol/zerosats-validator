import { randomUUID } from "node:crypto";
import { schnorr } from "@noble/curves/secp256k1.js";
import { BITCOIN_MAINNET_GENESIS_HASH } from "./bitcoin-chain.mjs";
import {
  FULL_PRIVACY_LIST_ENABLED,
  MAX_LIST_LOTS,
  BN254_SCALAR_MODULUS,
  RELAY_QUOTE_DEFAULT_MAX_CONCURRENT,
  RELAY_QUOTE_RATE_LIMIT_PER_MINUTE,
  RELAY_QUOTE_TTL_MILLISECONDS,
  requiredFullPrivateListVouchers,
  requiredVouchers,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import {
  RELAY_ADVANCE_LEDGER_MAX_ENTRIES,
  RELAY_MAX_ADVANCE_SATS,
} from "../../packages/zsat-core/src/params/relay.mjs";
import { feeSatsForVsize } from "../../packages/zsat-core/src/rules/fee-rate.mjs";
import {
  isAllowedPayoutScriptHex,
  isStandardScriptHex,
} from "../../packages/zsat-core/src/encoding/script-validation.mjs";
import {
  normalizeRelayOutputs,
  relayPayoutScriptFor,
  validateProtocolRelayOutputs,
  relayAdvanceSats,
  relayError,
} from "../wallet-api/relay-rules.mjs";
import { createRelayLossGuard } from "./relay-loss-guard.mjs";

const OPERATIONS = new Set(["TRANSFER", "LIST"]);

function assertSafeVsize(value, label) {
  if (!Number.isSafeInteger(value) || value < 1 || value > 400_000) {
    throw relayError("INVALID_QUOTE", `${label} must be an integer from 1 to 400000`);
  }
}

function normalizeAmount(value, label) {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value)) {
    throw relayError("INVALID_QUOTE", `${label} must be a canonical satoshi integer`);
  }
  return BigInt(value);
}

function normalizeOutputs(outputs, label) {
  return normalizeRelayOutputs(outputs, label);
}

function normalizeInputs(inputs, label) {
  if (!Array.isArray(inputs) || inputs.length < 1 || inputs.length > 100) {
    throw relayError("INVALID_QUOTE", `${label} must contain 1 to 100 inputs`);
  }
  return inputs.map((input, index) => {
    if (!/^[0-9a-f]{64}$/.test(input?.txid) || !Number.isSafeInteger(input.vout) || input.vout < 0) {
      throw relayError("INVALID_QUOTE", `${label}[${index}] has an invalid outpoint`);
    }
    normalizeAmount(input.amountSats, `${label}[${index}].amountSats`);
    if (!isStandardScriptHex(input.scriptHex) || input.scriptHex !== input.scriptHex.toLowerCase()) {
      throw relayError("INVALID_QUOTE", `${label}[${index}] has a noncanonical witness script`);
    }
    return {
      txid: input.txid,
      vout: input.vout,
      amountSats: input.amountSats,
      scriptHex: input.scriptHex,
    };
  });
}

function outpointKey(input) {
  return `${input.txid}:${input.vout}`;
}

function normalizePlan(request, plan) {
  const commitInputs = normalizeInputs(plan?.commit?.inputs, "commit.inputs");
  const revealInputs = normalizeInputs(plan?.reveal?.inputs, "reveal.inputs");
  const commitVsize = plan.commit.vsize;
  const revealVsize = plan.reveal.vsize;
  assertSafeVsize(commitVsize, "commit.vsize");
  assertSafeVsize(revealVsize, "reveal.vsize");
  const feeRateSatPerVb = String(plan.feeRateSatPerVb);
  const commitFeeSats = normalizeAmount(plan.commit.feeSats, "commit.feeSats");
  const revealFeeSats = normalizeAmount(plan.reveal.feeSats, "reveal.feeSats");
  if (commitFeeSats !== feeSatsForVsize(feeRateSatPerVb, commitVsize)) {
    throw relayError("INVALID_QUOTE", "commit fee does not match the quoted rate and final vsize");
  }
  if (revealFeeSats !== feeSatsForVsize(feeRateSatPerVb, revealVsize)) {
    throw relayError("INVALID_QUOTE", "reveal fee does not match the quoted rate and final vsize");
  }
  const commitChangeOutput = normalizeOutputs([plan.commit.changeOutput], "commit.changeOutput")[0];
  const revealOutputs = normalizeOutputs(plan.reveal.outputs, "reveal.outputs");
  const requestedOutputs = normalizeOutputs(request.outputs, "outputs");
  if (JSON.stringify(revealOutputs.slice(0, requestedOutputs.length)) !== JSON.stringify(requestedOutputs)) {
    throw relayError("INVALID_QUOTE", "funding plan changed requested reveal outputs");
  }
  if (revealOutputs.length !== requestedOutputs.length + 1) {
    throw relayError("INVALID_QUOTE", "funding plan must add exactly one node change output");
  }
  const allInputs = [...commitInputs, ...revealInputs];
  const inputKeys = allInputs.map(outpointKey);
  if (new Set(inputKeys).size !== inputKeys.length) {
    throw relayError("INVALID_QUOTE", "commit and reveal inputs must use distinct outpoints");
  }
  if (new Set(inputKeys).size > 100) throw relayError("INVALID_QUOTE", "quote exceeds the input limit");
  const carrierSigningPubKeyHex = plan.carrierSigningPubKeyHex;
  if (!/^(?:[0-9a-f]{2}){32}$/.test(carrierSigningPubKeyHex ?? "")) {
    throw relayError("INVALID_QUOTE", "funding plan carrier signing key is invalid");
  }
  if (!(plan.carrierSecretKey instanceof Uint8Array) || plan.carrierSecretKey.length !== 32) {
    throw relayError("INVALID_QUOTE", "funding plan carrier signing secret is invalid");
  }
  if (Buffer.from(schnorr.getPublicKey(plan.carrierSecretKey)).toString("hex") !== carrierSigningPubKeyHex) {
    throw relayError("INVALID_QUOTE", "funding plan carrier public key does not match its secret");
  }
  return {
    commit: {
      inputs: commitInputs,
      vsize: commitVsize,
      feeSats: commitFeeSats.toString(),
      changeOutput: commitChangeOutput,
    },
    reveal: {
      inputs: revealInputs,
      vsize: revealVsize,
      feeSats: revealFeeSats.toString(),
      outputs: revealOutputs,
    },
    feeRateSatPerVb,
    carrierSigningPubKeyHex,
    carrierSecretKey: plan.carrierSecretKey,
    inputKeys,
  };
}

// Reasons the relay may not run on mainnet. Mainnet launches with the relay off: two nodes asked to relay one note can
// both pay while only one is credited, and that loss can be capped but not ruled out.
export const RELAY_MAINNET_BLOCKERS = Object.freeze([
  "one note relayed through two nodes costs one of them the advance (double relay)",
]);

// Six blocks bound an unrevealable commit's wallet lock without depending on wall time or mempool eviction policy.
export const RELAY_COMMITTED_TIMEOUT_BLOCKS = 6;
// RB4: a carrier is swept once the quote's nullifiers are spent, so the sweep never publishes a payload and proof
// someone could still complete; if they stay unspent, it is swept after one week of blocks anyway.
export const RELAY_CARRIER_SWEEP_DELAY_BLOCKS = 1_008;
// A broadcast reveal that is neither confirmed nor in the mempool can come back for as long as its inputs are unspent:
// bitcoind's wallet sends it again by itself, and so can anyone who kept it. It stays at risk until it no longer can.
// After RELAY_MISSING_REVEAL_BLOCKS (a bitcoind that just restarted gets that long) the node makes sure of that by
// spending an input of it, at once if the note was spent elsewhere, else after RELAY_CANCEL_REVEAL_BLOCKS: about a day,
// in which the reveal may still return and earn its vouchers.
export const RELAY_MISSING_REVEAL_BLOCKS = 6;
export const RELAY_CANCEL_REVEAL_BLOCKS = 144;
// An advance whose status could not be read for this many blocks is booked as lost in full until it can.
export const RELAY_UNREADABLE_STATUS_BLOCKS = 6;
// RB10: an expired entry whose commit never confirmed is deleted only after its inputs have been spent on chain (not
// just in the mempool) for this many blocks, so a reorg or eviction cannot bring the commit back without its key.
export const RELAY_DEAD_COMMIT_CONFIRMATIONS = 6;

// An advance's outcome (vouchers credited, lost, or never paid because its commit was double-spent) is final, and its
// ledger row is dropped, once the deciding block has this many confirmations; until then a reorg can still change it.
export const RELAY_ADVANCE_FINAL_CONFIRMATIONS = 6;

/**
 * While RELAY_MAINNET_BLOCKERS is not empty the relay runs only on signet or regtest, judged by both the configured
 * network and the connected chain's genesis block, so a mislabelled config cannot fund mainnet commits.
 */
export function assertRelayAllowedOnNetwork(network, genesisHash) {
  if (RELAY_MAINNET_BLOCKERS.length === 0) return;
  const onMainnetChain = String(genesisHash ?? "").toLowerCase() === BITCOIN_MAINNET_GENESIS_HASH;
  if (onMainnetChain || (network !== "signet" && network !== "regtest")) {
    throw new Error(
      `ZSAT_RELAY_ENABLED is refused on ${onMainnetChain ? "mainnet" : network}: ${RELAY_MAINNET_BLOCKERS.join("; ")}`,
    );
  }
}

// The longest wait between two attempts to release a quote whose unlock or journal write keeps failing.
export const RELAY_RELEASE_RETRY_MAX_MILLISECONDS = 16 * (RELAY_QUOTE_TTL_MILLISECONDS / 4);

export function createRelayQuoteService({
  enabled = false,
  ownPayoutScriptHex,
  getHeight,
  createFundingQuote,
  validateDraft,
  validateCurrentState,
  // (payloadHex) => { code, message } | null: the rule-version refusal for a reveal retried through the operator
  // endpoint (relay-rule-gate.mjs, Fable review round 2, N5).
  retryPayloadRefusal = null,
  loadQuoteJournal = async () => ({ version: 1, quotes: [], pendingNullifiers: [], advanceLedger: [] }),
  saveQuoteJournal = async () => {},
  restoreInputs = async () => {},
  recordAdvance = async () => {},
  signAndBroadcast,
  releaseInputs = async () => {},
  // True while bitcoind knows the transaction, in its mempool or confirmed; false once dropped or conflicted.
  isTransactionKnown = async () => true,
  getCommitStatus = async (txid) => ((await isTransactionKnown(txid)) ? "mempool" : "absent"),
  areCommitInputsUnspent = async () => true,
  // Whether every input is still unspent on chain, ignoring the mempool (gettxout without mempool).
  areInputsUnspentOnChain = async () => true,
  broadcastRawTransaction = async () => {
    throw relayError("RELAY_COMMIT_REPLAY_UNAVAILABLE", "commit replay is unavailable");
  },
  releaseCommitOutputs = async () => {},
  sweepCarrierOutput = async () => {
    throw relayError("RELAY_SWEEP_UNAVAILABLE", "carrier sweep is unavailable");
  },
  isNullifierSpent = async () => false,
  // Whether the chain counts ownPayoutScriptHex as a valid staked node's payout script (relay-own-payout.mjs).
  isOwnPayoutStaked = async () => true,
  // ({ nullifiers, fresh, ownRevealTxid, waitForTip }) => { code, message } | null: another transaction, confirmed or in
  // this node's mempool, that spends one of the nullifiers (relay-spend-guard.mjs). fresh: scan again, do not answer from
  // memory.
  findSpendConflict = async () => null,
  // (revealTxid) => what chain replay made of a confirmed reveal, { height, accepted, creditedVouchers, reason }, or
  // null when no replayed block holds it (relay-voucher-index.mjs).
  getRevealOutcome = async () => null,
  // (txid) => { confirmations, height } as bitcoind's wallet counts them: confirmations are negative when a confirmed
  // transaction conflicts with it, height is the confirming block's.
  getConfirmation = async () => ({ confirmations: 0, height: null }),
  // ({ revealTxid, commitTxid }) => { status, height, feeSats } of the commit under a reveal (relay-wallet.mjs);
  // commitTxid is undefined in ledger rows an older release wrote.
  getCommitPayment = async ({ commitTxid }) => ({
    status: commitTxid ? await getCommitStatus(commitTxid) : "unknown",
    height: null,
    feeSats: null,
  }),
  // ({ revealTxid }) => { txid, feeSats } of a transaction, now broadcast, that spends an input of that absent reveal so
  // that it can never confirm; null while that is not possible or already under way (relay-wallet.mjs).
  cancelReveal = async () => null,
  maxOutstandingSats,
  lossBudgetSats,
  logAlert,
  now = Date.now,
  maxQuotes = RELAY_QUOTE_DEFAULT_MAX_CONCURRENT,
  requestsPerMinute = RELAY_QUOTE_RATE_LIMIT_PER_MINUTE,
} = {}) {
  if (!enabled) return Object.freeze({ enabled: false });
  if (!isAllowedPayoutScriptHex(ownPayoutScriptHex) || ownPayoutScriptHex !== ownPayoutScriptHex.toLowerCase()) {
    throw new TypeError("relay service requires its canonical node payout script");
  }
  if (typeof getHeight !== "function" || typeof createFundingQuote !== "function") {
    throw new TypeError("relay service requires height and funding callbacks");
  }
  if (typeof validateDraft !== "function" || typeof signAndBroadcast !== "function") {
    throw new TypeError("relay service requires draft validation and signing callbacks");
  }
  if (!Number.isSafeInteger(maxQuotes) || maxQuotes < 1 || maxQuotes > 1000) {
    throw new RangeError("maxQuotes must be an integer from 1 to 1000");
  }
  if (!Number.isSafeInteger(requestsPerMinute) || requestsPerMinute < 1 || requestsPerMinute > 10_000) {
    throw new RangeError("requestsPerMinute must be an integer from 1 to 10000");
  }

  const quotes = new Map();
  const reservedInputs = new Map();
  const reservedNullifiers = new Map();
  const pendingDetailsByTxid = new Map();
  const rateWindows = new Map();
  const pendingQuoteSlotsByClient = new Map();
  const advanceLedger = [];
  // Advances of quotes still being created: funded, admitted by the loss guard, not yet in `quotes`.
  const creatingAdvances = new Map();
  const lossGuard = createRelayLossGuard({ exposureSats, maxOutstandingSats, lossBudgetSats, logAlert });
  // Inputs the wallet locked for a quote this service did not keep, whose unlock then failed. No quote and no journal
  // row names them, so this list is their only owner; reconcileMempoolReservations retries them on every poll.
  const unreleasedInputs = new Map();
  let pendingQuoteSlots = 0;

  // expiring (RB9) and expired_committed quotes hold no reservation and are not active.
  function isExpiredStatus(status) {
    return status === "expiring" || status === "expired_committed";
  }

  function quoteAdvanceSats(state) {
    return relayAdvanceSats(state.quote.commit.feeSats, state.quote.reveal.feeSats, state.requestOutputs);
  }

  // Every advance that may still turn into a loss: quotes given and not finished, quotes being created, and broadcast
  // advances whose outcome chain replay has not shown. An expired quote's cost is already booked as a loss.
  function exposureSats() {
    let total = 0n;
    for (const state of quotes.values()) {
      if (state.status !== "cancelled" && state.status !== "expired_committed") total += quoteAdvanceSats(state);
    }
    for (const advanceSats of creatingAdvances.values()) total += advanceSats;
    for (const entry of advanceLedger) if (!entry.observed) total += BigInt(entry.advanceSats);
    return total;
  }

  // Refuses when another transaction already spends one of the quote's notes: replay would accept only one of the two,
  // and this node would have paid for nothing (H-2). A check that cannot be made refuses as well.
  async function assertNotesUnspentElsewhere(nullifiers, options) {
    const conflict = await findSpendConflict({ nullifiers, ...options });
    if (conflict) throw relayError(conflict.code, conflict.message);
  }

  function forgetQuote(quoteId) {
    const state = quotes.get(quoteId);
    if (!state) return null;
    clearTimeout(state.expiryTimer);
    quotes.delete(quoteId);
    for (const key of state.ownedInputKeys ?? state.plan.inputKeys) {
      if (reservedInputs.get(key) === quoteId) reservedInputs.delete(key);
    }
    for (const nullifier of state.nullifiers ?? []) {
      if (reservedNullifiers.get(nullifier) === quoteId) reservedNullifiers.delete(nullifier);
    }
    return state;
  }

  // Releases a quote the node itself gives up (expired, or its submission failed before anything was broadcast). It
  // takes the same write-ahead path as a wallet's cancellation: the row is never dropped from the journal before its
  // inputs are unlocked, and a failed unlock or journal write keeps the quote reserved and retries it, instead of
  // forgetting a quote whose inputs are still locked. Timers call it without awaiting, so it never rejects.
  async function releaseQuote(quoteId) {
    const state = quotes.get(quoteId);
    if (!state || state.cancelInFlight) return;
    try {
      await finishCancellation(quoteId, state);
    } catch (error) {
      process.stderr.write(`zerosats relay: quote ${quoteId} release failed, retrying: ${error.message}\n`);
    }
  }

  // connectionKey: the client of a /relay/cancel request, counted against the same per-client request limit as quotes
  // and submissions. The node's own cancellations pass none.
  async function cancelQuote(quoteId, connectionKey) {
    if (connectionKey !== undefined) enforceRateLimit(String(connectionKey));
    const state = quotes.get(quoteId);
    if (!state || !["active", "cancelling", "cancelled"].includes(state.status)) {
      throw relayError("QUOTE_NOT_CANCELLABLE", "quote is unavailable or already submitted");
    }
    if (state.cancelInFlight) throw relayError("QUOTE_IN_PROGRESS", "quote cancellation is in progress");
    return finishCancellation(quoteId, state);
  }

  async function finishCancellation(quoteId, state) {
    state.cancelInFlight = true;
    clearTimeout(state.expiryTimer);
    // Keep both reservations until the wallet confirms its inputs are unlocked. A failed unlock can be retried.
    try {
      if (state.status !== "cancelled") {
        // Write-ahead: the journal says "cancelling" before any input is unlocked, so a restart at any later point
        // finishes the cancellation (releaseDroppedJournalRow) and never restores this quote as active. If the
        // write fails nothing is unlocked; the quote stays "cancelling" in memory (reserved, not submittable) and a
        // retry repeats the write before it unlocks.
        state.status = "cancelling";
        await saveJournal();
        await releaseInputs(state.plan);
      }
      // The tombstone is durable before the in-memory reservation is released. Concurrent journal snapshots also
      // carry this status, so a late write cannot resurrect an active quote after cancellation.
      state.status = "cancelled";
      await saveJournal();
      forgetQuote(quoteId);
      // The cancellation is complete: the tombstone is durable and the inputs are unlocked. Removing the row is
      // housekeeping, and the next journal write does it anyway, so its failure is not the caller's failure.
      try {
        await saveJournal();
      } catch (error) {
        process.stderr.write(`zerosats relay: cancelled quote ${quoteId} row not yet removed: ${error.message}\n`);
      }
      return { cancelled: true };
    } finally {
      state.cancelInFlight = false;
      if (quotes.get(quoteId) === state) {
        // A transient wallet unlock or journal failure must not reserve the nullifier indefinitely.
        // The first retry comes a quarter of a quote lifetime later and each further one after twice the wait, up to
        // RELAY_RELEASE_RETRY_MAX_MILLISECONDS: a wallet or journal that stays broken is not retried, and logged,
        // every 30 seconds for ever. A wallet's own /relay/cancel is not delayed by this.
        state.releaseFailures = (state.releaseFailures ?? 0) + 1;
        const retryDelay = Math.min(
          (RELAY_QUOTE_TTL_MILLISECONDS / 4) * 2 ** (state.releaseFailures - 1),
          RELAY_RELEASE_RETRY_MAX_MILLISECONDS,
        );
        state.expiryTimer = setTimeout(() => {
          void cancelQuote(quoteId).catch((error) => {
            process.stderr.write(`zerosats relay: quote ${quoteId} cancellation retry failed: ${error.message}\n`);
          });
        }, retryDelay);
        state.expiryTimer.unref?.();
      }
    }
  }

  // Releases the funding inputs of a journal row the node drops at startup without restoring it: a "cancelling" row
  // (a cancellation or release the node did not finish before it stopped; that status is written before anything is
  // unlocked, and only for a quote whose commit was never broadcast or was refused by bitcoind) or an active quote that
  // expired while the node was down. releaseInputs unlocks whatever is still locked and unspent, skipping inputs
  // already unlocked before the stop or whose locks bitcoind dropped on a restart. Only the funding outpoints are
  // needed, not the carrier key, so a row without a usable key is released as well. A row whose inputs cannot be
  // read, or whose unlock fails, stops startup with the row still in the journal: it is never dropped unreleased.
  async function releaseDroppedJournalRow(entry, rowKind) {
    const quoteId = typeof entry.quote?.quoteId === "string" ? entry.quote.quoteId : "(no quote ID)";
    let fundingInputs;
    try {
      const commitInputs = normalizeInputs(entry.plan?.commit?.inputs, "journal.plan.commit.inputs");
      const revealInputs = normalizeInputs(entry.plan?.reveal?.inputs, "journal.plan.reveal.inputs");
      // The same shape releaseInputs receives for a live quote (releasePlanInputs), without the carrier key.
      fundingInputs = {
        commit: { inputs: commitInputs },
        reveal: { inputs: revealInputs },
        inputKeys: [...commitInputs, ...revealInputs].map(outpointKey),
      };
    } catch (error) {
      throw new TypeError(`${rowKind} relay quote ${quoteId} has unreadable funding inputs: ${error.message}`, {
        cause: error,
      });
    }
    try {
      await releaseInputs(fundingInputs);
    } catch (error) {
      throw new Error(`${rowKind} relay quote ${quoteId} could not release its inputs: ${error.message}`, {
        cause: error,
      });
    }
  }

  function journalRows() {
    return [...quotes.values()].map((state) => ({
      quote: state.quote,
      requestOutputs: state.requestOutputs,
      nullifiers: state.nullifiers,
      plan: {
        ...state.plan,
        carrierSecretKeyHex: Buffer.from(state.plan.carrierSecretKey).toString("hex"),
        carrierSecretKey: undefined,
      },
      status: state.status,
      retryDraft: state.retryDraft,
      commitTxid: state.commitTxid,
      commitRawTransactionHex: state.commitRawTransactionHex,
      commitHeight: state.commitHeight,
      revealTxid: state.revealTxid,
      expiryCommitStatus: state.expiryCommitStatus,
      expiredHeight: state.expiredHeight,
      sweepTxid: state.sweepTxid,
      deadCommitSeenHeight: state.deadCommitSeenHeight,
    }));
  }

  // Unreconciled advances are never dropped; a full ledger stops new quotes instead (see createQuote).
  function appendAdvanceLedger(entry) {
    advanceLedger.push(entry);
  }

  // Each save takes its snapshot now and writes after the previous write finished, so the file always ends at the
  // newest snapshot even when saves overlap.
  let journalWriteChain = Promise.resolve();
  // True while restoreActiveQuotes is reading the journal back. Until every row is restored, a snapshot of the rows
  // restored so far would drop the later rows from disk; if startup then stopped they would be lost unreleased. So
  // nothing is written during the restore (a recovered commit, a restored quote's expiry timer), and the journal on
  // disk stays exactly as it was loaded until the one save at the end.
  let restoringJournal = false;
  function saveJournal() {
    if (restoringJournal) return Promise.resolve();
    const pendingNullifiers = [...reservedNullifiers]
      .filter(([, reservation]) => reservation.startsWith("mempool:"))
      .map(([nullifier, reservation]) => {
        const revealTxid = reservation.slice("mempool:".length);
        const pendingDetails = pendingDetailsByTxid.get(revealTxid);
        return {
          nullifier,
          revealTxid,
          ...(pendingDetails ? { plan: pendingDetails.plan, commitTxid: pendingDetails.commitTxid } : {}),
        };
      });
    const snapshot = {
      version: 1,
      quotes: journalRows(),
      pendingNullifiers,
      advanceLedger: advanceLedger.map((entry) => ({ ...entry })),
      advanceLosses: lossGuard.journalRows(),
    };
    const write = journalWriteChain.then(() => saveQuoteJournal(snapshot));
    journalWriteChain = write.catch(() => {});
    return write;
  }

  async function restoreActiveQuotes() {
    restoringJournal = true;
    try {
      await restoreJournalRows();
    } finally {
      restoringJournal = false;
    }
    await saveJournal();
    return quotes.size;
  }

  async function restoreJournalRows() {
    const journal = await loadQuoteJournal();
    if (
      !journal ||
      journal.version !== 1 ||
      !Array.isArray(journal.quotes) ||
      !Array.isArray(journal.pendingNullifiers) ||
      !Array.isArray(journal.advanceLedger)
    ) {
      throw new TypeError("relay quote journal is malformed");
    }
    // A journal written before the loss guard has no losses.
    lossGuard.restore(journal.advanceLosses ?? []);
    // "missing" is how 51b69856d marked a vanished reveal it no longer counted; here such a reveal is still at risk.
    advanceLedger.push(
      ...journal.advanceLedger.map((entry) =>
        entry.observed === "missing" ? { ...entry, observed: undefined } : entry,
      ),
    );
    for (const entry of journal.pendingNullifiers) {
      if (
        typeof entry?.nullifier !== "string" ||
        !/^(0|[1-9][0-9]*)$/.test(entry.nullifier) ||
        BigInt(entry.nullifier) <= 0n ||
        BigInt(entry.nullifier) >= BN254_SCALAR_MODULUS ||
        !/^[0-9a-f]{64}$/.test(entry.revealTxid ?? "")
      ) {
        throw new TypeError("relay pending-nullifier journal entry is malformed");
      }
      reservedNullifiers.set(entry.nullifier, `mempool:${entry.revealTxid}`);
      if (entry.plan) {
        pendingDetailsByTxid.set(entry.revealTxid, {
          plan: entry.plan,
          commitTxid: /^[0-9a-f]{64}$/.test(entry.commitTxid ?? "") ? entry.commitTxid : undefined,
          nullifiers: [...(pendingDetailsByTxid.get(entry.revealTxid)?.nullifiers ?? []), entry.nullifier],
        });
      }
    }
    // Interrupted cancellations are finished before any other row is restored: if one of them stops startup, no
    // quote has been restored, locked or given a timer yet, so nothing can rewrite the journal without that row.
    if (!journal.quotes.every((entry) => entry !== null && typeof entry === "object" && !Array.isArray(entry))) {
      throw new TypeError("relay quote journal has a row that is not an object");
    }
    for (const entry of journal.quotes) {
      if (entry.status === "cancelling") await releaseDroppedJournalRow(entry, "cancelling");
    }
    const currentHeight = await getHeight();
    for (const entry of journal.quotes) {
      if (entry.status === "cancelled" || entry.status === "cancelling") continue;
      // Journals from before 306c981ba stored the client's connection key in the quote; it is never kept.
      const quote = entry.quote ? { ...entry.quote } : entry.quote;
      if (quote) delete quote.clientKey;
      const { requestOutputs } = entry;
      const nullifiers = normalizeNullifiers(entry.nullifiers);
      if (
        !quote ||
        typeof quote.quoteId !== "string" ||
        !Number.isSafeInteger(quote.expiresAt) ||
        !Number.isSafeInteger(quote.expiresHeight)
      ) {
        throw new TypeError("active relay quote journal entry is malformed");
      }
      const restoredStatus = ["committing", "committed", "expiring", "expired_committed"].includes(entry.status)
        ? entry.status
        : "active";
      if (restoredStatus === "active" && (now() >= quote.expiresAt || currentHeight > quote.expiresHeight)) {
        await releaseDroppedJournalRow(entry, "expired");
        continue;
      }
      const outputs = validateProtocolRelayOutputs(
        quote.operation,
        normalizeOutputs(requestOutputs, "journal.outputs"),
        quote.lotCount,
      );
      const secretHex = entry.plan?.carrierSecretKeyHex;
      if (!/^(?:[0-9a-f]{2}){32}$/.test(secretHex ?? "")) {
        throw new TypeError("active relay quote journal has no carrier signing key");
      }
      const plan = normalizePlan(
        { operation: quote.operation, outputs },
        {
          ...entry.plan,
          carrierSecretKey: Uint8Array.from(Buffer.from(secretHex, "hex")),
        },
      );
      if (restoredStatus === "active" && quotes.size >= maxQuotes) {
        throw relayError("QUOTE_LIMIT", "restored quotes exceed the active quote limit");
      }
      // An expiring or expired_committed quote holds no reservation, so it cannot conflict with one (RB3).
      if (!isExpiredStatus(restoredStatus)) {
        for (const key of plan.inputKeys) {
          if (reservedInputs.has(key))
            throw relayError("UTXO_ALREADY_RESERVED", "restored relay quotes share a funding input");
        }
        for (const nullifier of nullifiers) {
          if (reservedNullifiers.has(nullifier)) {
            throw relayError("NULLIFIER_ALREADY_RESERVED", "restored relay quotes share a nullifier");
          }
        }
      }
      if (restoredStatus === "committed" || restoredStatus === "committing") {
        // The commit may already have spent every funding input (the reveal can even be confirmed); a committed quote
        // keeps its carrier key and retry draft whatever its inputs' state, so the node can still start.
        try {
          await restoreInputs(plan);
        } catch (error) {
          // Only "every input is already spent" is expected here; any other failure (RPC down) must stop startup, or
          // the reveal inputs would sit unlocked while the committed quote still needs them.
          if (!/no unspent funding inputs/.test(error.message)) throw error;
          process.stderr.write(
            `zerosats relay: committed quote ${quote.quoteId} restored without locks: ${error.message}\n`,
          );
        }
      } else if (restoredStatus === "active") {
        await restoreInputs(plan);
      }
      const state = {
        quote,
        plan,
        ownedInputKeys: plan.inputKeys,
        nullifiers,
        requestOutputs: outputs,
        // Connection keys are memory-only; a restored quote counts against no client.
        clientKey: "restored",
        status: restoredStatus,
        retryDraft: entry.retryDraft,
        commitTxid: entry.commitTxid,
        commitRawTransactionHex: entry.commitRawTransactionHex,
        revealTxid: /^[0-9a-f]{64}$/.test(entry.revealTxid ?? "") ? entry.revealTxid : undefined,
        expiryCommitStatus: entry.expiryCommitStatus,
        // Entries expired before the sweep existed start their sweep delay at recovery.
        expiredHeight: Number.isSafeInteger(entry.expiredHeight) ? entry.expiredHeight : currentHeight,
        sweepTxid: /^[0-9a-f]{64}$/.test(entry.sweepTxid ?? "") ? entry.sweepTxid : undefined,
        deadCommitSeenHeight: Number.isSafeInteger(entry.deadCommitSeenHeight) ? entry.deadCommitSeenHeight : undefined,
        // Older journals did not record the height; start their six-block window at recovery.
        commitHeight: Number.isSafeInteger(entry.commitHeight) ? entry.commitHeight : currentHeight,
        expiryTimer: null,
      };
      if (state.status === "active")
        state.expiryTimer = setTimeout(
          () => {
            if (state.status === "active") void releaseQuote(quote.quoteId);
          },
          Math.max(0, quote.expiresAt - now()),
        );
      state.expiryTimer?.unref?.();
      quotes.set(quote.quoteId, state);
      if (!isExpiredStatus(state.status)) {
        for (const key of plan.inputKeys) reservedInputs.set(key, quote.quoteId);
        for (const nullifier of nullifiers) reservedNullifiers.set(nullifier, quote.quoteId);
      }
      if (state.status === "committing") await recoverCommitting(state);
    }
  }

  async function releasePlanInputs(plan, inputKeys) {
    const allowed = new Set(inputKeys);
    await releaseInputs({
      ...plan,
      commit: { ...plan.commit, inputs: plan.commit.inputs.filter((input) => allowed.has(outpointKey(input))) },
      reveal: { ...plan.reveal, inputs: plan.reveal.inputs.filter((input) => allowed.has(outpointKey(input))) },
      inputKeys: [...allowed],
    });
  }

  // Unlocks inputs locked for a quote that is not kept. It never rejects, so the caller's own error reaches the wallet;
  // a failed unlock is remembered and retried instead of leaving the inputs locked until bitcoind restarts.
  async function releaseUnkeptInputs(plan, inputKeys) {
    try {
      if (inputKeys) await releasePlanInputs(plan, inputKeys);
      else await releaseInputs(plan);
    } catch (error) {
      const allowed = inputKeys ? new Set(inputKeys) : null;
      for (const input of [...(plan?.commit?.inputs ?? []), ...(plan?.reveal?.inputs ?? [])]) {
        if (!/^[0-9a-f]{64}$/.test(input?.txid ?? "") || !Number.isSafeInteger(input.vout) || input.vout < 0) continue;
        const key = outpointKey(input);
        if (!allowed || allowed.has(key)) unreleasedInputs.set(key, { txid: input.txid, vout: input.vout });
      }
      process.stderr.write(`zerosats relay: unlock of an unused quote's inputs failed, retrying: ${error.message}\n`);
    }
  }

  async function retryUnreleasedInputs() {
    // An unlock whose answer was lost may have worked, and the wallet may since have offered the input to another
    // quote. That quote owns the lock now, unless it is a "cancelled" quote waiting for its tombstone write: its
    // reservation is only bookkeeping, its own retry unlocks nothing, so the lock is still this list's to release.
    for (const key of [...unreleasedInputs.keys()]) {
      const reservation = reservedInputs.get(key);
      if (reservation !== undefined && quotes.get(reservation)?.status !== "cancelled") unreleasedInputs.delete(key);
    }
    if (!unreleasedInputs.size) return;
    const retried = [...unreleasedInputs];
    const inputKeys = retried.map(([key]) => key);
    try {
      await releaseInputs({ commit: { inputs: retried.map(([, input]) => input) }, reveal: { inputs: [] }, inputKeys });
      // An entry added again while the unlock ran (another failed quote locked the same input) is a newer lock.
      for (const [key, input] of retried) {
        if (unreleasedInputs.get(key) === input) unreleasedInputs.delete(key);
      }
    } catch (error) {
      process.stderr.write(
        `zerosats relay: ${inputKeys.length} inputs of unused quotes are still locked: ${error.message}\n`,
      );
    }
  }

  // createFundingQuote has just locked every input of this plan in the node wallet, and one of them is reserved by
  // another quote. The wallet offered that input because the other quote no longer holds its lock: a "cancelled" quote
  // whose tombstone write failed keeps its reservation until the retry, although its inputs are already unlocked.
  // Every input this call locked is released, except one whose other quote may still hold the wallet lock (any status
  // but "cancelled"), so a conflict never unlocks a live quote's input nor leaves an input locked with no owner.
  async function releaseConflictingPlan(plan) {
    const lockedOnlyByThisPlan = plan.inputKeys.filter((key) => {
      const reservation = reservedInputs.get(key);
      return reservation === undefined || quotes.get(reservation)?.status === "cancelled";
    });
    await releaseUnkeptInputs(plan, lockedOnlyByThisPlan);
  }

  // What an expired quote costs: the commit fee, and the fee of the sweep that brings the carrier back. The sweep is
  // smaller than the reveal, so the quoted reveal fee stands for it (an upper bound at the quoted fee rate).
  function recordExpiredCommitLoss(state, height) {
    lossGuard.recordLoss({
      quoteId: state.quote.quoteId,
      revealTxid: state.revealTxid,
      lossSats: BigInt(state.quote.commit.feeSats) + BigInt(state.quote.reveal.feeSats),
      height,
      reason: "REVEAL_NEVER_BROADCAST",
    });
  }

  // The state changes before the first await (RB5): a concurrent poll, retry or submit sees expiring and cannot expire
  // or reuse the quote a second time. The quote stays expiring (RB9) until every unlock has succeeded; a failed unlock
  // RPC is logged and retried on the next poll, and only then does the quote become expired_committed.
  async function expireCommitted(state, commitStatus) {
    if (state.status === "expired_committed") return;
    if (state.status !== "expiring") {
      state.status = "expiring";
      state.expiryCommitStatus = commitStatus;
      for (const key of state.plan.inputKeys) {
        if (reservedInputs.get(key) === state.quote.quoteId) reservedInputs.delete(key);
      }
      for (const nullifier of state.nullifiers) {
        if (reservedNullifiers.get(nullifier) === state.quote.quoteId) reservedNullifiers.delete(nullifier);
      }
    }
    if (state.releasing) return;
    state.releasing = true;
    try {
      await saveJournal();
      const confirmed = state.expiryCommitStatus === "confirmed";
      if (confirmed && !state.commitOutputsReleased) {
        await releaseCommitOutputs(state.commitTxid, state.plan);
        state.commitOutputsReleased = true;
      }
      const inputKeys = confirmed ? state.plan.reveal.inputs.map(outpointKey) : state.plan.inputKeys;
      await releasePlanInputs(state.plan, inputKeys);
      state.expiredHeight = await getHeight();
      // A commit that left the mempool has cost nothing so far; settleExpiredCarrier books it if it confirms after all.
      if (state.expiryCommitStatus !== "absent") recordExpiredCommitLoss(state, state.expiredHeight);
      state.status = "expired_committed";
      await saveJournal();
    } catch (error) {
      process.stderr.write(`zerosats relay: unlocking expired quote ${state.quote.quoteId} failed: ${error.message}\n`);
    } finally {
      state.releasing = false;
    }
  }

  // Bookkeeping once a reveal is broadcast or found already known: the advance ledger entry, the nullifiers held for
  // the reveal in the mempool, and the quote leaves the active set. One definition for submit, retry and expiry.
  async function recordRevealBroadcast(state, { commitTxid, revealTxid }) {
    // RB8: one advance per quote, however many paths saw the reveal succeed.
    const alreadyBooked = advanceLedger.some((entry) => entry.quoteId === state.quote.quoteId);
    if (!alreadyBooked)
      appendAdvanceLedger({
        quoteId: state.quote.quoteId,
        revealTxid,
        advanceSats: quoteAdvanceSats(state).toString(),
        expectedVouchers: state.quote.requiredVouchers,
        commitTxid,
        commitFeeSats: state.quote.commit.feeSats,
        nullifiers: state.nullifiers,
      });
    for (const nullifier of state.nullifiers) reservedNullifiers.set(nullifier, `mempool:${revealTxid}`);
    pendingDetailsByTxid.set(revealTxid, {
      commitTxid,
      nullifiers: state.nullifiers,
      plan: {
        commit: { inputs: state.plan.commit.inputs },
        reveal: { inputs: state.plan.reveal.inputs },
      },
    });
    forgetQuote(state.quote.quoteId);
    await saveJournal();
    if (!alreadyBooked) await recordAdvance(advanceLedger.at(-1));
  }

  // RB6: a reveal the node already broadcast (its txid is fixed once signed) must be booked, not expired or resent.
  async function revealAlreadyKnown(state) {
    return /^[0-9a-f]{64}$/.test(state.revealTxid ?? "") && (await isTransactionKnown(state.revealTxid));
  }

  async function recoverCommitting(state) {
    if (
      !/^[0-9a-f]{64}$/.test(state.commitTxid ?? "") ||
      !/^(?:[0-9a-f]{2})+$/.test(state.commitRawTransactionHex ?? "")
    ) {
      throw new TypeError("committing relay quote has no saved commit transaction");
    }
    const status = await getCommitStatus(state.commitTxid);
    if (status === "absent") {
      try {
        if (!(await replayCommit(state))) return;
      } catch (error) {
        // RB2: a rejected replay with unspent inputs keeps the quote committing with its locks; the committed timeout
        // releases it. Startup must not stop on it.
        process.stderr.write(
          `zerosats relay: committing quote ${state.quote.quoteId} commit replay failed: ${error.message}\n`,
        );
        return;
      }
    }
    state.status = "committed";
    await saveJournal();
  }

  async function replayCommit(state) {
    if (!(await areCommitInputsUnspent(state.plan.commit.inputs)) || !state.commitRawTransactionHex) {
      await expireCommitted(state, "absent");
      return false;
    }
    try {
      const replayTxid = await broadcastRawTransaction(state.commitRawTransactionHex);
      if (replayTxid !== state.commitTxid) {
        throw relayError("RELAY_SIGNED_TX_MISMATCH", "replayed commit txid differs from journal");
      }
    } catch (error) {
      if (!(await areCommitInputsUnspent(state.plan.commit.inputs))) {
        await expireCommitted(state, "absent");
      }
      throw error;
    }
    return true;
  }

  async function expireCommittedQuotes(currentHeight) {
    for (const state of [...quotes.values()]) {
      if (state.inFlight) continue;
      if (state.status === "expiring") {
        await expireCommitted(state, state.expiryCommitStatus);
        continue;
      }
      if (state.status !== "committed" && state.status !== "committing") continue;
      if (!Number.isSafeInteger(state.commitHeight)) continue;
      if (currentHeight < state.commitHeight + RELAY_COMMITTED_TIMEOUT_BLOCKS) continue;
      state.inFlight = true;
      try {
        if (await revealAlreadyKnown(state)) {
          await recordRevealBroadcast(state, { commitTxid: state.commitTxid, revealTxid: state.revealTxid });
          continue;
        }
        await expireCommitted(state, await getCommitStatus(state.commitTxid));
      } finally {
        state.inFlight = false;
      }
    }
  }

  // A committing quote whose commit broadcast outcome was unknown becomes committed as soon as bitcoind knows the
  // commit; it is not left for the timeout to expire.
  async function promoteKnownCommits() {
    for (const state of [...quotes.values()]) {
      if (state.inFlight || state.status !== "committing") continue;
      let status;
      try {
        status = await getCommitStatus(state.commitTxid);
      } catch {
        continue;
      }
      if (status === "absent" || state.status !== "committing") continue;
      state.status = "committed";
      await saveJournal();
    }
  }

  async function expireQuotes() {
    const currentHeight = await getHeight();
    lossGuard.setHeight(currentHeight);
    await expireCommittedQuotes(currentHeight);
    const currentTime = now();
    for (const [quoteId, state] of quotes) {
      if (
        state.status === "active" &&
        (currentTime >= state.quote.expiresAt || currentHeight > state.quote.expiresHeight)
      ) {
        await releaseQuote(quoteId);
      }
    }
  }

  function enforceRateLimit(connectionKey) {
    const timestamp = now();
    for (const [key, window] of rateWindows) {
      if (timestamp - window.startedAt >= 60_000) rateWindows.delete(key);
    }
    const currentWindow = rateWindows.get(connectionKey);
    if (!currentWindow || timestamp - currentWindow.startedAt >= 60_000) {
      rateWindows.set(connectionKey, { startedAt: timestamp, count: 1 });
      return;
    }
    if (currentWindow.count >= requestsPerMinute) {
      throw relayError("RATE_LIMITED", "relay quote request limit exceeded");
    }
    currentWindow.count += 1;
  }

  function normalizeNullifiers(values) {
    if (!Array.isArray(values) || values.length < 1 || values.length > 2) {
      throw relayError("INVALID_QUOTE", "nullifiers must contain one or two canonical field elements");
    }
    const normalized = values.map((value) => {
      if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value)) {
        throw relayError("INVALID_QUOTE", "nullifiers must be canonical field-element strings");
      }
      const fieldElement = BigInt(value);
      if (fieldElement <= 0n || fieldElement >= BN254_SCALAR_MODULUS) {
        throw relayError("INVALID_QUOTE", "nullifier is outside the nonzero BN254 scalar range");
      }
      return value;
    });
    if (new Set(normalized).size !== normalized.length) {
      throw relayError("INVALID_QUOTE", "quote nullifiers must be unique");
    }
    return normalized;
  }

  async function createQuote(request, connectionKey = "anonymous") {
    enforceRateLimit(String(connectionKey));
    // A wallet pays only a valid staked node (H1), so a quote naming any other payout script cannot be used: refuse
    // it here, before anything is funded, locked or reserved.
    if (!(await isOwnPayoutStaked())) {
      throw relayError("RELAY_NODE_NOT_STAKED", "this node's relay payout script is not a valid staked node's");
    }
    await expireQuotes();
    lossGuard.assertRoomFor(0n);
    if (
      [...quotes.values()].filter((state) => !isExpiredStatus(state.status)).length + pendingQuoteSlots >=
      maxQuotes
    ) {
      throw relayError("QUOTE_LIMIT", "node has reached its active quote limit");
    }
    if (
      advanceLedger.length +
        [...quotes.values()].filter((state) => !isExpiredStatus(state.status)).length +
        pendingQuoteSlots >=
      RELAY_ADVANCE_LEDGER_MAX_ENTRIES
    ) {
      throw relayError("ADVANCE_LEDGER_FULL", "unreconciled relay advances must be reconciled before new quotes");
    }
    if (!OPERATIONS.has(request?.operation)) throw relayError("INVALID_QUOTE", "operation must be TRANSFER or LIST");
    if (request.operation === "LIST" && !FULL_PRIVACY_LIST_ENABLED) {
      throw relayError("FULL_PRIVATE_LIST_DISABLED", "full-private LIST is disabled");
    }
    if (
      request.operation === "LIST" &&
      (!Number.isSafeInteger(request.lotCount) || request.lotCount < 1 || request.lotCount > MAX_LIST_LOTS)
    ) {
      throw relayError("INVALID_QUOTE", `lotCount must be between 1 and ${MAX_LIST_LOTS}`);
    }
    const requestedOutputs = normalizeOutputs(request.outputs, "outputs");
    validateProtocolRelayOutputs(request.operation, requestedOutputs, request.lotCount);
    const nullifiers = normalizeNullifiers(request.nullifiers);
    const clientKey = String(connectionKey);
    const activeForClient = [...quotes.values()].filter(
      (state) => state.clientKey === clientKey && !isExpiredStatus(state.status),
    ).length;
    const pendingForClient = pendingQuoteSlotsByClient.get(clientKey) ?? 0;
    if (activeForClient + pendingForClient >= 2) {
      throw relayError("QUOTE_LIMIT", "client IP has reached its active quote limit");
    }
    for (const nullifier of nullifiers) {
      if (reservedNullifiers.has(nullifier)) {
        throw relayError("NULLIFIER_ALREADY_RESERVED", "a note nullifier is already reserved by another quote");
      }
    }
    pendingQuoteSlots += 1;
    pendingQuoteSlotsByClient.set(clientKey, pendingForClient + 1);
    const reservationId = `pending:${randomUUID()}`;
    for (const nullifier of nullifiers) reservedNullifiers.set(nullifier, reservationId);
    try {
      return await createReservedQuote({ ...request, clientKey }, requestedOutputs, nullifiers, reservationId);
    } catch (error) {
      for (const nullifier of nullifiers) {
        if (reservedNullifiers.get(nullifier) === reservationId) reservedNullifiers.delete(nullifier);
      }
      throw error;
    } finally {
      pendingQuoteSlots -= 1;
      const remainingClientSlots = (pendingQuoteSlotsByClient.get(clientKey) ?? 1) - 1;
      if (remainingClientSlots === 0) pendingQuoteSlotsByClient.delete(clientKey);
      else pendingQuoteSlotsByClient.set(clientKey, remainingClientSlots);
    }
  }

  async function createReservedQuote(request, requestedOutputs, nullifiers, reservationId) {
    await assertNotesUnspentElsewhere(nullifiers, { fresh: false });
    let fundingPlan;
    let plan;
    try {
      fundingPlan = await createFundingQuote({ ...request, outputs: requestedOutputs });
      plan = normalizePlan({ ...request, outputs: requestedOutputs }, fundingPlan);
    } catch (error) {
      if (fundingPlan) await releaseUnkeptInputs(fundingPlan);
      throw error;
    }
    if (plan.inputKeys.some((key) => reservedInputs.has(key))) {
      await releaseConflictingPlan(plan);
      throw relayError("UTXO_ALREADY_RESERVED", "a funding input is already reserved by another quote");
    }
    const ownedInputKeys = [...plan.inputKeys];
    for (const key of ownedInputKeys) reservedInputs.set(key, reservationId);
    const totalVsize = plan.commit.vsize + plan.reveal.vsize;
    const requiredCreditCount =
      request.operation === "LIST"
        ? requiredFullPrivateListVouchers(totalVsize, plan.feeRateSatPerVb, request.lotCount)
        : requiredVouchers(totalVsize, plan.feeRateSatPerVb);
    const advanceSats = relayAdvanceSats(plan.commit.feeSats, plan.reveal.feeSats, requestedOutputs);
    if (advanceSats > RELAY_MAX_ADVANCE_SATS) {
      for (const ownedKey of ownedInputKeys) reservedInputs.delete(ownedKey);
      await releaseUnkeptInputs(plan, ownedInputKeys);
      throw relayError("RELAY_ADVANCE_LIMIT", "relay funding exceeds the per-transaction advance limit");
    }
    let currentHeight;
    try {
      lossGuard.assertRoomFor(advanceSats);
      creatingAdvances.set(reservationId, advanceSats);
      currentHeight = await getHeight();
    } catch (error) {
      creatingAdvances.delete(reservationId);
      for (const ownedKey of ownedInputKeys) reservedInputs.delete(ownedKey);
      await releaseUnkeptInputs(plan, ownedInputKeys);
      throw error;
    }
    const quoteId = randomUUID();
    const expiresAt = now() + RELAY_QUOTE_TTL_MILLISECONDS;
    const quote = {
      quoteId,
      operation: request.operation,
      commit: plan.commit,
      reveal: plan.reveal,
      feeRateSatPerVb: plan.feeRateSatPerVb,
      requiredVouchers: requiredCreditCount.toString(),
      totalVsize,
      ...(request.operation === "LIST" ? { lotCount: request.lotCount } : {}),
      nodePayoutScriptHex: ownPayoutScriptHex,
      nullifiers,
      carrierSigningPubKeyHex: plan.carrierSigningPubKeyHex,
      expiresHeight: currentHeight + 1,
      expiresAt,
    };
    const state = {
      quote,
      plan,
      ownedInputKeys,
      nullifiers,
      requestOutputs: requestedOutputs,
      clientKey: String(request.clientKey ?? "anonymous"),
      status: "active",
      expiryTimer: null,
    };
    state.expiryTimer = setTimeout(() => {
      if (state.status === "active") void releaseQuote(quoteId);
    }, RELAY_QUOTE_TTL_MILLISECONDS);
    state.expiryTimer.unref?.();
    quotes.set(quoteId, state);
    creatingAdvances.delete(reservationId);
    for (const key of ownedInputKeys) reservedInputs.set(key, quoteId);
    for (const nullifier of nullifiers) reservedNullifiers.set(nullifier, quoteId);
    try {
      await saveJournal();
    } catch (error) {
      // The quote never became durable and was never returned to a wallet: unlock its inputs now. Waiting for a
      // journal write that just failed would leave them locked with no row for a restart to release.
      forgetQuote(quoteId);
      await releaseUnkeptInputs(plan);
      throw error;
    }
    lossGuard.recordQuoteCreated();
    return quote;
  }

  async function submit(draft, connectionKey = "anonymous") {
    enforceRateLimit(String(connectionKey));
    const state = quotes.get(draft?.quoteId);
    if (!state || state.status !== "active") {
      throw relayError(
        state?.status === "processing" ? "QUOTE_IN_PROGRESS" : "QUOTE_EXPIRED",
        "relay quote is unavailable",
      );
    }
    state.status = "processing";
    state.inFlight = true;
    clearTimeout(state.expiryTimer);
    const { quote } = state;
    try {
      if (now() >= quote.expiresAt || (await getHeight()) > quote.expiresHeight) {
        throw relayError("QUOTE_EXPIRED", "relay quote is expired");
      }
      if (draft.operation !== quote.operation)
        throw relayError("QUOTE_OPERATION_MISMATCH", "draft operation differs from quote");
      const outputs = normalizeOutputs(draft.outputs, "draft.outputs");
      if (JSON.stringify(outputs) !== JSON.stringify(quote.reveal.outputs)) {
        throw relayError("QUOTE_OUTPUT_MISMATCH", "draft outputs differ from the proof-bound quote outputs");
      }
      validateProtocolRelayOutputs(quote.operation, quote.reveal.outputs.slice(0, -1), quote.lotCount);
      const payloadPayoutScript = relayPayoutScriptFor(quote.operation, draft.payload);
      if (payloadPayoutScript !== quote.nodePayoutScriptHex) {
        throw relayError("PAYOUT_SCRIPT_MISMATCH", "draft payout script does not belong to this node");
      }
      const creditsSpent = String(draft.creditsSpent);
      if (creditsSpent !== quote.requiredVouchers) {
        throw relayError("INSUFFICIENT_VOUCHERS", "draft voucher count does not cover the quoted total fee");
      }
      if (String(draft.payload?.creditsSpent) !== quote.requiredVouchers) {
        throw relayError("INSUFFICIENT_VOUCHERS", "proof voucher count differs from the quoted total fee");
      }
      const validation = await validateDraft({ draft, quote });
      if (validation?.valid !== true) {
        throw relayError("INVALID_PROOF", validation?.reason ?? "proof or payload validation failed");
      }
      if (
        !Array.isArray(validation.payload?.nullifiers) ||
        JSON.stringify(validation.payload.nullifiers.map(String)) !== JSON.stringify(quote.nullifiers)
      ) {
        throw relayError("QUOTE_NULLIFIER_MISMATCH", "proof nullifiers differ from the quote reservation");
      }
      if (typeof validateCurrentState === "function") {
        const currentState = await validateCurrentState({ payload: validation.payload, quote });
        if (currentState?.valid !== true) {
          throw relayError(currentState?.code ?? "STALE_NOTE_STATE", "proof note state is spent or no longer current");
        }
      }
      // Last before signing: the scan's age is the window in which a second node can still be paid for the same note.
      await assertNotesUnspentElsewhere(quote.nullifiers, { fresh: true });
      const result = await signAndBroadcast({
        draft,
        quote,
        plan: state.plan,
        onCommitPrepared: async (commitTxid, commitRawTransactionHex, revealTxid) => {
          state.status = "committing";
          state.commitTxid = commitTxid;
          state.commitRawTransactionHex = commitRawTransactionHex;
          state.revealTxid = revealTxid;
          state.retryDraft = draft;
          state.commitHeight = await getHeight();
          try {
            await saveJournal();
          } catch (error) {
            state.status = "processing";
            throw error;
          }
        },
        onCommitBroadcast: async (commitTxid) => {
          state.commitBroadcast = true;
          state.status = "committed";
          state.commitTxid = commitTxid;
          state.commitHeight ??= await getHeight();
          state.retryDraft = draft;
          await saveJournal();
        },
      });
      await recordRevealBroadcast(state, result);
      return result;
    } catch (error) {
      // RB7: once the commit was broadcast the quote and its carrier key are never released here; the retry and
      // timeout paths own it.
      if (state.commitBroadcast) {
        if (quotes.has(quote.quoteId) && !isExpiredStatus(state.status) && state.status !== "committed") {
          state.status = "committed";
          await saveJournal();
        }
      } else if (state.status === "committing") await settleFailedCommitBroadcast(state, error);
      else await releaseQuote(quote.quoteId);
      throw error;
    } finally {
      state.inFlight = false;
    }
  }

  // RB1: the commit broadcast failed or its outcome is unknown. A commit bitcoind knows makes the quote committed. Only
  // an explicit bitcoind rejection (a numeric RPC error code) of a commit bitcoind does not know releases the quote and
  // its locks at once; any other failure (transport, timeout) keeps it committing until a poll finds the commit or the
  // committed timeout expires it.
  async function settleFailedCommitBroadcast(state, broadcastError) {
    let status;
    try {
      status = await getCommitStatus(state.commitTxid);
    } catch (error) {
      process.stderr.write(`zerosats relay: commit status for ${state.quote.quoteId} unavailable: ${error.message}\n`);
      return;
    }
    if (status !== "absent") {
      state.status = "committed";
      await saveJournal();
      return;
    }
    if (Number.isInteger(broadcastError?.code)) await releaseQuote(state.quote.quoteId);
  }

  async function retryReveal(quoteId, connectionKey = "anonymous") {
    enforceRateLimit(String(connectionKey));
    const state = quotes.get(quoteId);
    if (!state || state.status !== "committed" || !state.retryDraft) {
      throw relayError("QUOTE_NOT_RETRYABLE", "quote has no committed reveal to retry");
    }
    if (state.inFlight) throw relayError("QUOTE_IN_PROGRESS", "the quote's reveal is being broadcast");
    const refusal = await retryPayloadRefusal?.(state.retryDraft.payloadHex);
    if (refusal) throw relayError(refusal.code, refusal.message);
    return retryCommittedReveal(state);
  }

  // One retry path for the operator endpoint and the node's own poll (RB4): a known reveal is booked, an evicted
  // commit is replayed first, and a failure leaves the quote committed for the next attempt or the timeout.
  async function retryCommittedReveal(state) {
    state.inFlight = true;
    try {
      if (await revealAlreadyKnown(state)) {
        const known = { commitTxid: state.commitTxid, revealTxid: state.revealTxid };
        await recordRevealBroadcast(state, known);
        return known;
      }
      // The note may have been spent by another transaction since the commit: neither the commit nor the reveal is worth
      // sending again then. The quote stays committed, expires, and its carrier is swept. The node's poll runs this and
      // is also what brings the node to bitcoind's tip, so waiting for the tip here would only stall it.
      await assertNotesUnspentElsewhere(state.nullifiers, {
        fresh: true,
        ownRevealTxid: state.revealTxid ?? null,
        waitForTip: false,
      });
      const commitStatus = await getCommitStatus(state.commitTxid);
      if (commitStatus === "absent") {
        if (!(await replayCommit(state))) {
          throw relayError("RELAY_COMMIT_CONFLICTED", "commit inputs are no longer unspent");
        }
      }
      // The retry signs the same quoted reveal, so its fee rate is the quoted one.
      const result = await signAndBroadcast({
        draft: state.retryDraft,
        quote: state.quote,
        plan: state.plan,
        revealOnly: true,
      });
      await recordRevealBroadcast(state, result);
      return result;
    } catch (error) {
      if (error?.code === "RELAY_SIGNED_TX_MISMATCH" && state.status === "committed") {
        await expireCommitted(state, await getCommitStatus(state.commitTxid));
      }
      throw error;
    } finally {
      state.inFlight = false;
    }
  }

  // RB4: the node retries the reveal of each committed quote still inside its timeout on its own, at most once per
  // block height, so a rejected reveal is tried again when the chain or mempool may have changed and logged once.
  async function retryCommittedReveals(currentHeight) {
    for (const state of [...quotes.values()]) {
      if (state.inFlight || state.status !== "committed" || !state.retryDraft) continue;
      if (state.lastAutoRetryHeight === currentHeight) continue;
      state.lastAutoRetryHeight = currentHeight;
      try {
        await retryCommittedReveal(state);
      } catch (error) {
        process.stderr.write(
          `zerosats relay: automatic reveal retry for ${state.quote.quoteId} at height ${currentHeight} failed: ${error.message}\n`,
        );
      }
    }
  }

  // RB4: an expired quote's carrier output is the node's own 50,000 sats. Each poll (once per height) books a reveal
  // that landed after all, otherwise sweeps a confirmed carrier back to the node wallet once its nullifiers are spent
  // or the sweep delay has passed, and deletes the entry, with its carrier key, when the sweep confirms.
  async function sweepExpiredCarriers(currentHeight) {
    for (const state of [...quotes.values()]) {
      if (state.inFlight || state.status !== "expired_committed" || !state.retryDraft) continue;
      if (state.lastSweepCheckHeight === currentHeight) continue;
      state.lastSweepCheckHeight = currentHeight;
      state.inFlight = true;
      try {
        await settleExpiredCarrier(state, currentHeight);
      } catch (error) {
        process.stderr.write(`zerosats relay: carrier sweep for ${state.quote.quoteId} failed: ${error.message}\n`);
      } finally {
        state.inFlight = false;
      }
    }
  }

  async function settleExpiredCarrier(state, currentHeight) {
    if (await revealAlreadyKnown(state)) {
      await recordRevealBroadcast(state, { commitTxid: state.commitTxid, revealTxid: state.revealTxid });
      return;
    }
    if (state.sweepTxid) {
      const sweepStatus = await getCommitStatus(state.sweepTxid);
      if (sweepStatus === "confirmed") {
        forgetQuote(state.quote.quoteId);
        await saveJournal();
      } else if (sweepStatus === "absent") {
        state.sweepTxid = undefined;
        await saveJournal();
      }
      return;
    }
    const commitStatus = await getCommitStatus(state.commitTxid);
    if (commitStatus === "absent" && !(await areInputsUnspentOnChain(state.plan.commit.inputs))) {
      // The commit never confirmed and another confirmed transaction spent its inputs. Only once that spend is
      // RELAY_DEAD_COMMIT_CONFIRMATIONS blocks deep can the commit never confirm, and the entry is deleted.
      state.deadCommitSeenHeight ??= currentHeight;
      if (currentHeight >= state.deadCommitSeenHeight + RELAY_DEAD_COMMIT_CONFIRMATIONS) {
        forgetQuote(state.quote.quoteId);
        lossGuard.forgetLoss(state.quote.quoteId);
      }
      await saveJournal();
      return;
    }
    state.deadCommitSeenHeight = undefined;
    if (commitStatus !== "confirmed") return;
    if (!(await areCommitInputsUnspent([{ txid: state.commitTxid, vout: 0 }]))) {
      // Something other than this node's reveal or sweep spent the carrier; nothing is left to recover.
      forgetQuote(state.quote.quoteId);
      await saveJournal();
      return;
    }
    let nullifiersSpent = true;
    for (const nullifier of state.nullifiers) {
      if (!(await isNullifierSpent(nullifier))) nullifiersSpent = false;
    }
    if (!nullifiersSpent && currentHeight < state.expiredHeight + RELAY_CARRIER_SWEEP_DELAY_BLOCKS) return;
    state.sweepTxid = await sweepCarrierOutput({
      draft: state.retryDraft,
      quote: state.quote,
      plan: state.plan,
      commitTxid: state.commitTxid,
    });
    if (state.expiryCommitStatus === "absent") recordExpiredCommitLoss(state, currentHeight);
    await saveJournal();
  }

  // What became of one broadcast advance: { observed, final, loss, ...fields to keep on its row }, or null while there is
  // nothing to note. `observed` ends its exposure, `final` drops its row; a loss is booked as soon as it is seen and
  // withdrawn if a reorg takes it back, or if the quote was booked as expired and its reveal landed after all.
  async function settleAdvance(entry, currentHeight) {
    const outcome = await getRevealOutcome(entry.revealTxid);
    if (outcome) {
      const final = currentHeight - outcome.height + 1 >= RELAY_ADVANCE_FINAL_CONFIRMATIONS;
      if (outcome.accepted && BigInt(outcome.creditedVouchers) >= BigInt(entry.expectedVouchers)) {
        return { final, observed: "credited" };
      }
      // Rejected: another transaction spent the note first, or the rules refused the payload in that block. Accepted
      // without credit: this node's stake was not valid in that block (accountVoucherCredits).
      const reason = outcome.accepted ? "VOUCHERS_NOT_CREDITED" : "REJECTED_BY_REPLAY";
      const loss = { lossSats: entry.advanceSats, height: outcome.height, reason, detail: outcome.reason };
      return { final, observed: "lost", loss };
    }
    const { confirmations, height } = await getConfirmation(entry.revealTxid);
    if (confirmations >= RELAY_ADVANCE_FINAL_CONFIRMATIONS) {
      if (!Number.isSafeInteger(height)) throw new Error("bitcoind gives no block height for the confirmed reveal");
      // This node may still have to replay that block: after a restart, or behind bitcoind.
      if (currentHeight - height + 1 < RELAY_ADVANCE_FINAL_CONFIRMATIONS) return null;
      // Paid on Bitcoin, and replay of that block reported no ZSAT transaction for it.
      return { final: true, observed: "lost", loss: { lossSats: entry.advanceSats, height, reason: "NOT_IN_REPLAY" } };
    }
    if (confirmations <= -RELAY_ADVANCE_FINAL_CONFIRMATIONS) {
      const loss = await conflictedLoss(entry, currentHeight);
      return { final: true, observed: "unpaid", loss };
    }
    if (confirmations > 0) return null;
    // A confirmed transaction spends one of its inputs, but a reorg can still take that back.
    if (confirmations < 0) return missingFields(entry, currentHeight);
    if (await isTransactionKnown(entry.revealTxid)) return null;
    return settleMissingReveal(entry, currentHeight);
  }

  function missingFields({ missingSinceHeight, cancelTxid, cancelFeeSats }, currentHeight) {
    return { missingSinceHeight: missingSinceHeight ?? currentHeight, cancelTxid, cancelFeeSats };
  }

  // A reveal that left the mempool. It stays at risk, so this only ends in one of the branches above: it returns, or the
  // transaction that cancels it confirms and bitcoind's wallet reports the conflict.
  async function settleMissingReveal(entry, currentHeight) {
    const fields = missingFields(entry, currentHeight);
    const missingBlocks = currentHeight - fields.missingSinceHeight;
    if (missingBlocks < RELAY_MISSING_REVEAL_BLOCKS) return fields;
    if (entry.cancelTxid && (await getCommitStatus(entry.cancelTxid)) !== "absent") return fields;
    const commit = await getCommitPayment({ revealTxid: entry.revealTxid, commitTxid: entry.commitTxid });
    if (commit.status === "unknown") {
      // The wallet does not have this transaction, so nothing can be told or done about it: it counts in full.
      const loss = { lossSats: entry.advanceSats, height: fields.missingSinceHeight, reason: "REVEAL_MISSING" };
      return { final: true, observed: "lost", loss };
    }
    if (missingBlocks < RELAY_CANCEL_REVEAL_BLOCKS && !(await isAnyNullifierSpent(entry.nullifiers ?? [])))
      return fields;
    try {
      const cancel = await cancelReveal({ revealTxid: entry.revealTxid });
      return { ...fields, cancelTxid: cancel?.txid, cancelFeeSats: cancel?.feeSats };
    } catch (error) {
      process.stderr.write(`zerosats relay: reveal ${entry.revealTxid} not cancelled, retrying: ${error.message}\n`);
      return fields;
    }
  }

  async function isAnyNullifierSpent(nullifiers) {
    for (const nullifier of nullifiers) if (await isNullifierSpent(nullifier)) return true;
    return false;
  }

  // What an advance whose reveal can never confirm cost: the fee of its commit, unless that is dead as well, and the fee
  // of the transaction that cancelled it. undefined when nothing was paid. A commit the wallet lacks counts in full.
  async function conflictedLoss(entry, currentHeight) {
    const commit = await getCommitPayment({ revealTxid: entry.revealTxid, commitTxid: entry.commitTxid });
    const reason = "REVEAL_CONFLICTED";
    if (commit.status === "unknown") return { lossSats: entry.advanceSats, height: currentHeight, reason };
    const isCommitPaid = commit.status === "confirmed";
    const isCancelPaid = entry.cancelTxid !== undefined && (await getCommitStatus(entry.cancelTxid)) === "confirmed";
    const commitSats = isCommitPaid ? BigInt(entry.commitFeeSats ?? commit.feeSats ?? entry.advanceSats) : 0n;
    const lossSats = commitSats + (isCancelPaid ? BigInt(entry.cancelFeeSats) : 0n);
    if (lossSats === 0n) return undefined;
    const height = isCancelPaid ? currentHeight : (commit.height ?? currentHeight);
    return { lossSats: lossSats.toString(), height, reason };
  }

  // An advance whose status cannot be read: it stays as it was, and after RELAY_UNREADABLE_STATUS_BLOCKS it is booked as
  // lost in full instead of being outstanding without end. The row stays, and the first answer corrects it.
  function unreadableStatus(entry, currentHeight, error) {
    const { uncheckedSinceHeight = currentHeight } = entry;
    if (entry.uncheckedSinceHeight === undefined) {
      process.stderr.write(`zerosats relay: advance ${entry.quoteId} not checked, retrying: ${error.message}\n`);
    }
    const { observed, missingSinceHeight, cancelTxid, cancelFeeSats } = entry;
    const kept = { observed, missingSinceHeight, cancelTxid, cancelFeeSats, uncheckedSinceHeight };
    const height = uncheckedSinceHeight + RELAY_UNREADABLE_STATUS_BLOCKS;
    if (currentHeight < height) return kept;
    const loss = { lossSats: entry.advanceSats, height, reason: "STATUS_UNREADABLE", detail: error.message };
    return { ...kept, observed: "unreadable", loss };
  }

  // Rows waiting for a reveal to return, or for bitcoind to answer, are checked once per block: nothing about them has to
  // be known sooner, and each check takes several RPC calls.
  const lastCheckedHeight = new WeakMap();
  function isCheckedThisBlock(entry, currentHeight) {
    const isWaiting = entry.missingSinceHeight !== undefined || entry.uncheckedSinceHeight !== undefined;
    return isWaiting && lastCheckedHeight.get(entry) === currentHeight;
  }

  // Every poll: settles each broadcast advance against chain replay. Credited advances leave the ledger, lost ones move
  // to the loss budget with an alert; only advances still undecided stay, so the ledger never fills with old relays.
  async function reconcileAdvanceLedger() {
    const currentHeight = await getHeight();
    lossGuard.setHeight(currentHeight);
    let changed = false;
    for (const entry of [...advanceLedger]) {
      if (isCheckedThisBlock(entry, currentHeight)) continue;
      lastCheckedHeight.set(entry, currentHeight);
      let settled;
      try {
        settled = await settleAdvance(entry, currentHeight);
      } catch (error) {
        settled = unreadableStatus(entry, currentHeight, error);
      }
      const row = advanceLedger.indexOf(entry);
      if (row === -1) continue;
      const { final = false, loss, ...fields } = settled ?? {};
      // Rows may stay longer than the loss window, so a loss is booked once and not again after it has left the window.
      const bookedLoss = loss && `${loss.reason}:${loss.lossSats}:${loss.height}`;
      // While the status cannot be read, what was booked before stands.
      if (loss && entry.bookedLoss !== bookedLoss) {
        lossGuard.recordLoss({ quoteId: entry.quoteId, revealTxid: entry.revealTxid, ...loss });
      } else if (!loss && fields.uncheckedSinceHeight === undefined) {
        lossGuard.forgetLoss(entry.quoteId);
      }
      if (final) {
        advanceLedger.splice(row, 1);
        releaseRevealReservations(entry.revealTxid);
      }
      const update = {
        observed: undefined,
        missingSinceHeight: undefined,
        cancelTxid: undefined,
        cancelFeeSats: undefined,
        uncheckedSinceHeight: undefined,
        ...fields,
        bookedLoss: bookedLoss ?? (fields.uncheckedSinceHeight === undefined ? undefined : entry.bookedLoss),
      };
      changed ||= final || Object.keys(update).some((key) => entry[key] !== update[key]);
      Object.assign(entry, update);
    }
    if (changed) await saveJournal();
  }

  // A decided reveal holds its notes no longer: spent ones are refused by the chain, and the others may be relayed again.
  function releaseRevealReservations(revealTxid) {
    for (const [nullifier, reservation] of reservedNullifiers) {
      if (reservation === `mempool:${revealTxid}`) reservedNullifiers.delete(nullifier);
    }
    pendingDetailsByTxid.delete(revealTxid);
  }

  async function reconcileMempoolReservations() {
    await retryUnreleasedInputs();
    const currentHeight = await getHeight();
    await promoteKnownCommits();
    await expireCommittedQuotes(currentHeight);
    await retryCommittedReveals(currentHeight);
    await sweepExpiredCarriers(currentHeight);
    const pendingTxids = new Set(
      [...reservedNullifiers.values()]
        .filter((reservation) => reservation.startsWith("mempool:"))
        .map((reservation) => reservation.slice("mempool:".length)),
    );
    for (const revealTxid of pendingTxids) {
      if (await isTransactionKnown(revealTxid)) continue;
      const pendingDetails = pendingDetailsByTxid.get(revealTxid);
      // A reservation is only released when neither phase is known: if the commit landed, the carrier the node
      // funded still waits for this reveal, so the nullifiers stay reserved until the reveal is retried or spent.
      if (!pendingDetails?.commitTxid || (await isTransactionKnown(pendingDetails.commitTxid))) continue;
      let allNullifiersUnspent = true;
      for (const [nullifier, reservation] of reservedNullifiers) {
        if (reservation !== `mempool:${revealTxid}`) continue;
        if (await isNullifierSpent(nullifier)) {
          allNullifiersUnspent = false;
          continue;
        }
        reservedNullifiers.delete(nullifier);
      }
      if (allNullifiersUnspent) {
        if (pendingDetails?.plan) await releaseInputs(pendingDetails.plan);
        pendingDetailsByTxid.delete(revealTxid);
      }
    }
    await saveJournal();
  }

  return Object.freeze({
    enabled: true,
    createQuote,
    cancelQuote,
    submit,
    retryReveal,
    reconcileMempoolReservations,
    reconcileAdvanceLedger,
    // { paused, exposureSats, lossSats }, for this node's own log and /status state; the amounts are never published.
    lossGuardStatus: lossGuard.status,
    restoreActiveQuotes,
    activeQuoteCount: () => [...quotes.values()].filter((state) => !isExpiredStatus(state.status)).length,
    async releaseConfirmedNullifiers(spentNullifiers) {
      const spent = new Set([...spentNullifiers].map(String));
      for (const [nullifier, reservation] of reservedNullifiers) {
        if (reservation.startsWith("mempool:") && spent.has(nullifier)) reservedNullifiers.delete(nullifier);
      }
      for (const [revealTxid, pendingDetails] of pendingDetailsByTxid) {
        const stillReserved = pendingDetails.nullifiers.some((nullifier) => reservedNullifiers.has(nullifier));
        if (!stillReserved) pendingDetailsByTxid.delete(revealTxid);
      }
      await saveJournal();
    },
  });
}

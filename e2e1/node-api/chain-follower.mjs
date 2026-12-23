// M5 node data API: follows one chain with a market chain state, applying each block in place and rolling back on a
// reorg. Records, per applied block, what the read-only endpoints serve: block hash, state root, the block's range of
// note-tree leaves and its protocol payloads. Everything recorded can be recomputed from the chain by any node.

import { ruleVersionsOf } from "../../packages/zsat-core/src/params/rule-versions.mjs";
import { assertPayloadRuleVersionAtMost } from "../../packages/zsat-core/src/encoding/payload-envelope.mjs";
import {
  NOTE_TREE_DEPTH,
  getMintStartHeight,
  MINT_REFERRAL_MODES,
  mintReferralModeFor,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { buildNoteTreeFrontier, noteTreeFrontierRoot } from "../../packages/zsat-core/src/rules/note-tree.mjs";
import { stateRootV2CacheFor } from "../../packages/zsat-core/src/state/state-root-v2-cache.mjs";
import { Bytes } from "../../packages/zsat-core/src/encoding/bytes.mjs";
import { decodeZsatPayload } from "../../packages/zsat-core/src/encoding/zsat-payload.mjs";
import {
  MINT_BODY_VERSIONS,
  mintBodyVersionForReferralMode,
} from "../../packages/zsat-core/src/encoding/mint-payload-v3.mjs";
import { MARKET_PAYLOAD_MAX_BYTES } from "../../packages/zsat-core/src/encoding/market-payload-types.mjs";
import { isRetryableFollowingError } from "./retryable-errors.mjs";
import { createExplorerBlockRecord } from "./explorer.mjs";
import { nextScanAcc, scanAccSeed } from "../src/scan-accumulator.mjs";

// The JSON text a record has on the wire (node-api/server.mjs jsonText): bigints as decimal strings.
function scanRecordJson(value) {
  return JSON.stringify(value, (key, item) => (typeof item === "bigint" ? item.toString() : item));
}

const MAX_PAYLOAD_FAILURE_LOGS_PER_BLOCK = 20;
const BLOCK_HASH_PATTERN = /^[0-9a-f]{64}$/;

// ENCODING.md: payload ciphertext fields are paired with proof output commitments in this table.
const PAYLOAD_CIPHERTEXT_OUTPUTS = Object.freeze({
  MINT: Object.freeze([
    { field: "buyerCiphertext", commitmentIndex: "mintRole", role: "buyer" },
    { field: "referral.referrerCiphertext", commitmentIndex: "mintRole", role: "referral" },
  ]),
  LIST: Object.freeze([{ field: "changeCiphertextHex", commitmentIndex: "last" }]),
  STAKE: Object.freeze([
    { field: "changeCiphertextHex", commitmentIndex: 0 },
    { field: "unstakeRecognitionCiphertextHex", commitmentIndex: 1 },
  ]),
  TRANSFER: Object.freeze([{ field: "ciphertextsHex", commitmentIndex: "same" }]),
  VOUCHER_BUY: Object.freeze([{ field: "buyerCiphertextHex", commitmentIndex: "event" }]),
});

// The empty note tree's root (core's convention), computed once.
let emptyNoteRoot = null;

// The note-tree root a block record carries: the ledger's root, or the empty tree's root before the first leaf. A
// tree with leaves and no root is a ledger bug, never a block a wallet may skip checking.
async function blockNoteRoot(ledger) {
  if (ledger.noteTreeRoot !== undefined && ledger.noteTreeRoot !== null) return String(ledger.noteTreeRoot);
  if (ledger.noteCommitments.length > 0) throw new Error("note tree has leaves but no root");
  emptyNoteRoot ??= String(
    await noteTreeFrontierRoot({
      leafCount: 0,
      frontier: Array(NOTE_TREE_DEPTH).fill(null),
    }),
  );
  return emptyNoteRoot;
}

// The payloads a block record keeps for wallet scans. A payload over the protocol size limit is never kept, and neither
// is one no rule can decode unless a note commitment came from its transaction (a wallet scan reports that case to the
// user). Without this, anyone who pays for a few large junk transactions could grow one block's record past the API
// response cap and stop every wallet's scan.
function payloadsOf(block, commitmentSources, decoding) {
  const sourceTxids = new Set();
  for (const source of commitmentSources.values()) sourceTxids.add(String(source.txid).toLowerCase());
  const payloads = [];
  block.transactions.forEach((tx, txIndex) => {
    const payloadHex = tx.marketPayloadHex ?? tx.zsat_payload_hex;
    if (typeof payloadHex !== "string" || payloadHex.length === 0) return;
    if (payloadHex.length > MARKET_PAYLOAD_MAX_BYTES * 2) return;
    const txid = String(tx.txid).toLowerCase();
    if (!sourceTxids.has(txid) && !isDecodablePayloadHex(payloadHex, decoding)) return;
    payloads.push({ txid, txIndex, payloadHex: payloadHex.toLowerCase() });
  });
  return payloads;
}

function isDecodablePayloadHex(payloadHex, decoding) {
  if (!/^(?:[0-9a-f]{2})+$/i.test(payloadHex)) return false;
  try {
    decodeFollowedPayload(Bytes.from(payloadHex, "hex"), decoding);
    return true;
  } catch {
    return false;
  }
}

function assertBlockHash(hash, height) {
  if (typeof hash !== "string" || !BLOCK_HASH_PATTERN.test(hash)) {
    throw new TypeError(`block source returned an invalid hash for height ${height}`);
  }
}

/**
 * blockSource: { getTipHeight(), getBlockHash(height), getMarketBlock(height) }, all async. getMarketBlock returns
 * a market block ({ height, hash, transactions }) as produced by the chain extractor. A chain state restored from a
 * checkpoint passes checkpointHash, the hash of its tip block, so a reorg below the first followed block is caught.
 */
// refundLot always records the transaction that spent the lot's anchor; a refund without it is a ledger bug.
function requiredSpendingTxid(refund) {
  if (typeof refund.spendingTxid !== "string") {
    throw new Error(`refund for ${refund.listingId}:${refund.lotIndex} has no spending txid`);
  }
  return refund.spendingTxid.toLowerCase();
}

// mintBodyVersion: the MINT body this node's referral mode accepts (mintBodyVersionForReferralMode); body v4 by default.
// maxRuleVersion: the highest header rule version this node's network reads; it has no default.
export function buildCommitmentSources(
  events,
  refunds,
  transactions = [],
  stakes = null,
  listings = null,
  { mintBodyVersion = MINT_BODY_VERSIONS.NOTE_REFERRAL, maxRuleVersion } = {},
) {
  if (!Number.isSafeInteger(maxRuleVersion)) {
    throw new TypeError("commitment sources need the network's highest rule version");
  }
  if (stakes !== null && !(stakes instanceof Map)) {
    throw Object.assign(new TypeError("commitment source stakes must be a Map"), {
      code: "COMMITMENT_SOURCE_STAKES_INVALID",
    });
  }
  if (listings !== null && !(listings instanceof Map)) {
    throw Object.assign(new TypeError("commitment source listings must be a Map"), {
      code: "COMMITMENT_SOURCE_LISTINGS_INVALID",
    });
  }
  const commitmentSources = new Map();
  const failedPayloadTxids = new Set();
  const allEvents = [...events].sort((left, right) => (left.txIndex ?? -1) - (right.txIndex ?? -1));
  // Every payload is decoded, accepted or not: payloadDecodeFailureCount counts the block's undecodable payloads.
  const payloadsByTxid = decodePublicPayloads(transactions, failedPayloadTxids, { mintBodyVersion, maxRuleVersion });
  // A transaction's payload speaks for its notes only when replay accepted an event of the payload's own type for it.
  // Any transaction can repeat another one's commitments with ciphertexts of its own; read from a rejected one, they
  // would replace that note's source and ciphertext.
  const payloadTxids = new Set();
  for (const event of allEvents) {
    const txid = eventTxid(event);
    if (event.accepted === true && event.type === payloadsByTxid.get(txid)?.type) payloadTxids.add(txid);
  }
  // Every event of such a transaction is read in the old order, its rejected ones included: in a TRANSFER that also
  // spends a listing anchor, the anchor's rejected UNKNOWN event comes last and names the outputs UNKNOWN. That is kept
  // so that records stay byte for byte those of nodes before this change (and scanAcc with them); do not "correct" it
  // here. Of any other transaction only accepted events count, and only with the commitments replay computed for them.
  const orderedEvents = allEvents.filter((event) => payloadTxids.has(eventTxid(event)) || event.accepted === true);
  const trustedPayloads = new Map([...payloadsByTxid].filter(([txid]) => payloadTxids.has(txid)));
  const payloadCommitments = publicPayloadCommitments(trustedPayloads);
  const payloadCiphertexts = publicPayloadCiphertexts(trustedPayloads, payloadCommitments, allEvents);
  for (const event of orderedEvents) {
    const txid = eventTxid(event);
    const ownPayload = payloadTxids.has(txid);
    const eventCommitments = [
      // Not from the payload of a transaction that is not ownPayload; an accepted event's own outputCommitments are the
      // public inputs its proof was verified with.
      ...(ownPayload
        ? (payloadCommitments.get(txid) ?? event.outputCommitments ?? [])
        : (event.outputCommitments ?? [])),
      event.buyerNoteCommitment,
      event.referralNoteCommitment,
      event.noteCommitment,
      event.claimNote?.commitment,
    ].filter((commitment) => commitment !== null && commitment !== undefined);
    for (const commitment of eventCommitments) {
      // Provenance fields are taken from public payload facts, not private replay note openings.
      // Include the source facts needed when a paged wallet scan starts after the BUY, STAKE, or LIST block.
      const sourceData = {};
      // The ciphertext from this event's own transaction, never from another one naming the same commitment.
      const ciphertextHex = payloadCiphertexts.get(txid)?.get(String(commitment));
      if (event.type === "MINT") {
        sourceData.role = String(commitment) === String(event.buyerNoteCommitment) ? "buyer" : "referral";
      }
      if (event.type === "BUY") {
        sourceData.listingTxid = String(event.listingId).toLowerCase();
        sourceData.lotIndex = event.lotIndex;
        const buyPayload = trustedPayloads.get(txid);
        if (buyPayload?.buyerPk !== undefined && buyPayload?.buyerKeyIndex !== undefined) {
          sourceData.buyerPk = String(buyPayload.buyerPk);
          sourceData.buyerKeyIndex = String(buyPayload.buyerKeyIndex);
          sourceData.valueAtomic = String(event.valueAtomic);
        }
        // Display only: the lot's unit price as its LIST recorded it. Wallets never use it to recognize a note.
        const soldLot = listings?.get(sourceData.listingTxid)?.lots?.[event.lotIndex];
        if (Number.isSafeInteger(soldLot?.unitPriceSats)) sourceData.unitPriceSats = String(soldLot.unitPriceSats);
      }
      if (event.type === "UNSTAKE_RELEASE") {
        const stake = stakes?.get(String(event.stakeTxid).toLowerCase());
        if (stake) {
          sourceData.unstakeRefundPk = String(stake.unstakeRefundPk);
          sourceData.stakeAtomic = String(stake.stakeAtomic);
        }
      }
      if (event.type === "STAKE") {
        const stake = stakes?.get(txid);
        // scan-integrity-v2 §B-b: expose the refund identity so a wallet can extend its derivation gap.
        if (stake) sourceData.unstakeRefundPk = String(stake.unstakeRefundPk);
      }
      commitmentSources.set(String(commitment), {
        txid,
        type: String(event.type),
        ...(ciphertextHex ? { ciphertextHex } : {}),
        ...(failedPayloadTxids.has(txid) ? { payloadDecodeFailure: true } : {}),
        ...(Object.keys(sourceData).length > 0 ? { sourceData } : {}),
        ...(Number.isSafeInteger(event.txIndex) ? { txIndex: event.txIndex } : {}),
      });
    }
  }
  for (const refund of refunds) {
    // LIST seller-recognition ciphertext belongs to this later REFUND note, not a LIST tree output.
    const listing = listings?.get(String(refund.listingTxid).toLowerCase());
    const sourceData = listing
      ? {
          listingTxid: String(refund.listingTxid).toLowerCase(),
          lotIndex: refund.lotIndex,
          sellerRefundPk: String(listing.sellerRefundPk),
          sellerRefundViewPkHex: String(listing.sellerRefundViewPkHex),
          sellerRecognitionCiphertextHex: String(listing.sellerRecognitionCiphertextHex),
          shareTableAtomic: listing.lots.map((lot) => String(lot.valueAtomic)),
        }
      : undefined;
    commitmentSources.set(String(refund.commitment), {
      txid: requiredSpendingTxid(refund),
      type: "REFUND",
      ...(sourceData ? { sourceData } : {}),
    });
  }
  Object.defineProperty(commitmentSources, "payloadDecodeFailureCount", {
    value: failedPayloadTxids.size,
  });
  return commitmentSources;
}

function eventTxid(event) {
  return String(event.txid ?? event.stakeTxid ?? "").toLowerCase();
}

// A payload as this node's referral mode reads it: a MINT with the other mode's body (v4 / v5) is undecodable here,
// as it is to a node that predates body v5 (review 23 H-1, M-4). Block records (payloads, payloadDecodeFailureCount,
// scanAcc) on a network with the original rule therefore stay what they were before v5 existed.
function decodeFollowedPayload(bytes, { mintBodyVersion, maxRuleVersion }) {
  assertPayloadRuleVersionAtMost(bytes, maxRuleVersion);
  const payload = decodeZsatPayload(bytes);
  if (payload?.type === "MINT" && payload.encodingVersion !== mintBodyVersion) {
    throw new TypeError(`MINT body v${payload.encodingVersion} is not read under this referral mode`);
  }
  return payload;
}

function decodePublicPayloads(transactions, failedPayloadTxids, decoding) {
  const payloadsByTxid = new Map();
  for (const transaction of transactions) {
    const txid = String(transaction.txid ?? "").toLowerCase();
    const payloadHex = transaction.marketPayloadHex ?? transaction.zsat_payload_hex;
    if (typeof payloadHex !== "string" || payloadHex.length === 0) continue;
    try {
      if (payloadHex.length > MARKET_PAYLOAD_MAX_BYTES * 2)
        throw new RangeError("payload exceeds the protocol size limit");
      if (!/^(?:[0-9a-f]{2})+$/i.test(payloadHex)) throw new TypeError("payload is not canonical hexadecimal");
      payloadsByTxid.set(txid, decodeFollowedPayload(Bytes.from(payloadHex, "hex"), decoding));
    } catch {
      // Anyone can pay for junk payloads, so the log is capped per block; the count stays in the block record.
      if (failedPayloadTxids.size < MAX_PAYLOAD_FAILURE_LOGS_PER_BLOCK) {
        console.warn(`commitment payload could not be decoded for ${txid}`);
      }
      failedPayloadTxids.add(txid);
    }
  }
  return payloadsByTxid;
}

// The ciphertexts each transaction's payload carries, by txid and then by note commitment.
function publicPayloadCiphertexts(payloadsByTxid, commitmentsByTxid, events) {
  const ciphertextsByTxid = new Map();
  for (const [txid, payload] of payloadsByTxid) {
    const ciphertextsByCommitment = new Map();
    ciphertextsByTxid.set(txid, ciphertextsByCommitment);
    const descriptors = PAYLOAD_CIPHERTEXT_OUTPUTS[payload.type] ?? [];
    const commitments = commitmentsByTxid.get(txid) ?? [];
    for (const descriptor of descriptors) {
      if (descriptor.commitmentIndex === "mintRole") {
        const matchingEvent = events.find((candidate) => String(candidate.txid ?? "").toLowerCase() === txid);
        const commitment =
          descriptor.role === "buyer" ? matchingEvent?.buyerNoteCommitment : matchingEvent?.referralNoteCommitment;
        const ciphertextHex = descriptor.field.split(".").reduce((value, key) => value?.[key], payload);
        if (commitment !== undefined && ciphertextHex instanceof Uint8Array) {
          ciphertextsByCommitment.set(String(commitment), Bytes.from(ciphertextHex).toString("hex"));
        }
        continue;
      }
      if (descriptor.commitmentIndex === "event") {
        const event = events.find((candidate) => String(candidate.txid ?? "").toLowerCase() === txid);
        const commitment = event?.buyerNoteCommitment;
        const ciphertextHex = payload[descriptor.field];
        if (commitment !== undefined && typeof ciphertextHex === "string") {
          ciphertextsByCommitment.set(String(commitment), ciphertextHex);
        }
        continue;
      }
      if (descriptor.commitmentIndex === "same" && Array.isArray(payload[descriptor.field])) {
        payload[descriptor.field].forEach((ciphertextHex, outputIndex) => {
          const commitment = commitments[outputIndex];
          if (typeof commitment === "string" && typeof ciphertextHex === "string") {
            ciphertextsByCommitment.set(commitment, ciphertextHex);
          }
        });
        continue;
      }
      const outputIndex = descriptor.commitmentIndex === "last" ? commitments.length - 1 : descriptor.commitmentIndex;
      const commitment = commitments[outputIndex];
      const ciphertextHex = payload[descriptor.field];
      if (typeof commitment === "string" && typeof ciphertextHex === "string") {
        ciphertextsByCommitment.set(commitment, ciphertextHex);
      }
    }
  }
  return ciphertextsByTxid;
}

function publicPayloadCommitments(payloadsByTxid) {
  const commitmentsByTxid = new Map();
  for (const [txid, payload] of payloadsByTxid) {
    const outputCommitments =
      payload.type === "TRANSFER"
        ? payload.outputCommitments
        : payload.type === "LIST"
          ? payload.listingProof?.outputCommitments
          : payload.type === "STAKE"
            ? payload.stakeProof?.outputCommitments
            : undefined;
    if (Array.isArray(outputCommitments)) commitmentsByTxid.set(txid, outputCommitments.map(String));
  }
  return commitmentsByTxid;
}

export function createChainFollower({
  chainState,
  blockSource,
  checkpointHash = null,
  deferCheckpointHash = false,
  spendIndex = null,
  // What replay credited to this node's own relays (relay-voucher-index.mjs); only a relay node has one.
  relayVoucherIndex = null,
  network = null,
  // The node's MINT referral mode (mintReferralModeFor(config)); by default the network's own mode.
  referralMode = null,
  // The scanAcc step (nextScanAcc) and where its errors go; tests replace them.
  scanAccStep = nextScanAcc,
  logScanAccError = (message) => console.error(`zerosats node: ${message}`),
}) {
  if (!chainState || typeof chainState.apply !== "function" || typeof chainState.rollbackTo !== "function") {
    throw new TypeError("chain follower requires a market chain state");
  }
  for (const method of ["getTipHeight", "getBlockHash", "getMarketBlock"]) {
    if (typeof blockSource?.[method] !== "function") throw new TypeError(`block source must provide ${method}`);
  }
  const mintBodyVersion = mintBodyVersionForReferralMode(
    referralMode ??
      (network === null ? MINT_REFERRAL_MODES.ZSAT_NOTE_V1 : mintReferralModeFor({ protocol: { network } })),
  );
  const blockRecords = new Map();
  const explorerTransactionIndex = new Map();
  const explorerSeriesCache = new Map();
  const commitmentLeafIndex = new Map();
  const firstRecordedHeight = chainState.height + 1;
  // Records carry scanAcc only when they start at the network's consensus replay height (the MINT start height),
  // where every node starts: a follower restored from a checkpoint above it could not know the value there.
  const scanAccStartHeight =
    network !== null && firstRecordedHeight === getMintStartHeight(network) ? firstRecordedHeight : null;
  let scanAccStoppedAtHeight = null;
  let hasCheckpoint = firstRecordedHeight === 0 || !deferCheckpointHash;
  if (firstRecordedHeight > 0 && deferCheckpointHash && checkpointHash !== null) {
    throw new TypeError("deferred checkpoint follower cannot start with a checkpoint hash");
  }
  if (firstRecordedHeight > 0 && !deferCheckpointHash) assertBlockHash(checkpointHash, chainState.height);
  // The block apply or rollback in flight; readers wait for it so they never see a half-applied block.
  let blockInFlight = null;
  let syncInFlight = null;
  let stoppedReason = null;
  let stoppedAtHeight = null;

  async function mutateOneStep(operation) {
    blockInFlight = operation();
    try {
      return await blockInFlight;
    } finally {
      blockInFlight = null;
    }
  }

  function indexNewCommitments(fromLeafIndex) {
    const commitments = chainState.ledger.noteCommitments;
    for (let leafIndex = fromLeafIndex; leafIndex < commitments.length; leafIndex++) {
      const commitment = String(commitments[leafIndex]);
      // A commitment that repeats keeps its first position; that is the leaf a wallet can still prove.
      if (!commitmentLeafIndex.has(commitment)) commitmentLeafIndex.set(commitment, leafIndex);
    }
  }

  function dropRecordsAbove(height) {
    explorerSeriesCache.clear();
    for (const recordedHeight of [...blockRecords.keys()]) {
      if (recordedHeight > height) {
        const record = blockRecords.get(recordedHeight);
        for (const transaction of record.explorer?.transactions ?? []) {
          explorerTransactionIndex.delete(transaction.txid);
        }
        blockRecords.delete(recordedHeight);
      }
    }
    spendIndex?.dropAbove(height);
    relayVoucherIndex?.dropAbove(height);
    const leafCount = chainState.ledger.noteCommitments.length;
    for (const [commitment, leafIndex] of commitmentLeafIndex) {
      if (leafIndex >= leafCount) commitmentLeafIndex.delete(commitment);
    }
  }

  // Wallet scan v2: the running scan hash after the record at `height` (scan-accumulator.mjs), over the record as
  // /notes/scan sends it. The block at the network's consensus replay height starts from the network's seed.
  function recordScanAcc(height, record) {
    const { explorer, ...scanRecord } = record;
    const previous = height === scanAccStartHeight ? scanAccSeed(network) : blockRecords.get(height - 1)?.scanAcc;
    if (previous === undefined) throw new Error(`scanAcc of block ${height - 1} is missing`);
    return scanAccStep(previous, JSON.parse(scanRecordJson(scanRecord)));
  }

  async function remoteHashMatches(height, localHash) {
    const remoteHash = await blockSource.getBlockHash(height);
    assertBlockHash(remoteHash, height);
    return remoteHash === localHash;
  }

  // Highest local height still on the source chain. Blocks above the source tip count as reorged out.
  async function findForkHeight(tipHeight) {
    let height = Math.min(chainState.height, tipHeight);
    while (height >= firstRecordedHeight) {
      if (await remoteHashMatches(height, blockRecords.get(height).hash)) return height;
      height -= 1;
    }
    if (firstRecordedHeight === 0) return height;
    if (height === firstRecordedHeight - 1 && (await remoteHashMatches(height, checkpointHash))) return height;
    throw new RangeError(`reorg reaches below the checkpoint at height ${height}`);
  }

  // The hash the follower holds for height: its own record, or the checkpoint it was restored from.
  function appliedHash(height) {
    if (blockRecords.has(height)) return blockRecords.get(height).hash;
    return height === firstRecordedHeight - 1 ? checkpointHash : null;
  }

  // Returns false, without applying, when the block does not extend the block applied below it: the chain changed
  // during this pass, and the next pass finds the fork.
  async function applyNextBlock(height) {
    const block = await blockSource.getMarketBlock(height);
    if (!block || block.height !== height) throw new RangeError(`block source returned the wrong block for ${height}`);
    assertBlockHash(block.hash, height);
    const parentHash = appliedHash(height - 1);
    if (parentHash !== null && block.previous_hash !== parentHash) return false;
    // The block, its record and its index entries form one step, so a reader never sees one without the others.
    await mutateOneStep(async () => {
      const firstLeafIndex = chainState.ledger.noteCommitments.length;
      const frontierBefore =
        chainState.ledger.noteTreeFrontier && chainState.ledger.noteTreeLeafCount === firstLeafIndex
          ? chainState.ledger.noteTreeFrontier.slice()
          : (await buildNoteTreeFrontier(chainState.ledger.noteCommitments.map(String))).frontier;
      const previousNoteRoot = String(
        chainState.ledger.noteTreeRoot ??
          (await noteTreeFrontierRoot({
            leafCount: firstLeafIndex,
            frontier: frontierBefore,
          })),
      );
      const firstRefundIndex = chainState.ledger.refundLedger.length;
      relayVoucherIndex?.beforeBlock(chainState.nodeLedger);
      await chainState.apply(block);
      let noteRoot;
      try {
        noteRoot = await blockNoteRoot(chainState.ledger);
      } catch (error) {
        // Undo the block so the chain state never runs ahead of its records.
        await chainState.rollbackTo(height - 1);
        throw error;
      }
      const events = chainState.lastBlockEvents ?? [];
      const refunds = chainState.ledger.refundLedger.slice(firstRefundIndex).map((refund) => ({
        listingTxid: String(refund.listingId).toLowerCase(),
        lotIndex: refund.lotIndex,
        spendingTxid: requiredSpendingTxid(refund),
        commitment: String(refund.commitment),
      }));
      const orderedEvents = [...events].sort((left, right) => (left.txIndex ?? -1) - (right.txIndex ?? -1));
      const nullifiers = orderedEvents
        .filter((event) => event.accepted === true)
        .flatMap((event) => (event.nullifiers ?? []).map((nullifier) => String(nullifier)));
      const decoding = {
        mintBodyVersion,
        maxRuleVersion: ruleVersionsOf(chainState.nodeLedger).maxSupportedVersion,
      };
      const commitmentSources = buildCommitmentSources(
        orderedEvents,
        refunds,
        block.transactions,
        chainState.nodeLedger.stakes,
        chainState.ledger.listings,
        decoding,
      );
      const mints = orderedEvents
        .filter((event) => event.type === "MINT" && event.accepted === true && event.buyerPk !== undefined)
        .map((event) => ({
          txid: String(event.txid).toLowerCase(),
          buyerPk: String(event.buyerPk),
          rewardOwnerPk: event.rewardOwnerPk == null ? null : String(event.rewardOwnerPk),
          rewardRole: event.rewardRole ?? null,
          rewardValueAtomic: event.rewardValueAtomic == null ? null : String(event.rewardValueAtomic),
          rewardCredits: event.rewardCredits == null ? null : String(event.rewardCredits),
          shares: String(event.mintedShares),
          stage: event.stage,
          totalPriceSats: String(event.totalPriceSats),
          allocatedAtomic: String(event.allocatedAtomic),
          entitlementIds: [...(event.entitlementIds ?? [])].map(String),
          // "btc-10pct" only (absent under the original rule, so its block rows are unchanged): the BTC referral.
          ...(event.referralSats === undefined
            ? {}
            : {
                referralSats: String(event.referralSats),
                referralPaidSats: String(event.referralPaidSats),
                referrerPk:
                  event.referralPaidSats !== "0" && event.referrerPk != null ? String(event.referrerPk) : null,
                referralPayoutScriptHex: event.referralPayoutScriptHex ?? null,
                referralIgnoredReason: event.referralIgnoredReason ?? null,
              }),
        }));
      const claims = [];
      for (const event of orderedEvents) {
        if (event.type !== "CLAIM" || event.accepted !== true) continue;
        const entitlementIds = [...(event.records ?? [])].map(String);
        claims.push({
          txid: String(event.txid).toLowerCase(),
          entitlementIds,
          ...(event.claimNote ? { note: { ...event.claimNote } } : {}),
        });
      }
      const blockHash = String(block.hash).toLowerCase();
      const explorer = createExplorerBlockRecord({
        block,
        events: orderedEvents,
        ledger: chainState.ledger,
        nodeLedger: chainState.nodeLedger,
        height,
        blockHash,
        stateRoot: chainState.stateRoot,
      });
      const record = {
        height,
        hash: block.hash,
        stateRoot: chainState.stateRoot,
        stateRootGroupRoots: { ...stateRootV2CacheFor(chainState.ledger).groupRoots },
        firstLeafIndex,
        // scan-integrity-v2 §A1: the starting frontier lets a paged scan verify blocks beyond height zero.
        frontier: frontierBefore,
        previousNoteRoot,
        leafCount: chainState.ledger.noteCommitments.length - firstLeafIndex,
        // The block's new note-tree leaves in insertion order and the tree root after them, so a wallet can keep the
        // tree itself and never ask a node for the path of its own note.
        leaves: chainState.ledger.noteCommitments.slice(firstLeafIndex).map(String),
        newCommitments: chainState.ledger.noteCommitments.slice(firstLeafIndex).map((commitment, offset) => ({
          leafIndex: firstLeafIndex + offset,
          commitment: String(commitment),
          ...(commitmentSources.get(String(commitment)) ?? {
            txid: null,
            type: "UNKNOWN",
          }),
        })),
        payloadDecodeFailureCount: commitmentSources.payloadDecodeFailureCount,
        noteRoot,
        payloads: payloadsOf(block, commitmentSources, decoding),
        refunds,
        nullifiers,
        mints,
        claims,
        explorer,
      };
      if (scanAccStartHeight !== null && scanAccStoppedAtHeight === null) {
        // scanAcc is an API value, never a reason to stop following (Fable M-1): on any error the node logs once and
        // carries no scanAcc from this height on, as a node restored from a checkpoint, until it restarts and replays.
        try {
          record.scanAcc = recordScanAcc(height, record);
        } catch (error) {
          scanAccStoppedAtHeight = height;
          logScanAccError(
            `scanAcc stopped at height ${height}; /notes/scan-commitment answers 404 from here: ${error}`,
          );
        }
      }
      blockRecords.set(height, record);
      for (const transaction of explorer.transactions) {
        explorerTransactionIndex.set(transaction.txid, { height, transaction });
      }
      spendIndex?.addBlock(height, block.transactions);
      relayVoucherIndex?.addBlock(height, {
        events: orderedEvents,
        transactions: block.transactions,
        nodeLedger: chainState.nodeLedger,
      });
      indexNewCommitments(firstLeafIndex);
    });
    return true;
  }

  async function syncOnce() {
    const tipHeight = await blockSource.getTipHeight();
    if (!Number.isSafeInteger(tipHeight) || tipHeight < -1) throw new TypeError("block source tip height is invalid");
    const forkHeight = await findForkHeight(tipHeight);
    if (forkHeight < chainState.height) {
      await mutateOneStep(async () => {
        await chainState.rollbackTo(forkHeight);
        dropRecordsAbove(forkHeight);
      });
    }
    for (let height = chainState.height + 1; height <= tipHeight; height++) {
      if (!(await applyNextBlock(height))) break;
    }
    return chainState.height;
  }

  return {
    get height() {
      return chainState.height;
    },
    // Internal detail for the operator's journal; the public status reports only that following stopped and where.
    get stoppedReason() {
      return stoppedReason;
    },
    get stoppedAtHeight() {
      return stoppedAtHeight;
    },
    // Wallet scan v2: the height from which records carry no scanAcc after an error (Fable M-1); null otherwise.
    get scanAccStoppedAtHeight() {
      return scanAccStoppedAtHeight;
    },
    setCheckpointHash(hash) {
      if (firstRecordedHeight === 0) {
        if (hash !== null) throw new TypeError("height-zero follower does not accept a checkpoint hash");
        return;
      }
      assertBlockHash(hash, chainState.height);
      if (hasCheckpoint && checkpointHash !== hash) {
        throw new TypeError("chain follower checkpoint hash is already bound");
      }
      checkpointHash = hash;
      hasCheckpoint = true;
    },
    // Brings the chain state to the source tip. Fatal errors stop the follower; retryable source errors leave it live.
    async sync() {
      if (!hasCheckpoint) throw new Error("chain follower is waiting for its checkpoint hash");
      if (stoppedReason) throw new Error(`chain follower stopped: ${stoppedReason}`);
      if (syncInFlight) return syncInFlight;
      syncInFlight = syncOnce()
        .catch((error) => {
          if (!isRetryableFollowingError(error)) {
            stoppedReason = error.message;
            stoppedAtHeight = chainState.height;
          }
          throw error;
        })
        .finally(() => {
          syncInFlight = null;
        });
      return syncInFlight;
    },
    // Runs a synchronous reader between blocks, never while a block is half applied. A failed step is reported by
    // sync(); the reader then sees the last consistent state.
    async read(reader) {
      while (blockInFlight) {
        try {
          await blockInFlight;
        } catch {
          // The failure is surfaced through sync() and stoppedReason; the reader only waits for the step to end.
        }
      }
      return reader({
        ledger: chainState.ledger,
        nodeLedger: chainState.nodeLedger,
        height: chainState.height,
        stateRoot: chainState.stateRoot,
        firstRecordedHeight,
        blockRecords,
        explorerTransactionIndex,
        explorerSeriesCache,
        commitmentLeafIndex,
        spendIndex,
      });
    },
  };
}

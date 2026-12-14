// What chain replay made of the confirmed transactions that name this node's relay payout script: accepted or not, and
// how many vouchers it credited. Replay's events do not say whether accountVoucherCredits credited the node (it credits
// nothing when the stake is not valid in that block), so the index compares the stake's vouchersOwed before and after
// each block. It reads the replayed state only: no consensus data, not part of any state root, rebuilt on every start.
import { decodeZsatPayload } from "../../packages/zsat-core/src/encoding/zsat-payload.mjs";

const RELAYED_TYPES = new Set(["TRANSFER", "LIST"]);

function owedTo(nodeLedger, payoutScriptHex) {
  let total = 0n;
  for (const stake of nodeLedger.stakes.values()) {
    if (String(stake.nodePayoutScriptHex).toLowerCase() === payoutScriptHex) total += BigInt(stake.vouchersOwed ?? "0");
  }
  return total;
}

const sum = (entries) => entries.reduce((total, entry) => total + entry.credits, 0n);

/**
 * Which of a block's accepted relays, in block order, were credited when `credited` vouchers were added in all; null
 * when the total does not decide it. Crediting is all or nothing per transaction and follows the stake's validity,
 * which a DIGEST or an UNSTAKE inside the block can switch once: then the credited ones are the first or the last ones.
 */
export function creditedRelays(entries, credited) {
  const candidates = new Set();
  for (let count = 0; count <= entries.length; count += 1) {
    if (sum(entries.slice(0, count)) === credited) candidates.add(`0:${count}`);
    if (sum(entries.slice(count)) === credited) candidates.add(`${count}:${entries.length}`);
  }
  const ranges = [...candidates]
    .map((range) => range.split(":").map(Number))
    .map(([from, to]) => entries.slice(from, to).map((entry) => entry.txid));
  const distinct = new Set(ranges.map((txids) => txids.join(",")));
  return distinct.size === 1 ? new Set(ranges[0]) : null;
}

export function createRelayVoucherIndex({ payoutScriptHex, log = (message) => process.stderr.write(`${message}\n`) }) {
  if (typeof payoutScriptHex !== "string" || payoutScriptHex !== payoutScriptHex.toLowerCase()) {
    throw new TypeError("relay voucher index requires the node's canonical payout script");
  }
  const outcomes = new Map();
  const failedHeights = new Set();
  let owedBefore = null;

  function recordBlock(height, { events, transactions, nodeLedger }) {
    if (owedBefore === null) throw new Error("the block's starting voucher count was not read");
    const credited = owedTo(nodeLedger, payoutScriptHex) - owedBefore;
    const accepted = [];
    const eventByTxid = new Map(
      events.filter((event) => RELAYED_TYPES.has(event.type)).map((event) => [String(event.txid).toLowerCase(), event]),
    );
    for (const transaction of transactions) {
      const payloadHex = String(transaction.marketPayloadHex ?? transaction.zsat_payload_hex ?? "").toLowerCase();
      const txid = String(transaction.txid).toLowerCase();
      const event = eventByTxid.get(txid);
      // The script's bytes are in every payload that names it, so nobody else's payload is decoded here.
      if (!event || !payloadHex.includes(payoutScriptHex)) continue;
      if (event.accepted !== true) {
        outcomes.set(txid, { height, accepted: false, creditedVouchers: "0", reason: event.reason });
        continue;
      }
      const payload = decodeZsatPayload(Buffer.from(payloadHex, "hex"));
      if (String(payload.relayNodePayoutScriptHex).toLowerCase() !== payoutScriptHex) continue;
      const credits = BigInt(payload.creditsSpent ?? 0);
      // Anyone may name this node in a self-paid payload that spends no voucher. Replay credits nothing for it, and
      // among the relays below it would only make "which ones were credited" ambiguous.
      if (credits > 0n) accepted.push({ txid, credits });
      else outcomes.set(txid, { height, accepted: true, creditedVouchers: "0", reason: "it spends no voucher" });
    }
    const creditedTxids = creditedRelays(accepted, credited);
    if (creditedTxids === null && accepted.length > 0) {
      log(`zerosats relay: ${credited} vouchers credited in block ${height} cannot be matched to its relays`);
    }
    for (const { txid, credits } of accepted) {
      const isCredited = creditedTxids?.has(txid) === true;
      outcomes.set(txid, {
        height,
        accepted: true,
        creditedVouchers: isCredited ? credits.toString() : "0",
        ...(creditedTxids === null ? { reason: "credit in this block is ambiguous" } : {}),
      });
    }
  }

  return Object.freeze({
    /** Before a block is applied. Like addBlock it never throws: bookkeeping must not stop chain following. */
    beforeBlock(nodeLedger) {
      try {
        owedBefore = owedTo(nodeLedger, payoutScriptHex);
      } catch (error) {
        owedBefore = null;
        log(`zerosats relay: voucher count not read: ${error.message}`);
      }
    },
    addBlock(height, block) {
      try {
        recordBlock(height, block);
      } catch (error) {
        failedHeights.add(height);
        log(`zerosats relay: voucher credits of block ${height} not indexed: ${error.message}`);
      }
      owedBefore = null;
    },
    dropAbove(height) {
      for (const [txid, outcome] of outcomes) if (outcome.height > height) outcomes.delete(txid);
      for (const failed of failedHeights) if (failed > height) failedHeights.delete(failed);
    },
    /** Null when no replayed block holds the reveal. Throws when a block failed to index: it might be that one. */
    outcome(revealTxid) {
      const outcome = outcomes.get(revealTxid);
      if (outcome) return outcome;
      if (failedHeights.size > 0) throw new Error(`blocks ${[...failedHeights].join(", ")} are not indexed`);
      return null;
    },
  });
}

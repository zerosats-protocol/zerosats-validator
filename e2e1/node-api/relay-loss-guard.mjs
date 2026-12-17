// The relay's stop-loss. One note can be relayed through two nodes at the same moment; chain
// replay accepts one of the two reveals and the other node has paid the fees for nothing. No node can rule that out
// alone, so each node bounds it: advances it has promised or broadcast and not yet seen credited (exposure) stay under
// maxOutstandingSats, and the advances lost in the last RELAY_LOSS_WINDOW_BLOCKS blocks plus that exposure stay under
// lossBudgetSats. Above either limit new quotes are refused; quotes already given are still carried out. A credited
// advance counts as zero: vouchers earned elsewhere never offset a loss.
import { relayError } from "../wallet-api/relay-rules.mjs";
import {
  RELAY_DEFAULT_LOSS_BUDGET_SATS,
  RELAY_DEFAULT_MAX_OUTSTANDING_SATS,
} from "../../packages/zsat-core/src/params/relay.mjs";

// About one day. Node policy, counted in blocks so that a restart or a wrong clock cannot change it.
export const RELAY_LOSS_WINDOW_BLOCKS = 144;
export const RELAY_OUTSTANDING_LIMIT = "RELAY_OUTSTANDING_LIMIT";
export const RELAY_LOSS_BUDGET_REACHED = "RELAY_LOSS_BUDGET_REACHED";

const CANONICAL_SATS = /^(0|[1-9][0-9]*)$/;

function assertLimit(value, label) {
  if (typeof value !== "bigint" || value < 0n) throw new TypeError(`${label} must be a nonnegative bigint of sats`);
}

function isLossRecord(record) {
  return (
    typeof record?.quoteId === "string" &&
    typeof record.lossSats === "string" &&
    CANONICAL_SATS.test(record.lossSats) &&
    Number.isSafeInteger(record.height)
  );
}

/**
 * exposureSats() returns the advances now at risk: quotes being carried out, quotes being created, and broadcast
 * advances chain replay has not settled. The quote service owns those; this module owns the losses and both limits.
 */
export function createRelayLossGuard({
  exposureSats,
  maxOutstandingSats = RELAY_DEFAULT_MAX_OUTSTANDING_SATS,
  lossBudgetSats = RELAY_DEFAULT_LOSS_BUDGET_SATS,
  logAlert = (message) => process.stderr.write(`${message}\n`),
}) {
  assertLimit(maxOutstandingSats, "maxOutstandingSats");
  assertLimit(lossBudgetSats, "lossBudgetSats");
  const losses = new Map();
  let height = 0;
  let pauseLogged = false;
  // The advance last refused for lack of room, so a node with a little room left still reports itself as paused.
  let refusedAdvanceSats = 0n;

  // A null height is an unreadable restored record, until setHeight dates it.
  const isInWindow = (record) => record.height === null || record.height > height - RELAY_LOSS_WINDOW_BLOCKS;

  function lossSats() {
    let total = 0n;
    for (const record of losses.values()) if (isInWindow(record)) total += BigInt(record.lossSats);
    return total;
  }

  // Why an advance of `advanceSats` does not fit, or null. Zero asks whether any advance at all can still fit.
  function refusal(advanceSats) {
    const outstanding = exposureSats();
    const needed = advanceSats > 0n ? advanceSats : 1n;
    if (outstanding + needed > maxOutstandingSats) return RELAY_OUTSTANDING_LIMIT;
    if (lossSats() + outstanding + needed > lossBudgetSats) return RELAY_LOSS_BUDGET_REACHED;
    return null;
  }

  return Object.freeze({
    setHeight(currentHeight) {
      height = currentHeight;
      for (const [quoteId, record] of losses) {
        record.height ??= currentHeight;
        if (!isInWindow(record)) losses.delete(quoteId);
      }
    },
    // Throws when an advance of `advanceSats` (0n before funding, when the amount is unknown) does not fit. The caller
    // counts an admitted advance in exposureSats() before its next await.
    assertRoomFor(advanceSats) {
      const code = refusal(advanceSats);
      if (!code) return;
      refusedAdvanceSats = advanceSats;
      if (!pauseLogged) {
        pauseLogged = true;
        logAlert(
          `zerosats relay ALERT: new quotes paused (${code}): ${exposureSats()} sats outstanding of ` +
            `${maxOutstandingSats}, ${lossSats()} sats lost in ${RELAY_LOSS_WINDOW_BLOCKS} blocks, budget ` +
            `${lossBudgetSats}; quotes already given are still carried out`,
        );
      }
      throw relayError(code, "the relay has reached its limit of unrecovered advances");
    },
    recordQuoteCreated() {
      if (pauseLogged) logAlert("zerosats relay: new quotes resumed");
      pauseLogged = false;
      refusedAdvanceSats = 0n;
    },
    // One loss per quote. A later observation (another confirming block after a reorg) replaces it, with a new alert only
    // if it costs more than was reported: a commit fee that has become the whole advance.
    recordLoss({ quoteId, revealTxid, lossSats: lost, height: lossHeight, reason, detail }) {
      const known = losses.get(quoteId);
      const bookedHeight = Number.isSafeInteger(lossHeight) ? lossHeight : height;
      losses.set(quoteId, { quoteId, revealTxid, lossSats: String(lost), height: bookedHeight, reason });
      if (known && BigInt(lost) <= BigInt(known.lossSats)) return;
      logAlert(
        `zerosats relay ALERT: lost ${lost} sats on quote ${quoteId} (${reason}${detail ? `: ${detail}` : ""}` +
          `${known ? `; ${known.lossSats} sats were reported before` : ""}), ` +
          `reveal ${revealTxid ?? "unknown"}, height ${bookedHeight}; ${lossSats()} sats lost in ` +
          `${RELAY_LOSS_WINDOW_BLOCKS} blocks, budget ${lossBudgetSats}`,
      );
    },
    forgetLoss: (quoteId) => losses.delete(quoteId),
    // A record that cannot be read must not stop the node, which also follows the chain, and dropping it would hand the
    // budget back. It counts from the first block the node is synced to, as the whole budget when its amount is the
    // unreadable part: new quotes then stay paused for one window, or until the operator corrects the journal.
    restore(records) {
      for (const [index, record] of (Array.isArray(records) ? records : [records]).entries()) {
        if (isLossRecord(record)) {
          losses.set(record.quoteId, { ...record });
          continue;
        }
        const quoteId = typeof record?.quoteId === "string" ? record.quoteId : `unreadable-${index}`;
        const isAmountReadable = typeof record?.lossSats === "string" && CANONICAL_SATS.test(record.lossSats);
        const lost = isAmountReadable ? record.lossSats : lossBudgetSats.toString();
        losses.set(quoteId, { quoteId, lossSats: lost, height: null, reason: "UNREADABLE_RECORD" });
        logAlert(
          `zerosats relay ALERT: advanceLosses[${index}] of the quote journal is unreadable and counts as ${lost} sats ` +
            `lost now: ${JSON.stringify(record)}. To correct it, stop the node, edit that row (quoteId, lossSats and an ` +
            `integer height) or remove it, and start the node again`,
        );
      }
    },
    journalRows: () => [...losses.values()].map((record) => ({ ...record })),
    status: () => ({
      paused: refusal(refusedAdvanceSats) !== null,
      exposureSats: exposureSats(),
      lossSats: lossSats(),
    }),
  });
}

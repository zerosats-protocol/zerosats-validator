#!/usr/bin/env node
// Read-only report on a relay's quote journal, for the operator before a release with the loss guard is started on it
// (node-api/README.md "Relay losses"): what each broadcast advance is worth to the guard, and whether new quotes would
// be paused. It only reads the journal and asks bitcoind's wallet about transactions; it writes and sends nothing.
//
//   node check-relay-journal.mjs [--json]
//
// It takes the node's own settings from the environment: ZSAT_RELAY_QUOTES_FILE, ZSAT_BITCOIND_RPC_URL,
// ZSAT_BITCOIND_CREDENTIALS and, when set, ZSAT_RELAY_MAX_OUTSTANDING_SATS and ZSAT_RELAY_LOSS_BUDGET_SATS. Besides
// Node.js itself it needs only node-api/bitcoind-rpc.mjs, so these two files can run next to an older release.
import { readFile, realpath } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { createBitcoindRpc } from "../node-api/bitcoind-rpc.mjs";

// The relay's own values (relay-quotes.mjs, relay-loss-guard.mjs, params/relay.mjs); the script's test compares them.
export const CHECK_VALUES = { finalConfirmations: 6, cancelBlocks: 144, windowBlocks: 144, limitSats: 200_000n };
const NOT_FOUND = -5;
// Quotes in these states carry no advance once the node has started: it finishes a cancellation before anything else.
const FINISHED_QUOTES = new Set(["cancelled", "cancelling", "expired_committed"]);

const CANONICAL_SATS = /^(0|[1-9][0-9]*)$/;

function satsOf(value, label) {
  if (typeof value !== "string" || !CANONICAL_SATS.test(value)) throw new TypeError(`${label} is not a sat amount`);
  return BigInt(value);
}

function btcToSats(value) {
  const [whole, fraction = ""] = String(value).replace(/^-/, "").split(".");
  return BigInt(whole) * 100_000_000n + BigInt(fraction.padEnd(8, "0"));
}

async function orNull(request) {
  try {
    return await request;
  } catch (error) {
    if (error?.code === NOT_FOUND) return null;
    throw error;
  }
}

async function describeAdvance(rpc, entry) {
  const advanceSats = satsOf(entry.advanceSats, `advance ${entry.quoteId}`);
  const row = { quoteId: entry.quoteId, revealTxid: entry.revealTxid, advanceSats };
  const reveal = await orNull(rpc.call("gettransaction", [entry.revealTxid, true, true]));
  const confirmations = reveal?.confirmations ?? 0;
  if (confirmations > 0) return { ...row, state: "confirmed", confirmations, height: reveal.blockheight ?? null };
  if (await orNull(rpc.call("getmempoolentry", [entry.revealTxid]))) return { ...row, state: "mempool" };
  const state = confirmations <= -CHECK_VALUES.finalConfirmations ? "conflicted" : "missing";
  // The reveal's last input spends its commit's carrier.
  const commitTxid = entry.commitTxid ?? reveal?.decoded?.vin?.at(-1)?.txid;
  if (!commitTxid) return { ...row, state, commit: "unknown", costSats: advanceSats, height: null };
  const commit = await orNull(rpc.call("gettransaction", [commitTxid], { exactNumbers: true }));
  if (!(Number(commit?.confirmations) > 0)) return { ...row, state, commit: "unconfirmed", costSats: 0n };
  return {
    ...row,
    state,
    commit: "confirmed",
    costSats: commitCost(entry, commit),
    height: Number(commit.blockheight),
  };
}

// Like the node, the whole advance when neither the row nor bitcoind has the commit's fee.
function commitCost(entry, commit) {
  if (entry.commitFeeSats) return satsOf(entry.commitFeeSats, "commit fee");
  return commit.fee === undefined ? BigInt(entry.advanceSats) : btcToSats(commit.fee);
}

// Like the node, a loss whose amount cannot be read counts as the whole budget, and one without a height as recent.
function describeLoss(loss, lossBudgetSats) {
  const isAmountReadable = typeof loss?.lossSats === "string" && CANONICAL_SATS.test(loss.lossSats);
  const height = Number.isSafeInteger(loss?.height) ? loss.height : null;
  return {
    lossSats: isAmountReadable ? BigInt(loss.lossSats) : lossBudgetSats,
    height,
    isReadable: isAmountReadable && height !== null && typeof loss.quoteId === "string",
  };
}

function quoteAdvanceSats(entry) {
  const fees = BigInt(entry.quote.commit.feeSats) + BigInt(entry.quote.reveal.feeSats);
  return entry.requestOutputs.reduce((total, output) => total + BigInt(output.amountSats), fees);
}

/** The report for one parsed journal; every sum is a bigint of sats. */
export async function inspectRelayJournal({ journal, rpc, maxOutstandingSats, lossBudgetSats }) {
  const tip = await rpc.call("getblockcount", []);
  const advances = [];
  for (const entry of journal.advanceLedger) advances.push(await describeAdvance(rpc, entry));
  const sum = (rows, key) => rows.reduce((total, row) => total + row[key], 0n);
  const inState = (...states) => advances.filter((row) => states.includes(row.state));
  const isRecent = (height) => !Number.isSafeInteger(height) || height > tip - CHECK_VALUES.windowBlocks;
  const openQuoteSats = journal.quotes
    .filter((entry) => !FINISHED_QUOTES.has(entry.status))
    .reduce((total, entry) => total + quoteAdvanceSats(entry), 0n);
  const lossRecords = [journal.advanceLosses ?? []].flat();
  const losses = lossRecords.map((loss) => describeLoss(loss, lossBudgetSats));
  const bookedLossSats = sum(
    losses.filter((loss) => isRecent(loss.height)),
    "lossSats",
  );
  const missingSats = sum(inState("missing"), "advanceSats");
  const pendingSats = openQuoteSats + sum(inState("mempool"), "advanceSats");
  const deadCostSats = sum(
    inState("missing", "conflicted").filter((row) => isRecent(row.height)),
    "costSats",
  );
  // Only replay knows whether a confirmed reveal was credited. Were none of the recent ones, they would cost this much.
  const recentConfirmedSats = sum(
    inState("confirmed").filter((row) => isRecent(row.height)),
    "advanceSats",
  );
  const atStart = { exposureSats: pendingSats + missingSats, lossSats: bookedLossSats };
  const afterwards = { exposureSats: pendingSats, lossSats: bookedLossSats + deadCostSats };
  const isPaused = ({ exposureSats, lossSats }) =>
    exposureSats >= maxOutstandingSats || exposureSats + lossSats >= lossBudgetSats;
  return {
    tip,
    advances,
    openQuoteSats,
    unreadableLosses: losses.filter((loss) => !loss.isReadable).length,
    atStart: { ...atStart, paused: isPaused(atStart) },
    afterMissingReveals: { ...afterwards, paused: isPaused(afterwards) },
    recentConfirmedSats,
  };
}

function describeReport(report) {
  const lines = [`height ${report.tip}, ${report.advances.length} advances in the ledger`];
  for (const row of report.advances) {
    const commit = row.commit ? `, commit ${row.commit}, costs ${row.costSats} sats` : "";
    const at = Number.isSafeInteger(row.height) ? ` at height ${row.height}` : "";
    lines.push(`  ${row.state.padEnd(10)} ${row.advanceSats} sats  reveal ${row.revealTxid}${commit}${at}`);
  }
  const state = ({ exposureSats, lossSats, paused }) =>
    `${exposureSats} sats outstanding, ${lossSats} sats lost: new quotes ${paused ? "PAUSED" : "open"}`;
  if (report.unreadableLosses > 0) lines.push(`unreadable loss records: ${report.unreadableLosses}, counted in full`);
  const settledWithin = CHECK_VALUES.cancelBlocks + CHECK_VALUES.finalConfirmations + 1;
  lines.push(
    `open quotes: ${report.openQuoteSats} sats`,
    `when the node starts: ${state(report.atStart)}`,
    `once the missing reveals are settled, up to ${settledWithin} blocks later: ${state(report.afterMissingReveals)}`,
    `confirmed in the last ${CHECK_VALUES.windowBlocks} blocks: ${report.recentConfirmedSats} sats; those ` +
      "that replay did not credit are added to the losses",
  );
  return lines.join("\n");
}

async function main() {
  const setting = (name) => {
    if (!process.env[name]) throw new TypeError(`${name} is not set`);
    return process.env[name];
  };
  const limit = (name) => (process.env[name] ? satsOf(process.env[name], name) : CHECK_VALUES.limitSats);
  const report = await inspectRelayJournal({
    journal: JSON.parse(await readFile(setting("ZSAT_RELAY_QUOTES_FILE"), "utf8")),
    rpc: createBitcoindRpc({
      url: setting("ZSAT_BITCOIND_RPC_URL"),
      credentialsPath: setting("ZSAT_BITCOIND_CREDENTIALS"),
    }),
    maxOutstandingSats: limit("ZSAT_RELAY_MAX_OUTSTANDING_SATS"),
    lossBudgetSats: limit("ZSAT_RELAY_LOSS_BUDGET_SATS"),
  });
  const toJson = (key, value) => (typeof value === "bigint" ? value.toString() : value);
  process.stdout.write(
    `${process.argv.includes("--json") ? JSON.stringify(report, toJson, 2) : describeReport(report)}\n`,
  );
  // 2: new quotes would still be paused after the missing reveals have been settled.
  if (report.afterMissingReveals.paused) process.exitCode = 2;
}

// The release directory may be a symbolic link, which import.meta.url has already followed.
if (process.argv[1] && import.meta.url === pathToFileURL(await realpath(process.argv[1])).href) {
  main().catch((error) => {
    process.stderr.write(`relay journal not checked: ${error.message}\n`);
    process.exitCode = 1;
  });
}

import { countValidMarketNodes } from "../../packages/zsat-core/src/state/node-ledger.mjs";

export const EXPLORER_MAX_BLOCKS = 50;
export const EXPLORER_MAX_POINTS = 500;
export const EXPLORER_BUCKET_BLOCKS = 144;

function jsonInteger(value, fieldName) {
  if (value === undefined) {
    throw new TypeError(`explorer integer field is missing: ${fieldName}`);
  }
  return value === null ? "0" : String(value);
}

function transactionView(event, ledger, nodeLedger) {
  const record = {
    txid: String(event.txid).toLowerCase(),
    type: event.type,
    valid: event.accepted === true,
  };
  if (event.accepted !== true) {
    record.reason = "transaction rejected by replay validation";
    return record;
  }
  // Replay may omit type-specific fields: each optional below has a local ??, fallback, or nullable output.
  if (event.type === "MINT") {
    record.shares = String(event.mintedShares ?? 0);
    record.stage = event.stage ?? null;
    record.paidSats = String(event.totalPriceSats ?? 0);
    record.hasReferrer = event.hasReferrer === true;
    // "btc-10pct": hasReferrer means the BTC referral was established; the paid amount is public in the outputs.
    if (event.referralPaidSats !== undefined) record.referralPaidSats = String(event.referralPaidSats);
  } else if (event.type === "CLAIM") {
    record.entitlementCount = (event.records ?? []).length;
  } else if (event.type === "TRANSFER") {
    record.nullifiers = (event.nullifiers ?? []).map(String);
    record.commitments = (event.outputCommitments ?? []).map(String);
    record.feePayer = event.feePayerKind;
    record.feeSats = String(event.actualFeeSats ?? 0);
  } else if (event.type === "VOUCHER_BUY") {
    record.count = String(event.count ?? 0);
  } else if (event.type === "LIST") {
    const listing = ledger.listings?.get(record.txid);
    record.lots =
      event.lots ??
      (listing?.lots ?? []).map((lot) => ({ amountAtomic: String(lot.valueAtomic), priceSats: String(lot.priceSats) }));
    record.burnAtomic = String(event.sellerBurnAtomic ?? 0);
  } else if (event.type === "BUY" || event.type === "CANCEL") {
    const listing = ledger.listings?.get(String(event.listingId).toLowerCase());
    const lot = listing?.lots?.[event.lotIndex];
    record.lots = lot ? [{ amountAtomic: String(lot.valueAtomic), priceSats: String(lot.priceSats) }] : [];
    if (event.type === "BUY") {
      record.totalPriceSats = record.lots.reduce((sum, item) => sum + BigInt(item.priceSats), 0n).toString();
    }
    record.burnAtomic = String(event.burnAtomic);
  } else if (event.type === "STAKE" || event.type === "UNSTAKE") {
    const stake =
      nodeLedger.stakes?.get(record.txid) ?? nodeLedger.stakes?.get(String(event.stakeTxid ?? "").toLowerCase());
    record.amountAtomic = String(event.stakeAtomic ?? stake?.stakeAtomic ?? 0);
    record.payoutScriptHex = event.nodePayoutScriptHex ?? stake?.nodePayoutScriptHex ?? null;
  } else if (event.type === "DIGEST") {
    record.stateRoot = event.stateRoot ?? null;
    record.apiUrl = event.apiUrl ?? null;
  }
  return record;
}

export function createExplorerBlockRecord({ block, events, ledger, nodeLedger, height, blockHash, stateRoot }) {
  const transactionsById = new Map();
  for (const event of [...events]
    .filter((item) => typeof item.txid === "string")
    .sort((left, right) => (left.txIndex ?? -1) - (right.txIndex ?? -1))) {
    const transaction = transactionView(event, ledger, nodeLedger);
    const existing = transactionsById.get(transaction.txid);
    if (!existing) {
      transactionsById.set(transaction.txid, transaction);
      continue;
    }
    for (const field of ["lots", "nullifiers", "commitments"]) {
      if (Array.isArray(transaction[field])) existing[field] = [...(existing[field] ?? []), ...transaction[field]];
    }
    // One BUY transaction settles each lot it spends in an event of its own. The total is that of the lots listed: a
    // rejected event lists none and carries no price, so it adds nothing, whichever event came first.
    if (transaction.totalPriceSats !== undefined) {
      const priorSats = existing.totalPriceSats === undefined ? 0n : BigInt(existing.totalPriceSats);
      existing.totalPriceSats = (priorSats + BigInt(transaction.totalPriceSats)).toString();
    }
  }
  const transactions = [...transactionsById.values()];
  const volumeSats = (ledger.roundSales ?? [])
    .filter((sale) => sale.height === height)
    .reduce((sum, sale) => sum + BigInt(sale.amountSats ?? 0), 0n);
  return {
    height,
    blockHash,
    timestamp: Number.isSafeInteger(block.time) ? block.time : null,
    stateRoot,
    counts: transactions.reduce((counts, transaction) => {
      counts[transaction.type] = (counts[transaction.type] ?? 0) + 1;
      return counts;
    }, {}),
    stats: {
      issuedAtomic: jsonInteger(ledger.mintedAtomic, "mintedAtomic"),
      circulatingAtomic: jsonInteger(ledger.circulatingAtomic, "circulatingAtomic"),
      burnedAtomic: jsonInteger(ledger.burnedAtomic, "burnedAtomic"),
      // Older replay ledgers omit this optional pool total; its protocol default is zero.
      shieldedPoolAtomic: jsonInteger(ledger.shieldedPoolAtomic ?? 0n, "shieldedPoolAtomic"),
      notesTotal: String(ledger.noteCommitments.length),
      nullifiersTotal: String(ledger.spentNullifiers.size),
      // Replay has no market price before the first price is established; expose that as zero.
      priceSatsPerZsat: jsonInteger(ledger.currentPrice ?? 0n, "currentPrice"),
      tradeVolumeSats: volumeSats.toString(),
      nodes: String(countValidMarketNodes(nodeLedger, height)),
    },
    transactions,
  };
}

// The lowest height a request walk needs to look at: the first height this node holds a block record for (the replay
// start), or 0 for a snapshot that does not say. Records below it never exist, so starting there changes no answer.
export function recordedFloor(snapshot) {
  return Math.max(0, snapshot.firstRecordedHeight ?? 0);
}

export function explorerMetadata(record, tipHeight) {
  return {
    height: record.height,
    blockHash: record.blockHash,
    stateRoot: record.stateRoot,
    confirmations: Math.max(0, tipHeight - record.height + 1),
    final: tipHeight - record.height >= 6,
  };
}

// Fable full review 12-11 (2) H-1: the walk is bounded by the heights this node holds records for, never by the cursor
// alone. A cursor above the tip reads as the tip (a page cursor from a node a block ahead still works); a cursor at or
// below the first recorded height gives an empty page. Before this, cursor=9999999999 walked ~1e10 heights down to the
// tip in one synchronous loop and held the event loop for minutes.
export function explorerBlocksView(snapshot, { cursor = null, limit }) {
  const beforeHeight = cursor === null ? snapshot.height : Math.min(Number(cursor) - 1, snapshot.height);
  const lowestHeight = recordedFloor(snapshot);
  const blocks = [];
  for (let height = beforeHeight; height >= lowestHeight && blocks.length < limit; height -= 1) {
    const record = snapshot.blockRecords.get(height);
    if (record?.explorer) blocks.push(record);
  }
  const last = blocks.at(-1);
  return {
    height: snapshot.height,
    blockHash: snapshot.blockRecords.get(snapshot.height)?.hash ?? null,
    stateRoot: snapshot.stateRoot,
    confirmations: snapshot.height < 0 ? 0 : 1,
    final: snapshot.height < 0,
    blocks: blocks.map(({ explorer }) => ({
      ...explorerMetadata(explorer, snapshot.height),
      height: explorer.height,
      blockHash: explorer.blockHash,
      timestamp: explorer.timestamp,
      stateRoot: explorer.stateRoot,
      counts: explorer.counts,
      stats: explorer.stats,
    })),
    nextCursor: last ? String(last.height) : null,
  };
}

export function explorerBlockView(snapshot, height) {
  const stored = snapshot.blockRecords.get(height);
  if (!stored?.explorer) return null;
  return { ...explorerMetadata(stored.explorer, snapshot.height), ...stored.explorer };
}

export function explorerTransactionView(snapshot, txid) {
  const indexed = snapshot.explorerTransactionIndex?.get(txid);
  const stored = indexed ? snapshot.blockRecords.get(indexed.height) : null;
  if (!indexed || !stored?.explorer) return null;
  return { ...explorerMetadata(stored.explorer, snapshot.height), ...indexed.transaction };
}

export function explorerSeriesView(snapshot, { metric, from, to, points }) {
  const allowedMetrics = new Set(["issued", "circulating", "burned", "shieldedPool", "price", "volume", "nodes"]);
  if (!allowedMetrics.has(metric)) return null;
  const cacheKey = `${snapshot.height}:${metric}:${from}:${to}:${points}`;
  const cached = snapshot.explorerSeriesCache?.get(cacheKey);
  if (cached) return cached;
  const bucketed = new Map();
  for (let height = Math.max(recordedFloor(snapshot), from); height <= Math.min(to, snapshot.height); height += 1) {
    const row = snapshot.blockRecords.get(height);
    if (!row?.explorer) continue;
    const bucket = Math.floor(row.height / EXPLORER_BUCKET_BLOCKS) * EXPLORER_BUCKET_BLOCKS;
    const bucketData = bucketed.get(bucket) ?? { snapshot: null, volumeSats: 0n };
    bucketData.snapshot = row.explorer;
    bucketData.volumeSats += BigInt(row.explorer.stats.tradeVolumeSats);
    bucketed.set(bucket, bucketData);
  }
  const bucketRows = [...bucketed.entries()];
  const stride = Math.max(1, Math.ceil(bucketRows.length / points));
  const values = bucketRows
    .filter((unused, index) => index % stride === 0)
    .map(([height, bucketData]) => {
      const statKey = {
        issued: "issuedAtomic",
        circulating: "circulatingAtomic",
        burned: "burnedAtomic",
        shieldedPool: "shieldedPoolAtomic",
        price: "priceSatsPerZsat",
        volume: "tradeVolumeSats",
        nodes: "nodes",
      }[metric];
      const value = metric === "volume" ? bucketData.volumeSats.toString() : bucketData.snapshot.stats[statKey];
      return { height, value };
    });
  const result = {
    height: snapshot.height,
    blockHash: snapshot.blockRecords.get(snapshot.height)?.hash ?? null,
    stateRoot: snapshot.stateRoot,
    confirmations: snapshot.height < 0 ? 0 : 1,
    final: snapshot.height < 0,
    metric,
    bucketBlocks: EXPLORER_BUCKET_BLOCKS,
    points: values,
  };
  if (snapshot.explorerSeriesCache) {
    if (snapshot.explorerSeriesCache.size >= 128) {
      const oldestKey = snapshot.explorerSeriesCache.keys().next().value;
      snapshot.explorerSeriesCache.delete(oldestKey);
    }
    snapshot.explorerSeriesCache.set(cacheKey, result);
  }
  return result;
}

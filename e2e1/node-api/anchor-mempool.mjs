// Whether an open lot's anchor output is already spent by a transaction in this node's mempool (a BUY or CANCEL
// waiting for confirmation; project decision: shown as "in progress, awaiting confirmation"). This is not consensus
// data: it comes from this node's own mempool, differs between nodes and over time, and never enters a state root or
// a status-view comparison. Requests only read the cache; the node's poll refreshes it, so a request never calls RPC.

// Refresh at most this often while the chain tip is unchanged; a new tip refreshes at once.
export const ANCHOR_MEMPOOL_REFRESH_MILLISECONDS = 30_000;
// A cache older than this is not reported; the fields are omitted instead of reporting a stale false.
export const ANCHOR_MEMPOOL_FRESHNESS_MILLISECONDS = 60_000;
// Outpoints per gettxspendingprevout call.
export const ANCHOR_MEMPOOL_BATCH_SIZE = 1_000;

const TXID_PATTERN = /^[0-9a-f]{64}$/;
// JSON-RPC "method not found": a Bitcoin Core older than 24.0 has no gettxspendingprevout.
const RPC_METHOD_NOT_FOUND = -32601;

const lotKey = (listingTxid, lotIndex) => `${listingTxid}:${lotIndex}`;

/** The open lots' anchor outpoints in a chain snapshot, for the poller. */
export function openLotAnchors(snapshot, isBuyableLotStatus) {
  const anchors = [];
  for (const listing of snapshot.ledger.listings.values()) {
    for (const lot of listing.lots) {
      if (!isBuyableLotStatus(lot.status) || !lot.anchorOutpoint) continue;
      anchors.push({
        listingTxid: listing.id,
        lotIndex: lot.lotIndex,
        txid: String(lot.anchorOutpoint.txid).toLowerCase(),
        vout: lot.anchorOutpoint.vout,
      });
    }
  }
  return anchors;
}

function parseSpendingRows(rows, requested) {
  if (!Array.isArray(rows) || rows.length !== requested.length) {
    throw new TypeError("gettxspendingprevout returned a malformed answer");
  }
  return rows.map((row, index) => {
    const expected = requested[index];
    if (String(row?.txid).toLowerCase() !== expected.txid || row?.vout !== expected.vout) {
      throw new TypeError("gettxspendingprevout answered a different outpoint");
    }
    if (row.spendingtxid === undefined) return null;
    const spendingTxid = String(row.spendingtxid).toLowerCase();
    if (!TXID_PATTERN.test(spendingTxid)) throw new TypeError("gettxspendingprevout returned a malformed txid");
    return spendingTxid;
  });
}

/**
 * readOpenAnchors() returns [{ listingTxid, lotIndex, txid, vout }] for every open lot. refreshIfDue({ height }) is
 * called from the node's poll; lotFields(listingTxid, lotIndex) is called by the API views.
 */
export function createAnchorMempoolTracker({
  rpc,
  readOpenAnchors,
  now = Date.now,
  log = () => {},
  refreshMilliseconds = ANCHOR_MEMPOOL_REFRESH_MILLISECONDS,
  freshnessMilliseconds = ANCHOR_MEMPOOL_FRESHNESS_MILLISECONDS,
  batchSize = ANCHOR_MEMPOOL_BATCH_SIZE,
}) {
  let spendingByLot = new Map();
  let lastSuccessAt = null;
  let lastAttemptAt = null;
  let lastHeight = null;
  let refreshing = false;
  const loggedFailures = new Set();

  function logOnce(kind, message) {
    if (loggedFailures.has(kind)) return;
    loggedFailures.add(kind);
    log(message);
  }

  async function refresh() {
    const anchors = await readOpenAnchors();
    const next = new Map();
    for (let offset = 0; offset < anchors.length; offset += batchSize) {
      const batch = anchors.slice(offset, offset + batchSize);
      const requested = batch.map(({ txid, vout }) => ({ txid, vout }));
      const spending = parseSpendingRows(await rpc.call("gettxspendingprevout", [requested]), requested);
      batch.forEach((anchor, index) => next.set(lotKey(anchor.listingTxid, anchor.lotIndex), spending[index]));
    }
    spendingByLot = next;
    lastSuccessAt = now();
  }

  return {
    async refreshIfDue({ height }) {
      if (refreshing) return;
      const due = lastAttemptAt === null || height !== lastHeight || now() - lastAttemptAt >= refreshMilliseconds;
      if (!due) return;
      refreshing = true;
      lastAttemptAt = now();
      lastHeight = height;
      try {
        await refresh();
        if (loggedFailures.size > 0) {
          loggedFailures.clear();
          log("zerosats node: anchor mempool refresh recovered");
        }
      } catch (error) {
        // A failed refresh stops reporting at once: the documented rule is that a failure omits the fields.
        lastSuccessAt = null;
        if (error?.code === RPC_METHOD_NOT_FOUND) {
          logOnce("unsupported", "zerosats node: bitcoind has no gettxspendingprevout; anchor mempool status omitted");
        } else {
          const kind = typeof error?.code === "string" || typeof error?.code === "number" ? error.code : error?.name;
          logOnce(`failed:${kind}`, `zerosats node: anchor mempool refresh failed: ${error?.message ?? error}`);
        }
      } finally {
        refreshing = false;
      }
    },
    /** The non-consensus fields for one open lot, or {} when the cache is stale, failed, or lacks the lot. */
    lotFields(listingTxid, lotIndex) {
      if (lastSuccessAt === null || now() - lastSuccessAt > freshnessMilliseconds) return {};
      const key = lotKey(listingTxid, lotIndex);
      if (!spendingByLot.has(key)) return {};
      const spendingTxid = spendingByLot.get(key);
      return spendingTxid === null
        ? { anchorSpentInMempool: false }
        : { anchorSpentInMempool: true, anchorSpendingTxid: spendingTxid };
    },
  };
}

import { captureMarketUndoMap } from "./market-undo.mjs";

const TAPROOT_OUTPUT_SCRIPT = /^5120[0-9a-f]{64}$/;

// P2: a node can keep the origin index on disk instead of in the ledger's two Maps. The store is registered for the
// ledger object it serves (the owned chain state keeps one ledger object), so ledger clones never carry it. It must
// implement: originScriptOf(outpoint), track(outpoint, txid, originScriptHex), spend(outpoint), beginBlock(height),
// commitBlock(height, blockHash), undoBlock(height), discardOpenBlock() and pruneUndoBelow(height). Without a store
// the in-memory Maps below are used, with the market undo records.
const originIndexStores = new WeakMap();

export function registerOriginIndexStore(ledger, store) {
  for (const method of [
    "originScriptOf",
    "track",
    "spend",
    "beginBlock",
    "commitBlock",
    "undoBlock",
    "discardOpenBlock",
    "pruneUndoBelow",
  ]) {
    if (typeof store?.[method] !== "function") throw new TypeError(`origin index store must provide ${method}`);
  }
  originIndexStores.set(ledger, store);
}

export function originIndexStoreFor(ledger) {
  return originIndexStores.get(ledger) ?? null;
}

// The payer rule uses the first non-coinbase input's actual previous output script. This is also the
// origin attached to replay-created outputs, including outputs later spent as payload carriers.
export function originScriptForTransaction(resolvedInputs) {
  const firstInput = resolvedInputs.find((item) => item.prevout)?.prevout;
  return firstInput?.scriptHex ?? firstInput?.originScriptHex ?? null;
}

/** The origin script recorded for an outpoint this replay created and has not seen spent, or undefined. */
export function lookupOriginScript(ledger, outputOutpoint) {
  const store = originIndexStores.get(ledger);
  if (store) return store.originScriptOf(outputOutpoint);
  const txid = ledger.originOutpoints.get(outputOutpoint);
  return txid === undefined ? undefined : ledger.originsByTxid.get(txid)?.originScriptHex;
}

export function trackOriginOutput(ledger, outputOutpoint, txid, output, originScriptHex) {
  if (!TAPROOT_OUTPUT_SCRIPT.test(output.scriptHex)) return;
  const store = originIndexStores.get(ledger);
  if (store) {
    store.track(outputOutpoint, txid, originScriptHex);
    return;
  }
  captureMarketUndoMap(
    ledger,
    ledger.originOutpoints,
    outputOutpoint,
    `origin-outpoint:${outputOutpoint}`,
    "originOutpoints",
  );
  captureMarketUndoMap(ledger, ledger.originsByTxid, txid, `origin-txid:${txid}`, "originsByTxid");
  const prior = ledger.originsByTxid.get(txid);
  ledger.originOutpoints.set(outputOutpoint, txid);
  ledger.originsByTxid.set(txid, {
    originScriptHex,
    unspentOutputs: (prior?.unspentOutputs ?? 0) + 1,
  });
}

export function spendOriginOutput(ledger, outputOutpoint) {
  const store = originIndexStores.get(ledger);
  if (store) {
    store.spend(outputOutpoint);
    return;
  }
  const txid = ledger.originOutpoints.get(outputOutpoint);
  if (txid === undefined) return;
  const entry = ledger.originsByTxid.get(txid);
  if (!entry || entry.unspentOutputs < 1) {
    throw new Error("CHAIN_SYNC_ERROR: origin index is inconsistent");
  }
  captureMarketUndoMap(
    ledger,
    ledger.originOutpoints,
    outputOutpoint,
    `origin-outpoint:${outputOutpoint}`,
    "originOutpoints",
  );
  captureMarketUndoMap(ledger, ledger.originsByTxid, txid, `origin-txid:${txid}`, "originsByTxid");
  ledger.originOutpoints.delete(outputOutpoint);
  if (entry.unspentOutputs === 1) ledger.originsByTxid.delete(txid);
  else ledger.originsByTxid.set(txid, { ...entry, unspentOutputs: entry.unspentOutputs - 1 });
}

import { MARKET_UNDO_WINDOW_BLOCKS } from "../params/consensus.mjs";
import { invalidateStateRootV2Cache } from "./state-root-v2-cache.mjs";
import { decodeLotsSparseKey } from "./state-root-projection.mjs";
import { rebuildLatestDigestHeightIndex } from "./digest-index.mjs";
import { rebuildPayoutScriptIndexes } from "./payout-script-index.mjs";
import { originIndexStoreFor } from "./origin-index.mjs";

// priceDownshifts is not append-only because pruning mutates its prefix, so undo snapshots the complete bounded array.
// Append-only arrays: undo records only their length instead of cloning them every block.
const LEDGER_APPEND_ONLY_ARRAYS = new Set([
  "noteCommitments",
  "sales",
  "priceHistory",
  "priceEvents",
  "refundLedger",
  "invalidSaleLedger",
]);
// Undo bookkeeping itself, plus fields restored through captureMarketUndoField when first touched.
const FIELDS_NOT_IN_BLOCK_SNAPSHOT = new Set([
  "__marketUndoHistory",
  "__marketCurrentUndo",
  "__marketUndoBase",
  "knownNoteRootHistory",
  "digestConsensusByHeight",
  "upgradeVoting",
]);
const NODE_APPEND_ONLY_ARRAYS = new Set(["digests"]);

function clone(value) {
  return structuredClone(value);
}

function fieldSnapshot(value, appendOnlyArrays) {
  const scalarFields = {};
  const arrayLengths = {};
  const arrays = {};
  const arrayFields = new Set();
  for (const [key, fieldValue] of Object.entries(value)) {
    if (FIELDS_NOT_IN_BLOCK_SNAPSHOT.has(key)) continue;
    if (Array.isArray(fieldValue)) {
      arrayFields.add(key);
      if (appendOnlyArrays.has(key)) arrayLengths[key] = fieldValue.length;
      else arrays[key] = clone(fieldValue);
      continue;
    }
    if (fieldValue instanceof Map || fieldValue instanceof Set) continue;
    scalarFields[key] = clone(fieldValue);
  }
  return { scalarFields, arrayLengths, arrays, arrayFields };
}

export function establishMarketUndoBase(ledger, nodeLedger, firstHeight) {
  if (ledger.__marketUndoBase) return;
  const baseLedger = clone(ledger);
  delete baseLedger.__marketUndoHistory;
  delete baseLedger.__marketCurrentUndo;
  delete baseLedger.__marketUndoBase;
  ledger.__marketUndoBase = {
    firstHeight,
    ledger: baseLedger,
    nodeLedger: clone(nodeLedger),
  };
}

function restoreFields(target, snapshot) {
  for (const key of Object.keys(target)) {
    if (FIELDS_NOT_IN_BLOCK_SNAPSHOT.has(key)) continue;
    if (Array.isArray(target[key])) {
      if (!snapshot.arrayFields.has(key)) delete target[key];
      continue;
    }
    if (target[key] instanceof Map || target[key] instanceof Set) continue;
    if (!Object.hasOwn(snapshot.scalarFields, key)) delete target[key];
  }
  Object.assign(target, clone(snapshot.scalarFields));
  for (const [key, length] of Object.entries(snapshot.arrayLengths)) {
    target[key] = target[key].slice(0, length);
  }
  for (const [key, values] of Object.entries(snapshot.arrays)) target[key] = clone(values);
}

export function beginMarketBlockUndo(ledger, nodeLedger, height, undoWindowBlocks = MARKET_UNDO_WINDOW_BLOCKS) {
  const history = Array.isArray(ledger.__marketUndoHistory) ? ledger.__marketUndoHistory : [];
  const record = {
    height,
    ledgerFields: fieldSnapshot(ledger, LEDGER_APPEND_ONLY_ARRAYS),
    nodeLedgerFields: fieldSnapshot(nodeLedger, NODE_APPEND_ONLY_ARRAYS),
    keyValues: new Map(),
    fieldValues: new Map(),
  };
  history.push(record);
  if (history.length > undoWindowBlocks) history.shift();
  ledger.__marketUndoHistory = history;
  return record;
}

function lookupUndoValue(ledger, nodeLedger, group, key) {
  if (group === "lots") {
    const decoded = decodeLotsSparseKey(key);
    return decoded ? { owner: "ledger", mapName: "listings", mapKey: decoded.listingId } : null;
  }
  if (group === "entitlements") return { owner: "ledger", mapName: "pendingEntitlements", mapKey: key };
  if (group === "referral-bindings") return { owner: "ledger", mapName: "referralBindings", mapKey: key };
  if (group === "referrers") return { owner: "ledger", mapName: "referrers", mapKey: key };
  if (group === "stakes") return { owner: "nodeLedger", mapName: "stakes", mapKey: key };
  if (group === "nullifiers") return { owner: "ledger", setName: "spentNullifiers", setKey: key };
  if (group === "note-roots") {
    return { owner: "ledger", mapName: "knownNoteRootHeights", mapKey: key, setName: "knownNoteRoots", setKey: key };
  }
  if (group === "digest-consensus")
    return { owner: "nodeLedger", mapName: "digestConsensusByHeightIndex", mapKey: key };
  if (group === "deviant-stakes") return { owner: "nodeLedger", setName: "deviantStakeTxidSet", setKey: key };
  if (group === "voucher-settlements") return { owner: "nodeLedger", mapName: "voucherSettlements", mapKey: key };
  if (group === "upgrade-voting" && key !== "latestSignals" && key !== "failureCooldowns") {
    return { owner: "nodeLedger", mapName: "upgradeProposalIndex", mapKey: key };
  }
  return null;
}

export function captureMarketUndoKey(ledger, nodeLedger, group, key) {
  const record = ledger.__marketCurrentUndo;
  if (!record) return;
  const identity = `${group}:${JSON.stringify(key)}`;
  if (record.keyValues.has(identity)) return;
  const location = lookupUndoValue(ledger, nodeLedger, group, key);
  if (!location) return;
  const owner = location.owner === "ledger" ? ledger : nodeLedger;
  if (location.mapName) {
    const value = owner[location.mapName].get(location.mapKey);
    record.keyValues.set(identity, {
      location,
      value: value === undefined ? undefined : clone(value),
      hadSetValue: location.setName ? owner[location.setName].has(location.setKey) : undefined,
    });
    return;
  }
  record.keyValues.set(identity, { location, hadSetValue: owner[location.setName].has(location.setKey) });
}

export function beginMarketBlockUndoScope(ledger, nodeLedger, height, undoWindowBlocks = MARKET_UNDO_WINDOW_BLOCKS) {
  const record = beginMarketBlockUndo(ledger, nodeLedger, height, undoWindowBlocks);
  ledger.__marketCurrentUndo = record;
  // An on-disk origin index keeps its own undo for the same window and opens one transaction per block.
  const originStore = originIndexStoreFor(ledger);
  if (originStore) {
    originStore.beginBlock(height);
    originStore.pruneUndoBelow(height - undoWindowBlocks + 1);
  }
  return record;
}

export function captureRawUtxoUndo(ledger, outpoint) {
  captureMarketUndoMap(ledger, ledger.rawUtxos, outpoint, `raw-utxo:${outpoint}`, "rawUtxos");
}

export function captureMarketUndoMap(ledger, map, key, identity = null, mapName = "anchorIndex") {
  const record = ledger.__marketCurrentUndo;
  if (!record) return;
  const undoIdentity = identity ?? `map:${record.keyValues.size}:${String(key)}`;
  if (record.keyValues.has(undoIdentity)) return;
  const value = map.get(key);
  record.keyValues.set(undoIdentity, {
    location: { owner: "ledger", mapName, mapKey: key },
    value: value === undefined ? undefined : clone(value),
  });
}

export function captureMarketUndoField(ledger, target, fieldName) {
  const record = ledger.__marketCurrentUndo;
  if (!record || record.fieldValues.has(fieldName)) return;
  record.fieldValues.set(fieldName, {
    exists: Object.hasOwn(target, fieldName),
    value: clone(target[fieldName]),
  });
}

export function finishMarketBlockUndo(ledger) {
  // A block that ends without committing its origin index changes (a failed block) leaves none behind.
  originIndexStoreFor(ledger)?.discardOpenBlock();
  delete ledger.__marketCurrentUndo;
}

export function restoreMarketUndoRecord(ledger, nodeLedger, record) {
  originIndexStoreFor(ledger)?.undoBlock(record.height);
  for (const [, entry] of [...record.keyValues].reverse()) {
    const { location } = entry;
    const owner = location.owner === "ledger" ? ledger : nodeLedger;
    if (location.mapName) {
      const map = owner[location.mapName];
      if (entry.value === undefined) map.delete(location.mapKey);
      else map.set(location.mapKey, clone(entry.value));
    }
    if (location.setName) {
      if (entry.hadSetValue) owner[location.setName].add(location.setKey);
      else owner[location.setName].delete(location.setKey);
    }
  }
  restoreFields(ledger, record.ledgerFields);
  restoreFields(nodeLedger, record.nodeLedgerFields);
  rebuildLatestDigestHeightIndex(nodeLedger);
  rebuildPayoutScriptIndexes(ledger, nodeLedger);
  for (const [fieldName, snapshot] of record.fieldValues) {
    const target = fieldName === "upgradeVoting" || fieldName === "digestConsensusByHeight" ? nodeLedger : ledger;
    if (snapshot.exists) target[fieldName] = clone(snapshot.value);
    else delete target[fieldName];
  }
  delete ledger.__marketCurrentUndo;
  ledger.__marketUndoHistory = ledger.__marketUndoHistory.filter((item) => item.height < record.height);
  invalidateStateRootV2Cache(ledger);
}

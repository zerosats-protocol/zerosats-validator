import { markStateKeyDirty } from "./state-root-v2.mjs";
import { captureMarketUndoField, captureMarketUndoKey } from "./market-undo.mjs";
import { rebuildLatestDigestHeightIndex } from "./digest-index.mjs";

const stateRootV2Caches = new WeakMap();
const stateRootV2Lookups = new WeakMap();
const nodeRootOwners = new WeakMap();
const ledgerNodeOwners = new WeakMap();

function cloneDerivedValue(value) {
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Uint8Array) return new value.constructor(value);
  if (value instanceof Map) {
    return new Map([...value].map(([key, child]) => [cloneDerivedValue(key), cloneDerivedValue(child)]));
  }
  if (value instanceof Set) return new Set([...value].map(cloneDerivedValue));
  if (Array.isArray(value)) return value.map(cloneDerivedValue);
  const copy = Object.create(Object.getPrototypeOf(value));
  for (const [key, child] of Object.entries(value)) copy[key] = cloneDerivedValue(child);
  return copy;
}

// The derived root cache is copied with a cloned ledger so a resumed replay does not rebuild every tree. It is only
// valid for the node ledger it was built with; any other pairing, or unflushed dirty keys, means a full rebuild.
export function copyNodeLedgerRootCache(sourceLedger, targetLedger, sourceNodeLedger, targetNodeLedger) {
  const sourceCache = stateRootV2Caches.get(sourceLedger);
  if (!sourceCache || hasPendingSparseChanges(sourceCache)) return false;
  if (ledgerNodeOwners.get(sourceLedger) !== sourceNodeLedger) return false;

  const cache = cloneDerivedValue(sourceCache);
  // MMR frontiers are tied to their array objects and protect the hashed prefix in place; a cloned array has
  // neither, so MMR roots are rebuilt from the cloned arrays. Only the sparse trees are carried over.
  delete cache.mmr;

  stateRootV2Caches.set(targetLedger, cache);
  associateNodeLedgerRootCache(targetLedger, targetNodeLedger);
  return true;
}

function hasPendingSparseChanges(cache) {
  return Object.values(cache.dirtySparseKeys ?? {}).some((dirtyKeys) => dirtyKeys.size > 0);
}

export function registerStateRootV2Lookup(state, ledger) {
  stateRootV2Lookups.set(state, ledger);
}

export function stateRootV2LookupFor(state) {
  return stateRootV2Lookups.get(state);
}

export function associateNodeLedgerRootCache(ledger, nodeLedger) {
  nodeRootOwners.set(nodeLedger, ledger);
  ledgerNodeOwners.set(ledger, nodeLedger);
  nodeLedger.digestConsensusByHeightIndex ??= new Map(
    (nodeLedger.digestConsensusByHeight ?? []).map((record) => [record.height, record]),
  );
  nodeLedger.deviantStakeTxidSet ??= new Set(nodeLedger.deviantStakeTxids ?? []);
  rebuildLatestDigestHeightIndex(nodeLedger);
  nodeLedger.upgradeProposalIndex ??= new Map(
    (nodeLedger.upgradeVoting?.proposals ?? []).map((proposal) => [proposal.id, proposal]),
  );
}

export function ledgerForNodeRootCache(nodeLedger) {
  return nodeRootOwners.get(nodeLedger);
}

export function markNodeLedgerStateKeyDirty(nodeLedger, group, key) {
  const ledger = nodeRootOwners.get(nodeLedger);
  if (!ledger) return;
  if (group === "upgrade-voting") captureMarketUndoField(ledger, nodeLedger, "upgradeVoting");
  markLedgerStateKeyDirty(ledger, group, key);
}

export function stateRootV2CacheFor(ledger) {
  let cache = stateRootV2Caches.get(ledger);
  if (!cache) {
    cache = {};
    stateRootV2Caches.set(ledger, cache);
  }
  return cache;
}

export function invalidateStateRootV2Cache(ledger) {
  stateRootV2Caches.delete(ledger);
}

export function markLedgerStateKeyDirty(ledger, group, key) {
  captureMarketUndoKey(ledger, ledgerNodeOwners.get(ledger), group, key);
  const cache = stateRootV2CacheFor(ledger);
  cache.incrementalSparseGroups ??= new Set();
  cache.incrementalSparseGroups.add(group);
  markStateKeyDirty(cache, group, key);
}

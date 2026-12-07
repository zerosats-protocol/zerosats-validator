function add(index, scriptHex, ownerId) {
  if (!scriptHex) return;
  const normalized = String(scriptHex).toLowerCase();
  let owners = index.get(normalized);
  if (!owners) {
    owners = new Set();
    index.set(normalized, owners);
  }
  owners.add(String(ownerId));
}

function remove(index, scriptHex, ownerId) {
  if (!scriptHex) return;
  const normalized = String(scriptHex).toLowerCase();
  const owners = index.get(normalized);
  if (!owners) return;
  owners.delete(String(ownerId));
  if (owners.size === 0) index.delete(normalized);
}

export function ensurePayoutScriptIndexes(ledger, nodeLedger) {
  if (!(ledger.referrerPayoutScriptIndex instanceof Map)) {
    ledger.referrerPayoutScriptIndex = new Map();
    for (const [ownerId, referrer] of ledger.referrers ?? []) {
      add(ledger.referrerPayoutScriptIndex, referrer.payoutScriptHex, ownerId);
    }
  }
  if (!(nodeLedger.activeStakePayoutScriptIndex instanceof Map)) {
    nodeLedger.activeStakePayoutScriptIndex = new Map();
    for (const [stakeTxid, stake] of nodeLedger.stakes ?? []) {
      if (!stake.unstakeCompleted) add(nodeLedger.activeStakePayoutScriptIndex, stake.nodePayoutScriptHex, stakeTxid);
    }
  }
  return {
    referrers: ledger.referrerPayoutScriptIndex,
    stakes: nodeLedger.activeStakePayoutScriptIndex,
  };
}

export function ensureActiveStakePayoutScriptIndex(nodeLedger) {
  if (!(nodeLedger.activeStakePayoutScriptIndex instanceof Map)) {
    nodeLedger.activeStakePayoutScriptIndex = new Map();
    for (const [stakeTxid, stake] of nodeLedger.stakes ?? []) {
      if (!stake.unstakeCompleted) add(nodeLedger.activeStakePayoutScriptIndex, stake.nodePayoutScriptHex, stakeTxid);
    }
  }
  return nodeLedger.activeStakePayoutScriptIndex;
}

export function updateReferrerPayoutScriptIndex(ledger, ownerId, previousScriptHex, nextScriptHex) {
  if (!(ledger.referrerPayoutScriptIndex instanceof Map)) ledger.referrerPayoutScriptIndex = new Map();
  remove(ledger.referrerPayoutScriptIndex, previousScriptHex, ownerId);
  add(ledger.referrerPayoutScriptIndex, nextScriptHex, ownerId);
}

export function updateActiveStakePayoutScriptIndex(nodeLedger, stakeTxid, scriptHex, active) {
  if (!(nodeLedger.activeStakePayoutScriptIndex instanceof Map)) nodeLedger.activeStakePayoutScriptIndex = new Map();
  if (active) add(nodeLedger.activeStakePayoutScriptIndex, scriptHex, stakeTxid);
  else remove(nodeLedger.activeStakePayoutScriptIndex, scriptHex, stakeTxid);
}

export function rebuildPayoutScriptIndexes(ledger, nodeLedger) {
  ledger.referrerPayoutScriptIndex = new Map();
  nodeLedger.activeStakePayoutScriptIndex = new Map();
  for (const [ownerId, referrer] of ledger.referrers ?? []) {
    add(ledger.referrerPayoutScriptIndex, referrer.payoutScriptHex, ownerId);
  }
  for (const [stakeTxid, stake] of nodeLedger.stakes ?? []) {
    if (!stake.unstakeCompleted) add(nodeLedger.activeStakePayoutScriptIndex, stake.nodePayoutScriptHex, stakeTxid);
  }
}

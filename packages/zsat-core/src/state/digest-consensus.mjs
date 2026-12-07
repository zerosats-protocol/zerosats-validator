import { ledgerForNodeRootCache, markNodeLedgerStateKeyDirty } from "./state-root-v2-cache.mjs";
import { captureMarketUndoField } from "./market-undo.mjs";

// Decision rule for wallets and node services; it reads a digest record and is not part of the state root.
/** @deprecated Digest disagreement is advisory and never pauses trading. */
export function divergencePausesTrading(digestConsensusRecord) {
  return false;
}

/** Return advisory warnings for a wallet; these warnings do not affect consensus decisions. */
export function getDigestWarnings(record, height) {
  const localRoot =
    record?.computedStateRootHistory?.find((row) => row.height === height)?.stateRoot ??
    record?.computedStateRoot ??
    null;
  const reportedRoots = (record?.digests ?? [])
    .filter((digest) => digest.height === height)
    .map((digest) => String(digest.stateRoot ?? digest.state_root ?? "").toLowerCase());
  if (
    localRoot !== null &&
    reportedRoots.length > 0 &&
    reportedRoots.every((root) => root !== String(localRoot).toLowerCase())
  )
    return ["LOCAL_STATE_ROOT_MISMATCH"];
  return [];
}

function activeAtHeight(stake, height) {
  return (
    stake.stakedAtHeight <= height &&
    (stake.unstakeRequestedHeight === null ||
      stake.unstakeRequestedHeight === undefined ||
      stake.unstakeRequestedHeight > height)
  );
}

export function adjudicateDigestHeight(nodeLedger, height) {
  if (!Number.isSafeInteger(height) || height < 0) throw new TypeError("digest height must be nonnegative");
  const activeStakes = [...nodeLedger.stakes.values()].filter((stake) => activeAtHeight(stake, height));
  const activeIds = new Set(activeStakes.map((stake) => stake.stakeTxid));
  const latestByStake = new Map();
  for (const digest of nodeLedger.digests) {
    if (digest.height === height && activeIds.has(digest.stakeTxid)) latestByStake.set(digest.stakeTxid, digest);
  }
  const computedRoot = nodeLedger.computedStateRootHistory?.find((row) => row.height === height)?.stateRoot ?? null;
  const counts = new Map();
  for (const digest of latestByStake.values()) counts.set(digest.stateRoot, (counts.get(digest.stateRoot) ?? 0) + 1);
  const supportCounts = [...counts]
    .map(([stateRoot, supportCount]) => ({ stateRoot, supportCount }))
    .sort((left, right) => (left.stateRoot < right.stateRoot ? -1 : left.stateRoot > right.stateRoot ? 1 : 0));
  const consensusRoot = computedRoot;
  // A stake stays DEVIANT until it reports a root equal to the local root; stakes that do not report at this height
  // keep their previous status, and an unknown local root changes nobody's status.
  const deviants = new Set([...(nodeLedger.deviantStakeTxids ?? [])].filter((id) => activeIds.has(id)));
  if (computedRoot !== null) {
    for (const [stakeTxid, digest] of latestByStake) {
      if (digest.stateRoot === computedRoot) deviants.delete(stakeTxid);
      else deviants.add(stakeTxid);
    }
  }
  const deviantStakeTxids = [...deviants].sort();
  const record = {
    height,
    status: activeStakes.length === 0 ? "NO_STAKES" : consensusRoot === null ? "UNKNOWN_LOCAL_ROOT" : "CONSISTENT",
    computedStateRoot: consensusRoot,
    supportCounts,
    activeStakeCount: activeStakes.length,
    deviantStakeTxids,
  };
  const ledger = ledgerForNodeRootCache(nodeLedger);
  if (ledger) captureMarketUndoField(ledger, nodeLedger, "digestConsensusByHeight");
  nodeLedger.digestConsensusByHeight ??= [];
  nodeLedger.digestConsensusByHeightIndex ??= new Map(
    nodeLedger.digestConsensusByHeight.map((item) => [item.height, item]),
  );
  markNodeLedgerStateKeyDirty(nodeLedger, "digest-consensus", height);
  const existingIndex = nodeLedger.digestConsensusByHeight.findIndex((item) => item.height === height);
  if (existingIndex < 0) nodeLedger.digestConsensusByHeight.push(record);
  else nodeLedger.digestConsensusByHeight[existingIndex] = record;
  nodeLedger.digestConsensusByHeight.sort((left, right) => left.height - right.height);
  nodeLedger.digestConsensusByHeightIndex.set(height, record);
  if (!nodeLedger.digestConsensus || height >= nodeLedger.digestConsensus.height) {
    nodeLedger.deviantStakeTxidSet ??= new Set(nodeLedger.deviantStakeTxids ?? []);
    const priorDeviants = nodeLedger.deviantStakeTxidSet;
    const nextDeviants = new Set(deviantStakeTxids);
    for (const stakeTxid of new Set([...priorDeviants, ...nextDeviants])) {
      if (priorDeviants.has(stakeTxid) !== nextDeviants.has(stakeTxid)) {
        markNodeLedgerStateKeyDirty(nodeLedger, "deviant-stakes", stakeTxid);
      }
    }
    nodeLedger.deviantStakeTxids = deviantStakeTxids;
    nodeLedger.deviantStakeTxidSet = nextDeviants;
    nodeLedger.digestConsensus = record;
  }
  return record;
}

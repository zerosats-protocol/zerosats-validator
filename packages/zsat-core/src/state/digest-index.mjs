// The latest DIGEST height per stake is a derived index over nodeLedger.digests.
// It is rebuilt from the digest list whenever the list may have changed outside appendDigest
// (checkpoint load, undo restore), so every reader sees an index that matches the list.
export function rebuildLatestDigestHeightIndex(nodeLedger) {
  const index = new Map();
  for (const digest of nodeLedger.digests ?? []) {
    const latestHeight = index.get(digest.stakeTxid);
    if (latestHeight === undefined || digest.height > latestHeight) index.set(digest.stakeTxid, digest.height);
  }
  nodeLedger.latestDigestHeightByStakeTxid = index;
  return index;
}

export function latestDigestHeightIndex(nodeLedger) {
  return nodeLedger.latestDigestHeightByStakeTxid ?? rebuildLatestDigestHeightIndex(nodeLedger);
}

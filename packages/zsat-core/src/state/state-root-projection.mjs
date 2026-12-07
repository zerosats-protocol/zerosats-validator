// Single definition of how ledger records are projected into state-root leaves.
// Both the full state projection and the incremental sparse-tree path use these.

export function projectListingFieldsForStateRoot(listing) {
  return {
    id: listing.id,
    sellerRefundPk: listing.sellerRefundPk,
    sellerRefundViewPkHex: listing.sellerRefundViewPkHex,
    assignedStakeTxid: listing.assignedStakeTxid ?? null,
    nodePayoutScriptHex: listing.nodePayoutScriptHex ?? null,
    rulesVersion: listing.rulesVersion,
    ruleSnapshot: listing.ruleSnapshot,
  };
}

export function projectLotForStateRoot(lot) {
  return {
    lotIndex: lot.lotIndex,
    valueAtomic: lot.valueAtomic,
    // Preserve the legacy JSON state-root number representation at the hashing boundary.
    priceSats: lot.priceSats === null ? null : Number(lot.priceSats),
    unitPriceSats: lot.unitPriceSats,
    anchorScriptHex: lot.anchorScriptHex,
    anchorOutpoint: lot.anchorOutpoint,
    status: lot.status,
    spendingTxid: lot.spendingTxid ?? null,
    noteCommitment: lot.noteCommitment ?? null,
    refundCause: lot.refundCause ?? null,
    confirmedHeight: lot.confirmedHeight ?? null,
    confirmedTxIndex: lot.confirmedTxIndex ?? null,
  };
}

export function projectReferrerForStateRoot(referrer) {
  const { qualification } = referrer;
  return {
    ...referrer,
    qualification: qualification
      ? {
          ...qualification,
          ...(qualification.grossSats === undefined ? {} : { grossSats: Number(qualification.grossSats) }),
        }
      : qualification,
  };
}

export function projectStakeForStateRoot(stake) {
  const { digests, ...stakeLeaf } = stake;
  return stakeLeaf;
}

// Keys of the "lots" sparse group: one leaf per listing header and one per lot.
export function listingSparseKey(listingId) {
  return ["listing", listingId];
}

export function lotSparseKey(listingId, lotIndex) {
  return ["lot", listingId, lotIndex];
}

export function decodeLotsSparseKey(key) {
  if (!Array.isArray(key)) return null;
  if (key[0] === "listing" && key.length === 2) return { kind: "listing", listingId: key[1] };
  if (key[0] === "lot" && key.length === 3) return { kind: "lot", listingId: key[1], lotIndex: key[2] };
  return null;
}

// Inverses of the projections above, for leaves a wallet has verified against a state root. They restore the ledger
// representation the projection changed at the hashing boundary; every other field is already the ledger value.
export function ledgerLotFromStateRootLeaf(leaf) {
  return { ...leaf, priceSats: leaf.priceSats === null ? null : BigInt(leaf.priceSats) };
}

export function ledgerReferrerFromStateRootLeaf(leaf) {
  const { qualification } = leaf;
  if (!qualification || qualification.grossSats === undefined) return { ...leaf };
  return { ...leaf, qualification: { ...qualification, grossSats: String(qualification.grossSats) } };
}

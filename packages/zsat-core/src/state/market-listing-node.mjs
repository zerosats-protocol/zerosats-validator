import { assignListingNode } from "../rules/node-assignment.mjs";
import { getValidMarketNodes } from "./node-ledger.mjs";

// ENCODING.md "LIST node assignment": candidates are the valid market nodes at the end of block H-1, one per stake
// record. Replay takes this snapshot before any transaction of block H, so a STAKE, DIGEST or UNSTAKE in block H
// cannot change the candidates of a LIST in the same block.
export function snapshotListingNodeCandidates(nodeLedger, height) {
  if (!nodeLedger || height < 1) return [];
  return getValidMarketNodes(nodeLedger, height - 1).map((stake) => ({
    stakeTxid: stake.stakeTxid,
    nodePayoutScriptHex: stake.nodePayoutScriptHex,
  }));
}

// Signet reset rule (ENCODING.md 2026-11-12): with no candidate the LIST stays valid and its node fee goes to the
// network's no-referrer payout script. The block hash is the confirming block H's header hash (display hex).
export function resolveListingNodeAssignment({ candidates, blockHash, listingTxid, fallbackPayoutScriptHex }) {
  if (blockHash === null) {
    throw new Error(`CHAIN_SYNC_ERROR: LIST ${listingTxid} node assignment needs its confirming block hash`);
  }
  const { node } = assignListingNode({ candidates, blockHash, listingTxid });
  if (node === null) return { assignedStakeTxid: null, nodePayoutScriptHex: fallbackPayoutScriptHex };
  return { assignedStakeTxid: node.stakeTxid, nodePayoutScriptHex: node.nodePayoutScriptHex };
}

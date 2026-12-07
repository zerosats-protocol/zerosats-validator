import { getValidMarketNodes } from "../../packages/zsat-core/src/state/node-ledger.mjs";

/**
 * Whether this node's configured relay payout script belongs to a node the chain counts as valid at the next block:
 * the same rule (getValidMarketNodes) by which a wallet decides whether it may pay a relay node. A relayed
 * transaction built now first confirms in the next block, so validity is judged at height + 1, as wallets do.
 *
 * A node whose ZSAT_RELAY_NODE_PAYOUT_SCRIPT_HEX is not its stake's payout script would hand out quotes that every
 * wallet has to reject (signet, 2026-11-19: RELAY_NODE_NOT_VALID on every full-privacy transfer).
 */
export function createRelayOwnPayoutCheck({ follower, ownPayoutScriptHex } = {}) {
  if (typeof follower?.read !== "function") {
    throw new TypeError("relay payout check requires a chain follower");
  }
  if (typeof ownPayoutScriptHex !== "string" || ownPayoutScriptHex !== ownPayoutScriptHex.toLowerCase()) {
    throw new TypeError("relay payout check requires the node's canonical payout script");
  }
  return async function isOwnPayoutStaked() {
    return follower.read(({ nodeLedger, height }) =>
      getValidMarketNodes(nodeLedger, height + 1).some(
        (stake) => String(stake.nodePayoutScriptHex).toLowerCase() === ownPayoutScriptHex,
      ),
    );
  };
}

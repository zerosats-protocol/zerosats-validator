// The status view in two halves. A node publishes createStatusViewRaw: public chain state only, JSON-safe, no config
// and no keys. A wallet turns it into the statusView its builders read with buildStatusView, taking config and
// verification keys from its own built-in parameters, never from the node, then checks it with
// verifyStatusViewAgainstParams. The dev server and the node both use these functions, so there is one implementation.
import { getMarketOpenStatus } from "./state/market-open-status.mjs";
import { countValidMarketNodes, getValidMarketNodes } from "./state/node-ledger.mjs";
import { createMintStatusView, getStatusViewCoreAddresses } from "./status-view.mjs";
import { assertStatusViewMatchesProtocol } from "./rules/protocol-destinations.mjs";
import { assertMarketConfigMatchesConsensus } from "./params/market-config.mjs";
import {
  NETWORK_MARKET_PARAMETERS,
  STATUS_DIGEST_INTERVAL_BLOCKS,
  getMintStartHeight,
  assertSupportedNetwork,
} from "./params/consensus.mjs";
import { ruleDocumentsStatusField } from "./rules/rule-documents.mjs";
import { launchPhaseFor, launchPhaseStatusField } from "./params/launch-phase.mjs";
import { allowedListRefHeights, predictListingHeight } from "./rules/list-ref-heights.mjs";
import { activeRuleVersionAt, getNodeUpgradeStatus } from "./state/upgrade-enforcement.mjs";
import { isInWalletQuietPeriod } from "./state/upgrade-voting.mjs";
import { isBuyableLotStatus } from "./state/market-ledger.mjs";

export const STATUS_VIEW_RAW_VERSION = 1;

export function publicNodeExclusions(nodeLedger) {
  const deviantStakeTxids = [
    ...new Set(
      [...(nodeLedger.deviantStakeTxids ?? []), ...(nodeLedger.deviantStakeTxidSet ?? [])].map((stakeTxid) =>
        String(stakeTxid).toLowerCase(),
      ),
    ),
  ].sort();
  return {
    deviantStakeTxids,
    upgradeRequired: jsonSafe(nodeLedger.upgradeRequired ?? null),
  };
}

/** Payout scripts eligible at the proposed inclusion height, using the same rule as voucher accounting. */
export function validNodePayoutScripts(statusView, height) {
  if (!Number.isSafeInteger(height) || height < 0) throw new TypeError("height must be a nonnegative safe integer");
  const nodes = statusView?.nodes;
  if (!nodes || !Array.isArray(nodes.stakes) || !Array.isArray(nodes.digests)) {
    throw new TypeError("status view nodes must contain stakes and digests arrays");
  }
  if (
    nodes.deviantStakeTxids !== undefined &&
    (!Array.isArray(nodes.deviantStakeTxids) ||
      !nodes.deviantStakeTxids.every((stakeTxid) => typeof stakeTxid === "string"))
  ) {
    throw new TypeError("status view deviantStakeTxids must be a string array");
  }
  const required = nodes.upgradeRequired;
  if (
    required !== undefined &&
    required !== null &&
    (typeof required !== "object" ||
      Array.isArray(required) ||
      !Number.isSafeInteger(required.V) ||
      required.V < 0 ||
      !Number.isSafeInteger(required.H) ||
      required.H < 0)
  ) {
    throw new TypeError("status view upgradeRequired must be null or { V, H } safe integers");
  }
  // The derived digest index is rebuilt from digests by latestDigestHeightIndex, as for checkpoint restore.
  const ledger = {
    stakes: new Map(nodes.stakes.map((stake) => [stake.stakeTxid, stake])),
    digests: nodes.digests,
    deviantStakeTxids: nodes.deviantStakeTxids ?? [],
    upgradeRequired: required ?? null,
    params: { digestIntervalBlocks: STATUS_DIGEST_INTERVAL_BLOCKS },
  };
  const payoutScripts = [
    ...new Set(getValidMarketNodes(ledger, height).map((stake) => stake.nodePayoutScriptHex.toLowerCase())),
  ].sort();
  return {
    payoutScripts,
    checkedDeviantAndOutdated: nodes.deviantStakeTxids !== undefined && required !== undefined,
  };
}
/** Parse the JSON-safe representation emitted for a Map: an ordered list of [key, value] pairs. */
export function parseStatusViewMapEntries(list, label) {
  if (!Array.isArray(list) || !list.every((entry) => Array.isArray(entry) && entry.length === 2)) {
    throw new TypeError(`status view ${label} must be a list of [key, value] pairs`);
  }
  return new Map(list);
}

// BigInt becomes a decimal string, Map a list of [key, value] pairs, Set a list; everything else is copied as is.
export function jsonSafe(value) {
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Map) return [...value].map(([key, entry]) => [jsonSafe(key), jsonSafe(entry)]);
  if (value instanceof Set) return [...value].map(jsonSafe);
  if (value instanceof Uint8Array) return Array.from(value, (byte) => byte.toString(16).padStart(2, "0")).join("");
  if (Array.isArray(value)) return value.map(jsonSafe);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, jsonSafe(entry)]));
  }
  return value;
}

/** Market open status at `height` on `network`, the one computation /status and /status-view share. */
export function marketOpenStatusAt({ ledger, nodeLedger, height, network }) {
  assertSupportedNetwork(network);
  if (height < 0) return null;
  return getMarketOpenStatus(
    {
      marketOpenedAtHeight: nodeLedger.marketOpenedAtHeight ?? null,
      marketCandidateSinceHeight: nodeLedger.marketCandidateSinceHeight ?? null,
      mintCloseHeight: ledger.mintCloseHeight ?? null,
      validNodeCount: countValidMarketNodes(nodeLedger, height),
    },
    height,
    NETWORK_MARKET_PARAMETERS[network],
  );
}

// A listing as the chain shows it, with the lots a wallet can still act on: open lots and lots an upgrade expired
// (upgrade_expired, which a buyer can still buy at the listed price and the seller can still CANCEL for a full
// refund). Each lot carries its status. Sold and refunded lots, and listings with none of the two kinds, are omitted.
export function publicListing(listing) {
  const openLots = listing.lots.filter((lot) => isBuyableLotStatus(lot.status));
  if (openLots.length === 0) return null;
  return jsonSafe({
    id: listing.id,
    // The node replay assigned at LIST confirmation (null: no valid node, the no-referrer script is paid); BUY pays it.
    assignedStakeTxid: listing.assignedStakeTxid ?? null,
    nodePayoutScriptHex: listing.nodePayoutScriptHex,
    sellerRefundPk: listing.sellerRefundPk,
    sellerRefundViewPkHex: listing.sellerRefundViewPkHex,
    rulesVersion: listing.rulesVersion,
    lots: openLots.map((lot) => ({
      lotIndex: lot.lotIndex,
      valueAtomic: lot.valueAtomic,
      unitPriceSats: lot.unitPriceSats,
      status: lot.status,
      anchorOutpoint: lot.anchorOutpoint,
      anchorScriptHex: lot.anchorScriptHex ?? null,
      // Height of the block that confirmed the LIST (the lot's confirmedHeight, already in the state root lot leaf).
      listedHeight: lot.confirmedHeight ?? null,
    })),
  });
}

/** The node's GET /status-view: public chain state at the snapshot height, nothing about any client. */
export function createStatusViewRaw({
  ledger,
  nodeLedger,
  height,
  stateRoot,
  network,
  referralMode = undefined,
  // Only tests pass another network's phases.
  launchPhase = launchPhaseFor(network),
}) {
  assertSupportedNetwork(network);
  if (!Number.isSafeInteger(height) || height < 0) throw new TypeError("a nonnegative height is required");
  const mint = createMintStatusView({ state: ledger, height, network, referralMode });
  const open = marketOpenStatusAt({ ledger, nodeLedger, height, network });
  // The shared prediction includes a wallet submission block before LIST confirmation.
  const predictedListingHeight = predictListingHeight(height);
  const allowedRefHeights = allowedListRefHeights(ledger.priceHistory ?? [], predictedListingHeight);
  const currentRefHeight = allowedRefHeights.at(-1) ?? null;
  const previousRefHeight = allowedRefHeights.at(-2) ?? null;
  return {
    version: STATUS_VIEW_RAW_VERSION,
    network,
    height,
    stateRoot,
    mint: {
      ...jsonSafe(mint),
      entitlements: [...(ledger.pendingEntitlements ?? new Map())].map(([id, row]) => jsonSafe({ ...row, id })),
    },
    market: {
      ...jsonSafe(open ?? {}),
      currentPrice: ledger.currentPrice ?? null,
      priceHistory: jsonSafe(ledger.priceHistory ?? []),
      predictedListingHeight,
      currentRefHeight,
      previousRefHeight,
      allowedRefHeights,
      listings: [...ledger.listings.values()].map(publicListing).filter(Boolean),
    },
    nodes: {
      marketOpenedAtHeight: nodeLedger.marketOpenedAtHeight ?? null,
      stakes: jsonSafe([...(nodeLedger.stakes?.values?.() ?? [])]),
      digests: jsonSafe(nodeLedger.digests ?? []),
      ...publicNodeExclusions(nodeLedger),
    },
    referrers: jsonSafe(ledger.referrers ?? new Map()),
    referralBindings: jsonSafe(ledger.referralBindings ?? new Map()),
    ...statusRuleState(nodeLedger, height),
    ...ruleDocumentsStatusField(network),
    ...launchPhaseStatusField(launchPhase, {
      height,
      mintCloseHeight: ledger.mintCloseHeight,
      ruleVersionAt: (blockHeight) => activeRuleVersionAt(nodeLedger, blockHeight),
    }),
  };
}

// The rule state for a payload built now (spec-upgrade-safety R4), for the next block: the header rule version it must
// carry, this node's own upgrade status and whether the wallet quiet period [H - 12, H) applies. Wallet builders read
// these from the statusView (wallet-api/payload-rule-guard.mjs).
export function statusRuleState(nodeLedger, height) {
  // consensus-math-allow: the next block height, never below genesis.
  const nextHeight = Math.max(0, height + 1);
  return {
    ruleVersion: activeRuleVersionAt(nodeLedger, nextHeight),
    upgrade: {
      status: getNodeUpgradeStatus(nodeLedger, nextHeight),
      quietPeriod: isInWalletQuietPeriod(nextHeight, nodeLedger?.upgradeRequired ?? null),
    },
  };
}

/**
 * The wallet's statusView from a node's raw view. `params` are the wallet's own: `network`, its bundled consensus
 * `config` and the pinned `proofKeys`. Nothing the node sends can choose config, keys or payout scripts.
 */
export function buildStatusView(statusRaw, { network, config, proofKeys = {} }) {
  if (!statusRaw || statusRaw.version !== STATUS_VIEW_RAW_VERSION) {
    throw new TypeError(`status view must be version ${STATUS_VIEW_RAW_VERSION}`);
  }
  if (statusRaw.network !== network) throw new TypeError(`status view is for ${statusRaw.network}, not ${network}`);
  if (config?.protocol?.network !== network) throw new TypeError("wallet config is not for this network");
  if (!Number.isSafeInteger(statusRaw.height) || statusRaw.height < 0) throw new TypeError("status view height");
  const predictedListingHeight = predictListingHeight(statusRaw.height);
  const allowedRefHeights = allowedListRefHeights(statusRaw.market?.priceHistory ?? [], predictedListingHeight);
  // The network is named by the wallet's config (config.protocol.network), not by a top-level field: a top-level
  // network marks a node /status response, which carries its own protocol envelope.
  return {
    ...getStatusViewCoreAddresses(network),
    height: statusRaw.height,
    stateRoot: statusRaw.stateRoot,
    config,
    proofKeys,
    mint: { ...statusRaw.mint },
    market: {
      ...statusRaw.market,
      open: statusRaw.market?.open === true,
      predictedListingHeight,
      allowedRefHeights,
      currentRefHeight: allowedRefHeights.at(-1) ?? null,
      previousRefHeight: allowedRefHeights.at(-2) ?? null,
    },
    nodes: { ...statusRaw.nodes },
    referrers: parseStatusViewMapEntries(statusRaw.referrers, "referrers"),
    referralBindings: parseStatusViewMapEntries(statusRaw.referralBindings, "referralBindings"),
    // Taken from the node; wallets check them against other nodes (verifyNodeEndpointAgreement) before trading.
    ...(statusRaw.ruleVersion === undefined ? {} : { ruleVersion: statusRaw.ruleVersion }),
    ...(statusRaw.upgrade === undefined ? {} : { upgrade: { ...statusRaw.upgrade } }),
    ...(statusRaw.launchPhase === undefined ? {} : { launchPhase: { ...statusRaw.launchPhase } }),
    ...(statusRaw.ruleDocuments === undefined ? {} : { ruleDocuments: { ...statusRaw.ruleDocuments } }),
  };
}

/** Throws when a built status view does not match the wallet's network parameters. */
export function verifyStatusViewAgainstParams(statusView, network) {
  assertSupportedNetwork(network);
  if (statusView?.config?.protocol?.network !== network) throw new TypeError(`status view is not for ${network}`);
  if (statusView?.mint?.mintStartHeight !== getMintStartHeight(network)) {
    throw new RangeError("status view mintStartHeight does not match network consensus parameters");
  }
  assertStatusViewMatchesProtocol(statusView, network);
  assertMarketConfigMatchesConsensus(statusView.config?.market, { strict: true, network });
  return true;
}

// M5 node data API: one pure function per read-only endpoint. Each takes a snapshot captured between blocks
// (chain-follower read()) and returns plain JSON-ready data. Nothing here writes to the ledgers.
import * as consensusParameters from "../src/consensus-params.mjs";
import { MAX_SCAN_BLOCKS_PER_PAGE } from "../wallet-api/node-discovery.mjs";
import { SCAN_ACC_VERSION } from "../src/scan-accumulator.mjs";
import { LOTS_DIGEST_VERSION, lotsDigest } from "../src/lots-digest.mjs";
import { recordedFloor } from "./explorer.mjs";
import {
  BN254_SCALAR_MODULUS,
  ATOMIC_PER_ZSAT,
  REFUND_RHO_DOMAIN,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { ruleDocumentsStatusField } from "../../packages/zsat-core/src/rules/rule-documents.mjs";
import { launchPhaseFor, launchPhaseStatusField } from "../../packages/zsat-core/src/params/launch-phase.mjs";
import { ruleVersionsOf } from "../../packages/zsat-core/src/params/rule-versions.mjs";
import {
  createStatusViewRaw,
  jsonSafe,
  marketOpenStatusAt,
  publicNodeExclusions,
} from "../../packages/zsat-core/src/status-view-raw.mjs";
import { countValidMarketNodes } from "../../packages/zsat-core/src/state/node-ledger.mjs";
import { isBuyableLotStatus } from "../../packages/zsat-core/src/state/market-ledger.mjs";
import { getMarketPriceView } from "../../packages/zsat-core/src/rules/market-price-view.mjs";
import { protocolDestinations } from "../../packages/zsat-core/src/rules/protocol-destinations.mjs";
import { createMintStatusView } from "../../packages/zsat-core/src/status-view.mjs";
import {
  getMintStartHeight,
  assertSupportedNetwork,
  minimumStakeAtomicForRuleVersion,
  MINT_REFERRAL_MODES,
  mintEconomicsFor,
  mintTotalSupplyAtomic,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import {
  activeRuleVersionAt,
  getNodeUpgradeStatus,
  isImplementedUpgrade,
  requiredUnimplementedUpgrade,
} from "../../packages/zsat-core/src/state/upgrade-enforcement.mjs";
import { isInWalletQuietPeriod } from "../../packages/zsat-core/src/state/upgrade-voting.mjs";
import {
  StateProofRequestError,
  buildStateProofResponse,
  parseStateProofItems,
  verifyStateProof,
} from "../../packages/zsat-core/src/state/state-proof.mjs";
import {
  buyProofItemTexts,
  referralBindingKeyForScriptHex,
} from "../../packages/zsat-core/src/state/buy-proof-view.mjs";
import { stateRootV2CacheFor } from "../../packages/zsat-core/src/state/state-root-v2-cache.mjs";
import { stateRootContentGroup } from "../../packages/zsat-core/src/state/market-state.mjs";
import { listNodeEndpoints } from "../../packages/zsat-core/src/rules/node-endpoints.mjs";

export const MAX_LOTS_PER_PAGE = 500;
export { MAX_SCAN_BLOCKS_PER_PAGE };
const DECIMAL_PATTERN = /^(0|[1-9][0-9]{0,77})$/;

// Works for numbers, BigInts and strings alike; never subtracts, so mixed magnitudes cannot overflow or throw.
function compareAscending(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

// Field elements arrive as canonical decimal strings, the form the ledger stores them in.
export function parseFieldElement(text, label) {
  if (typeof text !== "string" || !DECIMAL_PATTERN.test(text) || BigInt(text) >= BN254_SCALAR_MODULUS) {
    throw new RangeError(`${label} must be a canonical decimal field element`);
  }
  return text;
}

// This node's upgrade view for the next block (spec-upgrade-safety R3/R4), not rooted:
// - runningVersion: the highest rule version this software implements;
// - status: CURRENT, UPGRADE_REQUIRED (an upgrade this software does not implement has locked in) or OUTDATED (that
//   upgrade is active at the next block; the node refuses new trading requests, see server.mjs);
// - requiredUpgrade: that upgrade's { V, H, ruleHash }, or null;
// - lockedUpgrade: the rooted record of the highest locked upgrade { V, H } on every software version, or null;
// - quietPeriod: the next block is in [H - 12, H) of lockedUpgrade, so wallets build no LIST, BUY or TRANSFER;
// - proposals: up to MAX_STATUS_UPGRADE_PROPOSALS upgrade proposals, so operators can follow signalling and lock-in:
//   every signalling, locked-in or active one first, then the most recent finished ones (signalCount: stakes whose
//   latest signal backs it while it signals; implemented: this software runs its rules); proposalCount is the total.
export const MAX_STATUS_UPGRADE_PROPOSALS = 32;
const LIVE_PROPOSAL_STATUSES = new Set(["DEFINED", "SIGNALING", "LOCKED_IN", "ACTIVE"]);

// Live proposals first, then by first signal height, newest first; ids break ties.
function statusProposalOrder(left, right) {
  const live = Number(LIVE_PROPOSAL_STATUSES.has(right.status)) - Number(LIVE_PROPOSAL_STATUSES.has(left.status));
  if (live !== 0) return live;
  if (left.firstSignalHeight !== right.firstSignalHeight) return right.firstSignalHeight - left.firstSignalHeight;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

export function nodeUpgradeView(nodeLedger, height) {
  const ruleVersions = ruleVersionsOf(nodeLedger);
  const nextHeight = Math.max(0, height + 1);
  const required = requiredUnimplementedUpgrade(nodeLedger);
  const lockedUpgrade = nodeLedger?.upgradeRequired ?? null;
  return {
    runningVersion: ruleVersions.maxSupportedVersion,
    status: getNodeUpgradeStatus(nodeLedger, nextHeight),
    requiredUpgrade: required
      ? { V: required.version, H: required.activationHeight, ruleHash: required.ruleHash }
      : null,
    lockedUpgrade: lockedUpgrade ? { V: lockedUpgrade.V, H: lockedUpgrade.H } : null,
    quietPeriod: isInWalletQuietPeriod(nextHeight, lockedUpgrade),
    proposalCount: nodeLedger?.upgradeVoting?.proposals?.length ?? 0,
    proposals: [...(nodeLedger?.upgradeVoting?.proposals ?? [])]
      .sort(statusProposalOrder)
      .slice(0, MAX_STATUS_UPGRADE_PROPOSALS)
      .map((proposal) => ({
        id: proposal.id,
        channel: proposal.channel,
        V: proposal.version,
        H: proposal.activationHeight,
        ruleHash: proposal.ruleHash,
        proposerStakeTxid: proposal.proposerStakeTxid ?? null,
        status: proposal.status,
        implemented: isImplementedUpgrade(proposal, ruleVersions),
        firstSignalHeight: proposal.firstSignalHeight,
        windowEndHeight: proposal.windowEndHeight,
        closedHeight: proposal.closedHeight ?? null,
        signalCount: proposal.latestSignals?.length ?? 0,
        voteCount: proposal.votes?.length ?? 0,
        requiredVotes: proposal.requiredVotes ?? null,
      })),
  };
}

export function statusView(
  snapshot,
  {
    network,
    referralMode = undefined,
    syncStoppedAtHeight,
    scanAccStoppedAtHeight = null,
    proofKeySha256,
    publicApiUrl = "",
    digest,
    relay = null,
    presignForwarding = null,
    // Only tests pass another network's phases.
    launchPhase = launchPhaseFor(network),
  },
) {
  assertSupportedNetwork(network);
  const { ledger, nodeLedger, height, stateRoot } = snapshot;
  const validNodeCount = height < 0 ? 0 : countValidMarketNodes(nodeLedger, height);
  const destinations = protocolDestinations(network);
  const mintStatus = height < 0 ? null : createMintStatusView({ state: ledger, height, network, referralMode });
  const market = marketOpenStatusAt({ ledger, nodeLedger, height, network });
  const openStatus = market ?? null;
  // The rule version the next block runs under (activeRuleVersionAt): payloads built now must carry it, and a STAKE
  // in that block must meet its minimum.
  const nextBlockRuleVersion = activeRuleVersionAt(nodeLedger, Math.max(0, height + 1));
  const minimumStakeAtomic = minimumStakeAtomicForRuleVersion(network, nextBlockRuleVersion);
  const btcReferral =
    mintEconomicsFor({ protocol: { network }, mint: referralMode === undefined ? {} : { referral_mode: referralMode } })
      .mode === MINT_REFERRAL_MODES.BTC_10PCT;
  const referrers = Object.fromEntries(
    [...ledger.referrers]
      .sort(([left], [right]) => compareAscending(left, right))
      .map(([ownerPk, referrer]) => [
        ownerPk,
        {
          eligible: referrer.eligible === true,
          payoutScriptHex: referrer.payoutScriptHex ?? null,
          previousPayoutScriptHex: referrer.previousPayoutScriptHex ?? null,
          registrationHeight: referrer.registrationHeight ?? null,
          changedAtHeight: referrer.changedAtHeight ?? null,
          payoutSeq: String(referrer.payoutSeq ?? 0),
          // "btc-10pct" only: what qualified the referrer, so a wallet can tell why it may register (review 23 low).
          // The original rule's /status is unchanged.
          ...(btcReferral ? { qualification: jsonSafe(referrer.qualification ?? null) } : {}),
        },
      ]),
  );
  return {
    network,
    publicApiUrl,
    digest: digest ?? { state: "disabled" },
    // Whether this node's relay wallet can fund quotes: disabled, unknown, ready or insufficient_funds (no balances).
    relay: relay ?? { state: "disabled" },
    // M22: forwarding of sellers' presignatures to the other nodes, per peer (presign-forwarding.mjs status).
    presignForwarding: presignForwarding ?? { state: "disabled" },
    height,
    blockHash: tipBlockHash(snapshot),
    ruleVersion: nextBlockRuleVersion,
    upgrade: nodeUpgradeView(nodeLedger, height),
    // Networks with rule documents only: the hashes of the rules and of the network's parameters (docs/rules).
    ...ruleDocumentsStatusField(network),
    // Staged networks only: which payload types the chain accepts (params/launch-phase.mjs).
    ...launchPhaseStatusField(launchPhase, {
      height,
      mintCloseHeight: ledger.mintCloseHeight,
      ruleVersionAt: (blockHeight) => activeRuleVersionAt(nodeLedger, Math.max(0, blockHeight)),
    }),
    stateRoot,
    referrers,
    nodes: publicNodeExclusions(nodeLedger),
    market,
    protocol: {
      treasuryScriptHex: destinations.treasuryScriptHex,
      voucherPayoutScriptHex: destinations.voucherPayoutScriptHex,
      privacyPayoutScriptHex: destinations.privacyPayoutScriptHex,
      noReferrerPayoutScriptHex: destinations.noReferrerPayoutScriptHex,
      refundRhoDomain: REFUND_RHO_DOMAIN.toString(),
      proofKeySha256: { ...proofKeySha256 },
    },
    stats: {
      mintStartHeight: mintStatus?.mintStartHeight ?? getMintStartHeight(network),
      mintCloseHeight: mintStatus?.closeHeight ?? null,
      mintSoldAtomic: mintStatus?.mintSoldAtomic ?? null,
      mintedShares: mintStatus?.mintedShares ?? null,
      validNodeCount,
      minimumStakeAtomic: minimumStakeAtomic.toString(),
      minimumStakeZsat: (minimumStakeAtomic / ATOMIC_PER_ZSAT).toString(),
      marketOpenHeight: openStatus?.opensAtHeight ?? null,
      blocksUntilMarketOpen:
        openStatus?.opensAtHeight === null || openStatus?.opensAtHeight === undefined
          ? null
          : Math.max(0, openStatus.opensAtHeight - height),
    },
    // Only whether following stopped and at which height; the cause stays in the operator log.
    syncStoppedAtHeight: syncStoppedAtHeight ?? null,
    // Wallet scan v2: the height from which this node stopped writing scanAcc after an error (null: it did not).
    scanAccStoppedAtHeight,
  };
}

// The frontend compares these against its own copy; they are the same constants the validator runs with. The share
// size, its referral reward and the supply follow the node's MINT referral mode (review 23 M-3): under the original
// rule the view is exactly the constants; under "btc-10pct" those values are the mode's.
export function paramsView({ network = null, referralMode = undefined } = {}) {
  const view = Object.fromEntries(
    Object.keys(consensusParameters)
      .sort()
      .map((name) => [name, consensusParameters[name]]),
  );
  if (network === null) return view;
  const mintConfig = { protocol: { network }, mint: referralMode === undefined ? {} : { referral_mode: referralMode } };
  const economics = mintEconomicsFor(mintConfig);
  if (economics.mode !== MINT_REFERRAL_MODES.BTC_10PCT) return view;
  return {
    ...view,
    ZSAT_PER_SHARE: economics.zsatPerShare,
    ATOMIC_PER_SHARE: economics.atomicPerShare,
    MINT_BASE_SATS_PER_SHARE: economics.baseSatsPerShare,
    REFERRAL_REWARD_ATOMIC_PER_SHARE: economics.referralRewardAtomicPerShare,
    MINT_TOTAL_SUPPLY_ATOMIC: mintTotalSupplyAtomic(mintConfig),
  };
}

// anchorMempool (optional) adds the non-consensus anchorSpentInMempool / anchorSpendingTxid fields (anchor-mempool.mjs).
// Fable L-1: a query's lotsDigest is the same for every request at one (height, blockHash, price bounds), so the node
// computes it once per block and query. Kept per ledger (one per node) for the newest view only; at most
// LOTS_DIGEST_CACHE_ENTRIES price bound pairs, the cache starts over when full.
const LOTS_DIGEST_CACHE_ENTRIES = 64;
const lotsDigestCache = new WeakMap();

function cachedLotsDigest(snapshot, blockHash, { network, minPriceSats, maxPriceSats }, lots) {
  const view = `${network}|${snapshot.height}|${blockHash}`;
  let entry = lotsDigestCache.get(snapshot.ledger);
  if (!entry || entry.view !== view || entry.digests.size >= LOTS_DIGEST_CACHE_ENTRIES) {
    entry = { view, digests: new Map() };
    lotsDigestCache.set(snapshot.ledger, entry);
  }
  const bounds = `${minPriceSats}|${maxPriceSats}`;
  let digest = entry.digests.get(bounds);
  if (digest === undefined) {
    digest = lotsDigest({ network, height: snapshot.height, blockHash, minPriceSats, maxPriceSats, lots });
    entry.digests.set(bounds, digest);
  }
  return digest;
}

export function marketLotsView(
  snapshot,
  { minPriceSats = null, maxPriceSats = null, offset = 0, limit, anchorMempool = null, network = null },
) {
  const lots = [];
  for (const listing of snapshot.ledger.listings.values()) {
    for (const lot of listing.lots) {
      if (!isBuyableLotStatus(lot.status)) continue;
      if (minPriceSats !== null && lot.unitPriceSats < minPriceSats) continue;
      if (maxPriceSats !== null && lot.unitPriceSats > maxPriceSats) continue;
      lots.push({
        listingTxid: listing.id,
        lotIndex: lot.lotIndex,
        unitPriceSats: lot.unitPriceSats,
        priceSats: lot.priceSats,
        valueAtomic: lot.valueAtomic,
        status: lot.status,
        // Height of the block that confirmed the LIST (lot.confirmedHeight, part of the state root lot leaf).
        listedHeight: lot.confirmedHeight ?? null,
        // ENCODING.md "LIST node assignment": null when no node was valid and the no-referrer script is paid.
        assignedStakeTxid: listing.assignedStakeTxid ?? null,
        nodePayoutScriptHex: listing.nodePayoutScriptHex ?? null,
        ...(anchorMempool ? anchorMempool.lotFields(listing.id, lot.lotIndex) : {}),
      });
    }
  }
  // Sort key: unit price, then listing txid, then lot index, so every node lists lots in the same order.
  lots.sort(
    (left, right) =>
      compareAscending(left.unitPriceSats, right.unitPriceSats) ||
      compareAscending(left.listingTxid, right.listingTxid) ||
      compareAscending(left.lotIndex, right.lotIndex),
  );
  const blockHash = tipBlockHash(snapshot);
  return {
    height: snapshot.height,
    // Wallet scan v2 (M20): the view's block hash and a digest over every lot this query matches (all pages), so a
    // wallet compares the lot list with other nodes at the same (height, blockHash). lots-digest.mjs.
    blockHash,
    ...(network === null
      ? {}
      : {
          lotsDigestVersion: LOTS_DIGEST_VERSION,
          lotsDigest: cachedLotsDigest(snapshot, blockHash, { network, minPriceSats, maxPriceSats }, lots),
        }),
    total: lots.length,
    offset,
    lots: lots.slice(offset, offset + limit),
  };
}

// M14: the price history and price events grow by up to one record every PRICE_EVAL_INTERVAL_BLOCKS blocks, so
// /market/price sends only the newest records: by default the newest 2016 of each (about 84 days), at most 20,000
// (well under the frontend's 1 MB cap on this answer). historyFrom drops records below a height. The counts give the
// full lengths, and the truncated flags say whether records were left out.
export const DEFAULT_PRICE_RECORDS_PER_VIEW = 2016;
export const MAX_PRICE_RECORDS_PER_VIEW = 20_000;

// The newest `limit` records at or above `fromHeight` (null: no lower bound). Records are in height order.
function newestPriceRecords(records, { fromHeight, limit }) {
  const eligible = fromHeight === null ? records : records.filter((record) => record.height >= fromHeight);
  return eligible.slice(Math.max(0, eligible.length - limit));
}

export function marketPriceView(snapshot, { historyFrom = null, historyLimit = DEFAULT_PRICE_RECORDS_PER_VIEW } = {}) {
  if (snapshot.height < 0) return null;
  const view = getMarketPriceView({ ledger: snapshot.ledger, height: snapshot.height });
  const window = { fromHeight: historyFrom, limit: historyLimit };
  const priceHistory = newestPriceRecords(view.priceHistory, window);
  const priceEvents = newestPriceRecords(view.priceEvents, window);
  return {
    ...view,
    priceHistory,
    priceEvents,
    priceHistoryCount: view.priceHistory.length,
    priceEventsCount: view.priceEvents.length,
    priceHistoryTruncated: priceHistory.length < view.priceHistory.length,
    priceEventsTruncated: priceEvents.length < view.priceEvents.length,
  };
}

export function nodesView(snapshot) {
  return { height: snapshot.height, nodes: listNodeEndpoints(snapshot) };
}

export function mintStageView(snapshot, { network, referralMode = undefined } = {}) {
  assertSupportedNetwork(network);
  // Before the first block (height -1) nothing is sold yet; the stage table is the one at height 0.
  const mint = createMintStatusView({ state: snapshot.ledger, height: snapshot.height, network, referralMode });
  const { mintedShares, mintSoldAtomic, closeHeight, ...stage } = mint;
  return {
    ...stage,
    height: snapshot.height,
    mintSoldAtomic,
    soldShares: mintedShares,
    mintCloseHeight: closeHeight,
  };
}

// A scan page stops before it would grow past this many JSON bytes, so one page always fits the API response cap with
// room to spare. A page holds at least one block however large that block's record is.
export const SCAN_PAGE_BYTE_BUDGET = 1_500_000;
const scanRecordBytes = new WeakMap();

// JSON size of a block's scan record, measured once per record (records never change after they are stored).
function scanRecordSize(record, scanRecord) {
  let size = scanRecordBytes.get(record);
  if (size === undefined) {
    size = JSON.stringify(scanRecord, (key, item) => (typeof item === "bigint" ? item.toString() : item)).length;
    scanRecordBytes.set(record, size);
  }
  return size;
}

// Raw protocol payloads plus each block's note-tree leaf range. Wallets decode and trial-decrypt locally; the node
// never sees a viewing key. A page ends early when the next block would pass SCAN_PAGE_BYTE_BUDGET; nextHeight names
// the block the next request starts at.
export function notesScanView(snapshot, { fromHeight, limit }) {
  const blocks = [];
  // Heights below the first block record hold nothing; skipping them leaves the page and nextHeight unchanged.
  let height = Math.max(fromHeight, recordedFloor(snapshot));
  let pageBytes = 0;
  while (height <= snapshot.height && blocks.length < limit) {
    const record = snapshot.blockRecords.get(height);
    if (record) {
      const { explorer, ...scanRecord } = record;
      const size = scanRecordSize(record, scanRecord);
      if (blocks.length > 0 && pageBytes + size > SCAN_PAGE_BYTE_BUDGET) break;
      pageBytes += size;
      blocks.push(scanRecord);
    }
    height += 1;
  }
  return {
    height: snapshot.height,
    fromHeight,
    nextHeight: height <= snapshot.height ? height : null,
    // Wallet scan v2: the version of the scanAcc each block carries (absent on a node restored from a checkpoint).
    scanAccVersion: SCAN_ACC_VERSION,
    blocks,
  };
}

// Captures what the path needs synchronously: a cached tree that is still the chain's tree at its own height needs only
// the leaves added since; otherwise every leaf. The caller hashes after the snapshot is released.
export function merklePathInput(snapshot, commitment, cachedTree = null) {
  const leafIndex = snapshot.commitmentLeafIndex.get(commitment);
  if (leafIndex === undefined) return null;
  const leaves = snapshot.ledger.noteCommitments;
  const cacheIsCurrent =
    cachedTree !== null &&
    cachedTree.leafCount <= leaves.length &&
    snapshot.blockRecords.get(cachedTree.height)?.noteRoot === cachedTree.root;
  const baseLeafCount = cacheIsCurrent ? cachedTree.leafCount : 0;
  return {
    height: snapshot.height,
    leafIndex,
    noteRoot: snapshot.blockRecords.get(snapshot.height)?.noteRoot,
    baseLeafCount,
    newLeaves: leaves.slice(baseLeafCount).map(String),
  };
}

// GET /notes/scan-commitment/:height (wallet scan v2): the scanAcc of the block record at a height with the block's
// hash and roots, so a wallet that scanned through that height from another node can compare one short answer. null
// when this node holds no record there (outside its replayed range) or no scanAcc (restored from a checkpoint).
export function scanCommitmentView(snapshot, height) {
  const record = snapshot.blockRecords.get(height);
  if (!record || record.scanAcc === undefined) return null;
  return {
    version: SCAN_ACC_VERSION,
    height,
    // As the /notes/scan block shows them, so a wallet compares like with like.
    hash: record.hash,
    stateRoot: record.stateRoot,
    noteRoot: String(record.noteRoot),
    scanAcc: record.scanAcc,
  };
}

export function nullifierView(snapshot, nullifier) {
  return { height: snapshot.height, nullifier, spent: snapshot.ledger.spentNullifiers.has(nullifier) };
}

export function digestsView(snapshot, height) {
  const localRoot = snapshot.blockRecords.get(height)?.stateRoot ?? null;
  const digests = snapshot.nodeLedger.digests
    .filter((digest) => digest.height === height)
    .map((digest) => ({
      stakeTxid: digest.stakeTxid,
      stateRoot: digest.stateRoot,
      runningVersion: digest.runningVersion,
      matchesLocalRoot: localRoot === null ? null : digest.stateRoot === localRoot,
    }))
    .sort((left, right) => compareAscending(left.stakeTxid, right.stakeTxid));
  return { height, localRoot, digests };
}

// Price records /status-view keeps (about 36 days); a wallet needs the newest two.
export const STATUS_VIEW_PRICE_RECORDS = 144;

// Each stake's newest DIGEST, in the order of the full list.
function newestDigestPerStake(digests) {
  const newestIndexByStake = new Map();
  digests.forEach((digest, index) => {
    const newest = newestIndexByStake.get(digest.stakeTxid);
    if (newest === undefined || digest.height > digests[newest].height) newestIndexByStake.set(digest.stakeTxid, index);
  });
  const keep = new Set(newestIndexByStake.values());
  return digests.filter((digest, index) => keep.has(index));
}

// GET /status-view: the public chain state a wallet builds its statusView from (buildStatusView); null before the
// first block.
export function statusViewRawView(
  snapshot,
  { network, referralMode = undefined, presignStore = null, anchorMempool = null },
) {
  assertSupportedNetwork(network);
  if (snapshot.height < 0) return null;
  const raw = createStatusViewRaw({
    ledger: snapshot.ledger,
    nodeLedger: snapshot.nodeLedger,
    height: snapshot.height,
    stateRoot: snapshot.stateRoot,
    network,
    referralMode,
  });
  // M14: both lists grow with the chain. A wallet reads only the two newest price checkpoints before its LIST height
  // (allowedListRefHeights) and each stake's newest DIGEST (hasRecentDigest, relay-node-check), so the view keeps the
  // newest STATUS_VIEW_PRICE_RECORDS price records and each stake's newest DIGEST; the counts give the full lengths.
  // /market/price pages the full price history and /digests/:height lists the DIGESTs at a height.
  raw.market.priceHistoryCount = raw.market.priceHistory.length;
  raw.market.priceHistory = raw.market.priceHistory.slice(-STATUS_VIEW_PRICE_RECORDS);
  raw.nodes.digestCount = raw.nodes.digests.length;
  raw.nodes.digests = newestDigestPerStake(raw.nodes.digests);
  // Whether this node holds a verified presignature for each open lot (a BUY needs one).
  for (const listing of raw.market.listings) {
    for (const lot of listing.lots) {
      lot.presigned = presignStore ? presignStore.hasPresign(listing.id, lot.lotIndex) : false;
      if (anchorMempool) Object.assign(lot, anchorMempool.lotFields(listing.id, lot.lotIndex));
    }
  }
  return { ...raw, blockHash: tipBlockHash(snapshot) };
}

// The hash of the block at the snapshot height; null before the first block. Clients compare (height, blockHash,
// stateRoot) from /status or /status-view with the same triple in a state proof.
export function tipBlockHash(snapshot) {
  const hash = snapshot.blockRecords?.get(snapshot.height)?.hash;
  return hash === undefined ? null : String(hash).toLowerCase();
}

// GET /state-proof and /buy-proof: proofs at the snapshot tip, read from the live state-root cache. The node verifies
// its own answer before sending it, so a cache that no longer matches the tip yields STATE_PROOF_UNAVAILABLE.
export const STATE_PROOF_MAX_RESPONSE_BYTES = 256 * 1024;

export function stateProofView(snapshot, itemTexts) {
  const items = parseStateProofItems(itemTexts);
  const blockHash = tipBlockHash(snapshot);
  if (snapshot.height < 0 || blockHash === null) {
    throw new StateProofRequestError("NODE_SYNCING", "the node has no block to prove against yet");
  }
  const cache = stateRootV2CacheFor(snapshot.ledger);
  const response = buildStateProofResponse({
    cache,
    height: snapshot.height,
    blockHash,
    stateRoot: snapshot.stateRoot,
    items,
    contentFor: (group) => stateRootContentGroup(snapshot.ledger, snapshot.nodeLedger, group),
  });
  const verified = verifyStateProof(response);
  if (!verified.ok) {
    throw new StateProofRequestError(
      "STATE_PROOF_UNAVAILABLE",
      `the node's state proof failed self-check: ${verified.code}`,
    );
  }
  if (JSON.stringify(response).length > STATE_PROOF_MAX_RESPONSE_BYTES) {
    throw new StateProofRequestError("STATE_PROOF_TOO_LARGE", "the state proof exceeds 256 KB; request fewer items");
  }
  return response;
}

export function buyProofView(snapshot, { listingTxid, lotIndex, payerScriptHex, referrerPk = null }) {
  let texts;
  try {
    const bindingKey = referralBindingKeyForScriptHex(payerScriptHex);
    const boundReferrerPk = snapshot.ledger.referralBindings.get(bindingKey);
    const assignedStakeTxid = snapshot.ledger.listings.get(listingTxid)?.assignedStakeTxid ?? null;
    texts = buyProofItemTexts({
      lots: [{ listingTxid, lotIndex }],
      payerScriptHex,
      referrerPks: [boundReferrerPk, referrerPk].filter((pk) => pk !== undefined && pk !== null),
      assignedStakeTxids: assignedStakeTxid === null ? [] : [assignedStakeTxid],
    });
  } catch (error) {
    if (error instanceof TypeError) throw new StateProofRequestError("STATE_PROOF_BAD_KEY", error.message);
    throw error;
  }
  return stateProofView(snapshot, texts);
}

import { Bytes } from "../encoding/bytes.mjs";
import { createHash } from "../encoding/hash.mjs";
import { compareCodePoints } from "../encoding/canonical-order.mjs";
import { hashState } from "./state-root.mjs";
import {
  appendStateMmrValue,
  enableIncrementalSparseGroups,
  hashStateV2,
  scalarsGroupContent,
  upgradeGroupContent,
} from "./state-root-v2.mjs";
import {
  stateRootV2CacheFor,
  markLedgerStateKeyDirty,
  registerStateRootV2Lookup,
  associateNodeLedgerRootCache,
} from "./state-root-v2-cache.mjs";
import { captureMarketUndoField, captureMarketUndoKey } from "./market-undo.mjs";
import {
  projectListingFieldsForStateRoot,
  projectLotForStateRoot,
  projectReferrerForStateRoot,
} from "./state-root-projection.mjs";
import { createMarketLedger, registerMarketListing, settleMarketAnchorSpend } from "./market-ledger.mjs";
import { decodeZsatPayload } from "../encoding/zsat-payload.mjs";
import { payloadHbodyMatches } from "./market-payload-validation.mjs";
import {
  createNodeLedger,
  registerStakedNode,
  submitStakeDigest,
  requestNodeUnstake,
  completeMaturedUnstakes,
  findActiveNodeByPayoutScript,
  stakeRecordCountOf,
  updateMarketGate,
} from "./node-ledger.mjs";
import { verifyNodeDigest, verifyNodeUnstake } from "./node-signatures.mjs";
import { assertPayloadRuleVersionAtMost, hasPayloadProtocolId, isMintPayload } from "../encoding/payload-envelope.mjs";
import { computeMintCloseHeight } from "../rules/mint-claim.mjs";
import { unitPriceAtShare } from "../rules/mint-pricing.mjs";
import { nextTick, prevTick } from "../rules/price-ticks.mjs";
import { getMarketPriceView } from "../rules/market-price-view.mjs";
import { validatePriceDownshifts } from "./market-price-rate-limit.mjs";
import { createStatusViewFromConsensusState } from "../status-view.mjs";
import { PAYLOAD_TYPES } from "../encoding/payload-envelope.mjs";
import {
  ATOMIC_PER_SHARE,
  MAX_KNOWN_NOTE_ROOT_AGE_BLOCKS,
  OPENING_PRICE_FALLBACK_SATS_PER_ZSAT,
  OPENING_PRICE_POLICY,
} from "../params/consensus.mjs";
import { isTaprootScriptHex } from "../encoding/script-validation.mjs";
import { payloadCarrierStatus, rejectedPayloadFor } from "../encoding/payload-rejection.mjs";
import { payerScriptForTransaction } from "../rules/payer-script.mjs";
const sha = (value) => createHash("sha256").update(value).digest("hex");
const outpoint = (x) => `${String(x.txid).toLowerCase()}:${x.vout}`;
const isP2trScript = isTaprootScriptHex;
const scriptHash = (scriptHex) => sha(Bytes.from(String(scriptHex).toLowerCase(), "hex"));

function openLotsAtPrice(ledger, price) {
  return [...ledger.listings.values()]
    .flatMap((listing) =>
      listing.lots
        .filter((lot) => lot.status === "open" && lot.unitPriceSats === price)
        .map((lot) => ({
          listingId: listing.id,
          lotIndex: lot.lotIndex,
          height: lot.confirmedHeight ?? 0,
          txIndex: lot.confirmedTxIndex ?? 0,
        })),
    )
    .sort(
      (a, b) =>
        a.height - b.height ||
        a.txIndex - b.txIndex ||
        a.lotIndex - b.lotIndex ||
        compareCodePoints(a.listingId, b.listingId),
    );
}

function currentPriceAt(ledger, height) {
  return [...ledger.priceHistory].reverse().find((entry) => entry.height <= height)?.price ?? null;
}

/** The market's opening price after `mintedShares` shares were minted (the rule initializeMarketPrice applies). */
export function marketOpeningPrice(mintedShares, config) {
  const configuredFallback = config.market?.opening_price_fallback_unit_price;
  if (!Number.isSafeInteger(configuredFallback) || configuredFallback !== OPENING_PRICE_FALLBACK_SATS_PER_ZSAT)
    throw new TypeError("market.opening_price_fallback_unit_price must match the formal consensus parameter");
  // Project decision: use the last minted stage price; use the formal fallback only when no share was minted.
  return config.market?.opening_price_policy === OPENING_PRICE_POLICY && Number(mintedShares) > 0
    ? unitPriceAtShare(Number(mintedShares) - 1, config.mint)
    : OPENING_PRICE_FALLBACK_SATS_PER_ZSAT;
}

function initializeMarketPrice(ledger, height, config) {
  if (ledger.currentPrice !== null && ledger.currentPrice !== undefined) return;
  const openingPrice = marketOpeningPrice(ledger.mintedShares, config);
  ledger.currentPrice = openingPrice;
  ledger.resetHeight = height;
  appendStateMmrValue("price/history", ledger.priceHistory, { height, price: openingPrice });
  appendStateMmrValue("price/events", ledger.priceEvents, {
    height,
    from: null,
    to: openingPrice,
    trigger: "market_open_last_mint_stage",
  });
}

function mintPayerScript(resolved, carrierInputIndex = null) {
  return payerScriptForTransaction(
    resolved.map((item) => item.input),
    resolved.map((item) => item.prevout),
    carrierInputIndex,
    [],
  );
}

function buyerPayerScript(tx, resolved, anchorOutpoints, carrierInputIndex = null) {
  return payerScriptForTransaction(
    tx.inputs ?? [],
    resolved.map((item) => item?.prevout),
    carrierInputIndex,
    anchorOutpoints,
  );
}

function payloadFor(tx, resolvedInputs, maxSupportedRuleVersion) {
  const carrierStatus = payloadCarrierStatus(tx, resolvedInputs);
  // The extractor's own rejection names the actual carrier problem, so it wins over the carrier-input check.
  if (tx.payload_rejection !== undefined) {
    return { ...rejectedPayloadFor(tx.payload_rejection), carrierInputIndex: carrierStatus.carrierInputIndex };
  }
  const hex = tx.marketPayloadHex ?? tx.zsat_payload_hex;
  if (!hex) return null;
  let bytes;
  try {
    bytes = Bytes.from(hex, "hex");
    const attachPayloadMetadata = (payload) => {
      if (payload) {
        payload = {
          ...payload,
          carrierInputIndex: carrierStatus.carrierInputIndex,
          ...(carrierStatus.valid ? {} : { invalidReason: carrierStatus.invalidReason }),
        };
      }
      if (payload && !payload.invalidReason && bytes.length >= 8 && hasPayloadProtocolId(bytes) && bytes[4] === 1)
        return { ...payload, protocolRuleVersion: bytes.readUInt16LE(5) };
      return payload;
    };
    assertPayloadRuleVersionAtMost(bytes, maxSupportedRuleVersion);
    if (isMintPayload(bytes)) {
      try {
        return attachPayloadMetadata(decodeZsatPayload(bytes));
      } catch (error) {
        if (bytes[8] === 3)
          return {
            type: "MINT",
            carrierInputIndex: carrierStatus.carrierInputIndex,
            invalidReason: carrierStatus.valid ? `invalid mint payload: ${error.message}` : carrierStatus.invalidReason,
          };
        throw error;
      }
    }
    return attachPayloadMetadata(decodeZsatPayload(bytes));
  } catch (error) {
    if (hasPayloadProtocolId(bytes)) {
      const type = Object.entries(PAYLOAD_TYPES).find(([, id]) => id === bytes[7])?.[0] ?? "ZSAT_INVALID";
      return {
        type,
        carrierInputIndex: carrierStatus.carrierInputIndex,
        invalidReason: carrierStatus.valid ? `invalid ZSAT payload: ${error.message}` : carrierStatus.invalidReason,
      };
    }
    return null;
  }
}

function stateDigest(ledger, nodeLedger, legacyRootHasher = null, rootMode = "v2", includeStateProjection = true) {
  const rootCache = stateRootV2CacheFor(ledger);
  const buildFullState = () => {
    const listingState = [...ledger.listings.values()]
      .sort((a, b) => compareCodePoints(a.id, b.id))
      .map((listing) => ({
        ...projectListingFieldsForStateRoot(listing),
        lots: listing.lots.map(projectLotForStateRoot),
      }));
    return {
      mintedShares: ledger.mintedShares ?? 0,
      mintSoldAtomic: String(ledger.mintSoldAtomic ?? 0n),
      pendingEntitlements: [...(ledger.pendingEntitlements ?? new Map())].sort(([a], [b]) => compareCodePoints(a, b)),
      pendingClaimAtomic: String(ledger.pendingClaimAtomic ?? 0n),
      mintedAtomic: String(ledger.mintedAtomic ?? 0n),
      burnedAtomic: String(ledger.burnedAtomic ?? 0n),
      circulatingAtomic: String(ledger.circulatingAtomic ?? 0n),
      lockedAtomic: String(ledger.lockedAtomic ?? 0n),
      shieldedPoolAtomic: String(ledger.shieldedPoolAtomic ?? 0n),
      mintStartHeight: ledger.mintStartHeight ?? null,
      mintCloseHeight: ledger.mintCloseHeight ?? null,
      listings: listingState,
      marketPrice: {
        currentPrice: ledger.currentPrice ?? null,
        resetHeight: ledger.resetHeight ?? null,
        roundSales: ledger.roundSales ?? [],
        priceHistory: ledger.priceHistory ?? [],
        priceEvents: ledger.priceEvents ?? [],
        // Omit the empty limiter history to preserve roots from before 08f recorded any downward shift.
        ...((ledger.priceDownshifts?.length ?? 0) > 0 ? { priceDownshifts: ledger.priceDownshifts } : {}),
      },
      noteCommitments: ledger.noteCommitments,
      knownNoteRootHistory: ledger.knownNoteRootHistory ?? [],
      referralBindings: [...ledger.referralBindings].sort(([a], [b]) => compareCodePoints(a, b)),
      referrers: [...ledger.referrers]
        .sort(([a], [b]) => compareCodePoints(a, b))
        .map(([key, value]) => [key, projectReferrerForStateRoot(value)]),
      refundLedger: ledger.refundLedger,
      invalidSaleLedger: ledger.invalidSaleLedger,
      spentNullifiers: [...ledger.spentNullifiers].sort(),
      noteTreeRoot: ledger.noteTreeRoot,
      nodes: {
        stakes: [...nodeLedger.stakes.values()].sort((a, b) => compareCodePoints(a.stakeTxid, b.stakeTxid)),
        digests: nodeLedger.digests,
        firstDigestDivergence: nodeLedger.firstDigestDivergence,
        ...(nodeLedger.digestConsensusByHeight?.length
          ? { digestConsensusByHeight: nodeLedger.digestConsensusByHeight }
          : {}),
        ...(nodeLedger.deviantStakeTxids?.length ? { deviantStakeTxids: nodeLedger.deviantStakeTxids } : {}),
        ...(nodeLedger.upgradeRequired
          ? {
              upgradeRequired: nodeLedger.upgradeRequired,
              upgradeStatus: nodeLedger.upgradeStatus,
            }
          : {}),
        marketOpenedAtHeight: nodeLedger.marketOpenedAtHeight ?? null,
        marketCandidateSinceHeight: nodeLedger.marketCandidateSinceHeight ?? null,
        stakeRecordCount: stakeRecordCountOf(nodeLedger),
        ...(nodeLedger.upgradeVoting?.proposals?.length ? { upgradeVoting: nodeLedger.upgradeVoting } : {}),
        // Omitted while empty so the legacy v1 benchmark projection keeps its roots before the first seal.
        ...(nodeLedger.voucherSettlements?.size
          ? { voucherSettlements: [...nodeLedger.voucherSettlements.values()].sort(comparePeriods) }
          : {}),
      },
    };
  };
  const needsFullStateForRoot = rootMode === "v1-benchmark" || legacyRootHasher !== null || !rootCache.initialized;
  const rootState = needsFullStateForRoot ? buildFullState() : compactStateForRoot(ledger, nodeLedger);
  const state = includeStateProjection && !needsFullStateForRoot ? buildFullState() : rootState;
  registerStateRootV2Lookup(rootState, ledger);
  registerStateRootV2Lookup(state, ledger);
  associateNodeLedgerRootCache(ledger, nodeLedger);
  registerStateRootV2Lookup(rootState.nodes, nodeLedger);
  registerStateRootV2Lookup(state.nodes, nodeLedger);
  const legacyStateRoot = legacyRootHasher ? legacyRootHasher(state) : null;
  let stateRoot;
  if (rootMode === "v1-benchmark") {
    stateRoot = hashState(rootState);
  } else {
    stateRoot = hashStateV2(rootState, rootCache);
    if (!rootCache.initialized) {
      rootCache.initialized = true;
      enableIncrementalSparseGroups(rootCache);
    }
  }
  return {
    ...(includeStateProjection || rootMode === "v1-benchmark" || legacyRootHasher !== null ? { state } : {}),
    stateRoot,
    // M3 replay memory: callers needing per-block group roots should read the live cache in an onStateRoot callback.
    ...(legacyStateRoot === null ? {} : { legacyStateRoot }),
  };
}

function comparePeriods(left, right) {
  if (left.period === right.period) return 0;
  return left.period < right.period ? -1 : 1;
}

/** The content a state-root content group ("upgrade" or "scalars") commits to at the ledger's current state. */
export function stateRootContentGroup(ledger, nodeLedger, group) {
  const state = compactStateForRoot(ledger, nodeLedger);
  if (group === "upgrade") return upgradeGroupContent(state);
  if (group === "scalars") return scalarsGroupContent(state);
  throw new TypeError(`state root content group ${group} is unknown`);
}

function compactStateForRoot(ledger, nodeLedger) {
  return {
    mintedShares: ledger.mintedShares ?? 0,
    mintSoldAtomic: String(ledger.mintSoldAtomic ?? 0n),
    pendingClaimAtomic: String(ledger.pendingClaimAtomic ?? 0n),
    mintedAtomic: String(ledger.mintedAtomic ?? 0n),
    burnedAtomic: String(ledger.burnedAtomic ?? 0n),
    circulatingAtomic: String(ledger.circulatingAtomic ?? 0n),
    lockedAtomic: String(ledger.lockedAtomic ?? 0n),
    shieldedPoolAtomic: String(ledger.shieldedPoolAtomic ?? 0n),
    mintStartHeight: ledger.mintStartHeight ?? null,
    mintCloseHeight: ledger.mintCloseHeight ?? null,
    marketPrice: {
      currentPrice: ledger.currentPrice ?? null,
      resetHeight: ledger.resetHeight ?? null,
      roundSales: ledger.roundSales ?? [],
      priceHistory: ledger.priceHistory ?? [],
      priceEvents: ledger.priceEvents ?? [],
      // Omit the empty limiter history to preserve roots from before 08f recorded any downward shift.
      ...((ledger.priceDownshifts?.length ?? 0) > 0 ? { priceDownshifts: ledger.priceDownshifts } : {}),
    },
    refundLedger: ledger.refundLedger ?? [],
    invalidSaleLedger: ledger.invalidSaleLedger ?? [],
    noteTreeRoot: ledger.noteTreeRoot ?? null,
    nodes: {
      digests: nodeLedger.digests ?? [],
      ...(nodeLedger.upgradeRequired
        ? { upgradeRequired: nodeLedger.upgradeRequired, upgradeStatus: nodeLedger.upgradeStatus }
        : {}),
      firstDigestDivergence: nodeLedger.firstDigestDivergence ?? null,
      marketOpenedAtHeight: nodeLedger.marketOpenedAtHeight ?? null,
      marketCandidateSinceHeight: nodeLedger.marketCandidateSinceHeight ?? null,
      stakeRecordCount: stakeRecordCountOf(nodeLedger),
    },
  };
}

// atomicPerShare: the replay's MINT referral mode value (params mintEconomicsFor); a share count converts only with it.
function initializeMarketLedger(
  initialLedger,
  initialMintedShares,
  takeOwnership = false,
  firstReplayHeight = null,
  atomicPerShare = ATOMIC_PER_SHARE,
) {
  // Replay owns its working copy: callers may reuse a checkpoint after a reorg.
  let ledger;
  if (initialLedger) {
    const priceDownshifts = initialLedger.priceDownshifts ?? [];
    validatePriceDownshifts(priceDownshifts, firstReplayHeight);
    if (initialLedger.shieldedPoolAtomic === undefined || initialLedger.shieldedPoolAtomic === null) {
      throw new TypeError("initial ledger is missing shieldedPoolAtomic; pool value cannot be inferred safely");
    }
    // A checkpoint is rejected up front rather than failing mid-block on a malformed or out-of-range pool value.
    const poolText = String(initialLedger.shieldedPoolAtomic);
    if (!/^(?:0|[1-9][0-9]*)$/.test(poolText)) {
      throw new TypeError("initial ledger shieldedPoolAtomic must be a nonnegative decimal integer");
    }
    if (BigInt(poolText) > BigInt(initialLedger.circulatingAtomic ?? 0n)) {
      throw new RangeError("initial ledger shieldedPoolAtomic exceeds circulatingAtomic");
    }
    const undoHistory = initialLedger.__marketUndoHistory;
    const undoBase = initialLedger.__marketUndoBase;
    const cloneableLedger = { ...initialLedger };
    delete cloneableLedger.__marketUndoHistory;
    delete cloneableLedger.__marketCurrentUndo;
    delete cloneableLedger.__marketUndoBase;
    ledger = takeOwnership ? initialLedger : structuredClone(cloneableLedger);
    // A checkpoint may carry null for an empty history; the clone keeps its own array either way.
    ledger.priceDownshifts ??= [];
    if (!takeOwnership && Array.isArray(undoHistory)) ledger.__marketUndoHistory = [...undoHistory];
    if (!takeOwnership && undoBase) ledger.__marketUndoBase = undoBase;
  } else {
    ledger = createMarketLedger();
  }
  ledger.mintedShares ??= initialMintedShares;
  if (!initialLedger) {
    ledger.mintSoldAtomic = BigInt(initialMintedShares) * atomicPerShare;
  }
  ledger.mintSoldAtomic ??= BigInt(ledger.mintedShares ?? initialMintedShares) * atomicPerShare;
  ledger.pendingEntitlements ??= new Map();
  ledger.knownNoteRoots ??= new Set();
  ledger.knownNoteRootHistory ??= [...ledger.knownNoteRoots].map((root) => ({
    height: 0,
    root,
  }));
  ledger.knownNoteRootHeights ??= new Map(ledger.knownNoteRootHistory.map(({ root, height }) => [root, height]));
  const historyRoots = new Set(ledger.knownNoteRootHistory.map((entry) => String(entry.root)));
  if (
    historyRoots.size !== ledger.knownNoteRoots.size ||
    [...historyRoots].some((root) => !ledger.knownNoteRoots.has(root))
  ) {
    throw new Error("known note-root set does not match its committed history");
  }
  ledger.rawUtxos ??= new Map();
  ledger.referralBindings ??= new Map();
  ledger.referrers ??= new Map();
  ledger.pendingClaimAtomic ??= 0n;
  ledger.mintedAtomic ??= 0n;
  ledger.burnedAtomic ??= 0n;
  ledger.circulatingAtomic ??= 0n;
  ledger.lockedAtomic ??= 0n;
  ledger.mintStartHeight ??= null;
  ledger.mintCloseHeight ??= null;
  ledger.currentPrice ??= null;
  ledger.resetHeight ??= null;
  ledger.priceHistory ??= [];
  ledger.priceEvents ??= [];
  ledger.priceDownshifts ??= [];
  ledger.roundSales ??= [];
  for (const sale of ledger.roundSales) assertRoundSaleRecord(sale);
  return ledger;
}

// Round sales are carried across checkpoints and feed the price median, so a checkpoint whose
// records lack the per-transaction fields (pre-A7) is rejected at load, not mid-replay.
function assertRoundSaleRecord(sale) {
  const isHeightLike = (value) => Number.isSafeInteger(value) && value >= 0;
  if (
    !isHeightLike(sale?.height) ||
    !isHeightLike(sale.txIndex) ||
    !Number.isSafeInteger(sale.unitPriceSats) ||
    sale.unitPriceSats <= 0 ||
    typeof sale.amountSats !== "string" ||
    !/^[1-9][0-9]*$/.test(sale.amountSats)
  ) {
    throw new TypeError("roundSales checkpoint record is malformed");
  }
}

function rememberNoteRoot(ledger, height) {
  if (!Number.isSafeInteger(height) || height < 0) throw new TypeError("note root height must be non-negative");
  const root = String(ledger.noteTreeRoot);
  ledger.knownNoteRootHistory ??= [];
  ledger.knownNoteRoots ??= new Set(ledger.knownNoteRootHistory.map(({ root: knownRoot }) => knownRoot));
  const history = ledger.knownNoteRootHistory;
  const knownRoots = ledger.knownNoteRoots;
  ledger.knownNoteRootHeights ??= new Map(ledger.knownNoteRootHistory.map(({ root, height }) => [root, height]));
  const rootHeights = ledger.knownNoteRootHeights;
  const currentEntry = history.at(-1);
  // The history is copied into the block's undo record only when this call changes it (at most once per block).
  if (currentEntry?.root !== root) {
    captureMarketUndoField(ledger, ledger, "knownNoteRootHistory");
    // Record the previous root's last block as current when the tree advances.
    if (currentEntry) {
      captureMarketUndoKey(ledger, null, "note-roots", currentEntry.root);
      currentEntry.height = height;
      rootHeights.set(currentEntry.root, height);
      markLedgerStateKeyDirty(ledger, "note-roots", currentEntry.root);
    }
    captureMarketUndoKey(ledger, null, "note-roots", root);
    const existingIndex = history.findIndex((entry) => entry.root === root);
    if (existingIndex >= 0) {
      const [existing] = history.splice(existingIndex, 1);
      existing.height = height;
      history.push(existing);
    } else {
      history.push({ height, root });
    }
    knownRoots.add(root);
    rootHeights.set(root, height);
    markLedgerStateKeyDirty(ledger, "note-roots", root);
  }
  // The current root never expires while it remains the note-tree root.
  // Other roots expire MAX_KNOWN_NOTE_ROOT_AGE_BLOCKS after their last current block.
  // Keep a root through the Nth block after replacement; expire it on N+1.
  const minimumHeight = height - MAX_KNOWN_NOTE_ROOT_AGE_BLOCKS;
  for (let index = 0; index < history.length; ) {
    const entry = history[index];
    if (entry.root !== root && entry.height < minimumHeight) {
      captureMarketUndoField(ledger, ledger, "knownNoteRootHistory");
      captureMarketUndoKey(ledger, null, "note-roots", entry.root);
      history.splice(index, 1);
      knownRoots.delete(entry.root);
      rootHeights.delete(entry.root);
      markLedgerStateKeyDirty(ledger, "note-roots", entry.root);
      continue;
    }
    index += 1;
  }
}

function hasKnownNoteRoot(ledger, noteRoot) {
  return ledger.knownNoteRoots.has(String(noteRoot));
}

function assertSupplyBalance(ledger, height) {
  const minted = BigInt(ledger.mintedAtomic ?? 0n);
  const accounted =
    BigInt(ledger.pendingClaimAtomic ?? 0n) +
    BigInt(ledger.circulatingAtomic ?? 0n) +
    BigInt(ledger.burnedAtomic ?? 0n) +
    BigInt(ledger.lockedAtomic ?? 0n);
  if (minted !== accounted) {
    throw new Error(`atomic supply invariant failed at block ${height}: minted ${minted}, accounted ${accounted}`);
  }
  const shieldedPool = BigInt(ledger.shieldedPoolAtomic ?? 0n);
  if (shieldedPool < 0n || shieldedPool > BigInt(ledger.circulatingAtomic ?? 0n)) {
    throw new Error(`shielded pool invariant failed at block ${height}: pool ${shieldedPool}`);
  }
}

export {
  sha,
  outpoint,
  isP2trScript,
  scriptHash,
  openLotsAtPrice,
  currentPriceAt,
  initializeMarketPrice,
  mintPayerScript,
  buyerPayerScript,
  payloadFor,
  payloadHbodyMatches,
  stateDigest,
  initializeMarketLedger,
  rememberNoteRoot,
  hasKnownNoteRoot,
  assertSupplyBalance,
};

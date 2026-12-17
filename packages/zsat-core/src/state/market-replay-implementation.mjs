import {
  sha,
  outpoint,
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
  assertSupplyBalance,
} from "./market-state.mjs";
import { registerMarketListing, settleMarketAnchorSpend } from "./market-ledger.mjs";
import { appendStateMmrValue } from "./state-root-v2.mjs";
import { associateNodeLedgerRootCache, copyNodeLedgerRootCache, stateRootV2CacheFor } from "./state-root-v2-cache.mjs";
import {
  beginMarketBlockUndoScope,
  captureRawUtxoUndo,
  establishMarketUndoBase,
  finishMarketBlockUndo,
} from "./market-undo.mjs";
import { appendNoteCommitments, initializeNoteTreeCache } from "./note-tree-state.mjs";
import {
  createNodeLedger,
  registerStakedNode,
  submitStakeDigest,
  requestNodeUnstake,
  completeMaturedUnstakes,
  findActiveNodeByPayoutScript,
  initializeStakeRecordCount,
  updateMarketGate,
} from "./node-ledger.mjs";
import { verifyNodeDigest, verifyNodeUnstake } from "./node-signatures.mjs";
import { verifyClaimTransaction } from "../rules/claim-verifier.mjs";
import { nextTick, prevTick } from "../rules/price-ticks.mjs";
import { meetsMinimumBuyTotal } from "../rules/market-policy.mjs";
import {
  MIN_BUY_TOTAL_SATS,
  getMintStartHeight,
  NETWORK_MARKET_PARAMETERS,
  NETWORK_MINT_PARAMETERS,
  assertSupportedNetwork,
} from "../params/consensus.mjs";
import { computeMintCloseHeight, mintSoldOutHeightFromClose, validateMintStartHeight } from "../rules/mint-claim.mjs";
import { buildMarketReplayResult } from "./market-result.mjs";
import { processMintTransaction } from "./market-replay-mint.mjs";
import { processClaimTransaction } from "./market-replay-claim.mjs";
import { processNodeTransaction } from "./market-replay-node.mjs";
import { processTransferTransaction } from "./market-replay-transfer.mjs";
import { processVoucherBuyTransaction } from "./market-replay-voucher-buy.mjs";
import { ensurePayoutScriptIndexes } from "./payout-script-index.mjs";
import { applyVoucherSettlementBlockEnd } from "./voucher-settlement-seal.mjs";
import { reportReservedPayoutRecord } from "./payout-record-replay.mjs";
import {
  ensureVoucherWalletIndex,
  spendVoucherWalletOutput,
  trackVoucherWalletOutput,
  voucherWalletScripts,
} from "./voucher-wallet-index.mjs";
import {
  PRICE_MIN_SALES_FOR_ADJUSTMENT,
  PRICE_NO_BUYER_TIMEOUT_BLOCKS,
  STATUS_DIGEST_INTERVAL_BLOCKS,
  UNSTAKE_DELAY_BLOCKS,
  MARKET_UNDO_WINDOW_BLOCKS,
} from "../params/consensus.mjs";
import { processListingTransaction } from "./market-replay-listing.mjs";
import { mintEconomicsFor } from "../params/consensus.mjs";
import { snapshotListingNodeCandidates } from "./market-listing-node.mjs";
import { processMarketSpendTransaction } from "./market-replay-spend.mjs";
import { resolveRawPrevout } from "./raw-prevout-resolution.mjs";
import {
  lookupOriginScript,
  originIndexStoreFor,
  originScriptForTransaction,
  registerOriginIndexStore,
  spendOriginOutput,
  trackOriginOutput,
} from "./origin-index.mjs";
import { limitPriceDownshift, prunePriceDownshifts } from "./market-price-rate-limit.mjs";
import { isPriceEvaluationHeight } from "../rules/price-evaluation.mjs";
import { advanceUpgradeVoting, updateUpgradeStatus } from "./upgrade-voting.mjs";
import { ruleVersionsFor, ruleVersionsOf } from "../params/rule-versions.mjs";
import { activeRuleVersionAt, expirePreUpgradeListings, validatePayloadRuleVersion } from "./upgrade-enforcement.mjs";
import {
  assertMarketConfigMatchesConsensus,
  assertMintConfigMatchesConsensus,
  assertNodeConfigMatchesConsensus,
} from "../params/market-config.mjs";
import { assertMainnetLaunchParameters } from "../params/mainnet-launch-guard.mjs";
import { launchPhaseFor } from "../params/launch-phase.mjs";
import { launchPhaseRejection } from "../rules/launch-phase.mjs";

export async function replayMarketBlocksInternal(
  {
    blocks,
    config,
    verifyMultiBuy = null,
    verifyListing = null,
    verifyTransfer = null,
    verifyStake = null,
    verifyMint = null,
    verifyClaimOwnerProof = null,
    initialMintedShares = 0,
    initialMintedAtomic = 0n,
    initialPendingClaimAtomic = 0n,
    initialCirculatingAtomic = 0n,
    initialBurnedAtomic = 0n,
    initialLockedAtomic = 0n,
    initialNoteCommitments = [],
    initialLedger = null,
    initialNodeLedger = null,
    claimAware = false,
    onBlockBoundary = null,
    onStateRoot = null,
    marketUndoWindowBlocks = MARKET_UNDO_WINDOW_BLOCKS,
    includeStateProjection = null,
    takeInitialStateOwnership = false,
    prevoutSource = "replay",
    viewHeight = null,
    // P2: an on-disk origin index (the owned chain state only; see origin-index.mjs). Null keeps the in-memory Maps.
    originIndexStore = null,
  },
  testConfiguration,
  legacyRootHasher = null,
  rootMode = "v2",
) {
  for (const block of blocks ?? []) {
    if (!Number.isSafeInteger(block?.height) || block.height < 0) {
      throw new TypeError("block height must be a safe nonnegative integer");
    }
  }
  if (
    !Number.isSafeInteger(marketUndoWindowBlocks) ||
    marketUndoWindowBlocks < 1 ||
    marketUndoWindowBlocks > MARKET_UNDO_WINDOW_BLOCKS
  ) {
    throw new RangeError("market undo window is outside the supported test configuration range");
  }
  if (rootMode !== "v2" && !(rootMode === "v1-benchmark" && testConfiguration !== null)) {
    throw new TypeError("legacy state-root mode is restricted to test replay benchmarks");
  }
  // Benchmark observer exposes only scalar metadata and never receives mutable consensus state.
  if (onBlockBoundary !== null && typeof onBlockBoundary !== "function")
    throw new TypeError("onBlockBoundary must be a function or null");
  if (onStateRoot !== null && typeof onStateRoot !== "function")
    throw new TypeError("onStateRoot must be a function or null");
  if (includeStateProjection !== null && typeof includeStateProjection !== "boolean") {
    throw new TypeError("includeStateProjection must be a boolean");
  }
  // Block mode uses the node's getblock verbosity-3 prevouts; replay remains the default for fixture streams.
  if (prevoutSource !== "replay" && prevoutSource !== "block") {
    throw new TypeError("prevoutSource must be replay or block");
  }
  // Formal replay hashes the compact root state per block; full projections are for test inspection.
  const projectEveryBlock = includeStateProjection ?? testConfiguration !== null;
  const network = assertSupportedNetwork(config?.protocol?.network);
  assertMainnetLaunchParameters(config);
  // A test chain's start comes only from the testing entry's configuration, like its lock duration.
  const mintStartHeight = testConfiguration?.mint?.mintStartHeight ?? getMintStartHeight(network);
  const mintDurationBlocks =
    testConfiguration?.mint?.lockDurationBlocks ?? NETWORK_MINT_PARAMETERS[network].durationBlocks;
  const launchPhase = testConfiguration?.launchPhase ?? launchPhaseFor(network);
  const strictParameters = testConfiguration === null;
  const marketGateEnabled = testConfiguration?.marketGateEnabled ?? true;
  assertMarketConfigMatchesConsensus(config.market, {
    strict: strictParameters,
    network: config?.protocol?.network,
  });
  assertNodeConfigMatchesConsensus(config.nodes, { strict: strictParameters, network: config?.protocol?.network });
  if (testConfiguration === null) assertMintConfigMatchesConsensus(config, { strict: strictParameters });
  if (blocks.some((block) => !Number.isSafeInteger(block?.height) || block.height < 0)) {
    throw new TypeError("block height must be a safe nonnegative integer");
  }
  const orderedBlocks = [...blocks].sort((a, b) => a.height - b.height);
  const firstReplayHeight = orderedBlocks[0]?.height ?? null;
  const ledger = initializeMarketLedger(
    initialLedger,
    initialMintedShares,
    takeInitialStateOwnership,
    firstReplayHeight,
    mintEconomicsFor(config).atomicPerShare,
  );
  if (originIndexStore) {
    if (prevoutSource !== "block") throw new TypeError("an origin index store needs block prevouts");
    // The store follows one ledger object; a replay of blocks on a cloned ledger would write it for the wrong owner.
    if (blocks.length > 0 && !takeInitialStateOwnership) {
      throw new TypeError("an origin index store needs the owned chain state");
    }
    registerOriginIndexStore(ledger, originIndexStore);
  } else if (prevoutSource === "block") {
    ledger.originOutpoints ??= new Map();
    ledger.originsByTxid ??= new Map();
  }
  ensureVoucherWalletIndex(ledger);
  const walletScripts = voucherWalletScripts(network);
  if (!initialLedger) {
    ledger.mintedAtomic = BigInt(initialMintedAtomic);
    ledger.pendingClaimAtomic = BigInt(initialPendingClaimAtomic);
    ledger.circulatingAtomic = BigInt(initialCirculatingAtomic);
    ledger.shieldedPoolAtomic = BigInt(initialCirculatingAtomic);
    ledger.burnedAtomic = BigInt(initialBurnedAtomic);
    ledger.lockedAtomic = BigInt(initialLockedAtomic);
  }
  const nodeLedger =
    (initialNodeLedger ? (takeInitialStateOwnership ? initialNodeLedger : structuredClone(initialNodeLedger)) : null) ??
    (config.nodes
      ? createNodeLedger(config, { testConfiguration })
      : {
          stakes: new Map(),
          activeStakePayoutScriptIndex: new Map(),
          voucherSettlements: new Map(),
          digests: [],
          firstDigestDivergence: null,
          params: {
            digestIntervalBlocks: STATUS_DIGEST_INTERVAL_BLOCKS,
            minimumStakeAtomic: 0n,
            unstakeDelayBlocks: UNSTAKE_DELAY_BLOCKS,
          },
        });
  nodeLedger.ruleVersions = testConfiguration?.ruleVersions ?? ruleVersionsFor(network);
  ensurePayoutScriptIndexes(ledger, nodeLedger);
  initializeStakeRecordCount(nodeLedger);
  const hasOwnedStatePair = takeInitialStateOwnership && initialLedger && initialNodeLedger;
  if (!hasOwnedStatePair && initialLedger && initialNodeLedger) {
    if (!copyNodeLedgerRootCache(initialLedger, ledger, initialNodeLedger, nodeLedger)) {
      associateNodeLedgerRootCache(ledger, nodeLedger);
    }
  } else if (!hasOwnedStatePair) {
    associateNodeLedgerRootCache(ledger, nodeLedger);
  }
  if (!initialLedger) {
    ledger.noteCommitments.push(...initialNoteCommitments.map(String));
    await initializeNoteTreeCache(ledger);
    rememberNoteRoot(ledger, 0);
  } else await initializeNoteTreeCache(ledger);
  // This bounded checkpoint metadata lets incremental replay verify recent DIGEST roots.
  // It is derived from prior block roots and excluded from the current root to avoid self-reference.
  nodeLedger.computedStateRootHistory ??= [];
  const events = [];
  const stateRoots = [];
  if (!marketGateEnabled && ledger.currentPrice === null) initializeMarketPrice(ledger, 0, config);
  // The owned chain state rolls back through undo records only, so it does not keep a second full ledger copy.
  if (orderedBlocks.length && !takeInitialStateOwnership)
    establishMarketUndoBase(ledger, nodeLedger, orderedBlocks[0].height);
  for (const block of orderedBlocks) {
    // V3 DIGESTs are checked against this hash; a malformed one is a chain sync error, not a rejected DIGEST.
    const blockHash = block.blockHash ?? block.block_hash ?? null;
    if (blockHash !== null && !/^[0-9a-f]{64}$/i.test(String(blockHash))) {
      throw new TypeError(`CHAIN_SYNC_ERROR: block ${block.height} hash must be 32-byte hex`);
    }
    beginMarketBlockUndoScope(ledger, nodeLedger, block.height, marketUndoWindowBlocks);
    const listingNodeCandidates = snapshotListingNodeCandidates(nodeLedger, block.height);
    // The MINT window opens at its fixed start: from that block the close height is known even before any MINT.
    if (claimAware && ledger.mintStartHeight === null && block.height >= mintStartHeight) {
      ledger.mintStartHeight = mintStartHeight;
      ledger.mintCloseHeight ??= computeMintCloseHeight({
        startHeight: mintStartHeight,
        durationBlocks: mintDurationBlocks,
      });
    }
    ledger.priceDownshifts = prunePriceDownshifts(ledger.priceDownshifts, block.height);
    onBlockBoundary?.({ phase: "start", height: block.height });
    // The chat index reads this block's spends from the insertion-ordered Set (see the end-of-block event).
    if (!(ledger.spentNullifiers instanceof Set)) throw new TypeError("ledger spent nullifiers must be a Set");
    const spentNullifierCountBefore = ledger.spentNullifiers.size;
    updateUpgradeStatus(nodeLedger, block.height);
    expirePreUpgradeListings(ledger, nodeLedger, block.height);
    if (ledger.noteTreeRoot !== undefined) rememberNoteRoot(ledger, block.height);
    if (!marketGateEnabled || nodeLedger.marketOpenedAtHeight !== null)
      initializeMarketPrice(ledger, nodeLedger.marketOpenedAtHeight ?? block.height, config);
    for (const { stakeTxid, note } of await completeMaturedUnstakes(nodeLedger, block.height, config)) {
      const stake = nodeLedger.stakes.get(stakeTxid);
      const releasedAtomic = BigInt(stake.stakeAtomic);
      if (releasedAtomic > ledger.lockedAtomic)
        throw new Error(`UNSTAKE release exceeds locked atomic value at block ${block.height}`);
      ledger.lockedAtomic -= releasedAtomic;
      ledger.circulatingAtomic += releasedAtomic;
      ledger.shieldedPoolAtomic = BigInt(ledger.shieldedPoolAtomic ?? 0n) + releasedAtomic;
      await appendNoteCommitments(ledger, [note.commitment]);
      rememberNoteRoot(ledger, block.height);
      events.push({
        type: "UNSTAKE_RELEASE",
        stakeTxid,
        height: block.height,
        accepted: true,
        noteCommitment: note.commitment,
      });
    }
    const txs = [...block.transactions];
    const blockEventStart = events.length;
    const payloadCarrierIndexes = new Map();
    for (let txIndex = 0; txIndex < txs.length; txIndex++) {
      const tx = txs[txIndex];
      const resolved = (tx.inputs ?? []).map((input) => {
        const coinbaseInput =
          input.coinbase === true ||
          (String(input.txid).toLowerCase() === "00".repeat(32) && Number(input.vout) === 0xffffffff);
        if (coinbaseInput) return { input, prevout: null, coinbase: true };
        const originScriptHex = prevoutSource === "block" ? lookupOriginScript(ledger, outpoint(input)) : undefined;
        const prevout =
          prevoutSource === "block"
            ? input.prevout === undefined || input.prevout === null
              ? null
              : { sats: input.prevout.sats, scriptHex: input.prevout.scriptHex, originScriptHex }
            : resolveRawPrevout(input, ledger.rawUtxos);
        if (prevout === null || prevout.sats === undefined || prevout.sats === null) {
          throw new Error(
            `CHAIN_SYNC_ERROR: prevout ${outpoint(input)} is unavailable; replay cannot advance without input value`,
          );
        }
        let amountSats;
        try {
          amountSats = BigInt(prevout.sats);
        } catch {
          throw new TypeError(`CHAIN_SYNC_ERROR: prevout ${outpoint(input)} has an invalid sats value`);
        }
        if (amountSats < 0n) throw new RangeError(`CHAIN_SYNC_ERROR: prevout ${outpoint(input)} has negative value`);
        return {
          input,
          prevout: { ...prevout, sats: amountSats },
          coinbase: false,
        };
      });
      const rawInputValue = resolved.reduce((sum, item) => sum + (item.coinbase ? 0n : item.prevout.sats), 0n);
      for (const item of resolved) {
        if (!item.coinbase) {
          const inputOutpoint = outpoint(item.input);
          spendVoucherWalletOutput(ledger, inputOutpoint);
          if (prevoutSource === "block") {
            spendOriginOutput(ledger, inputOutpoint);
          } else {
            captureRawUtxoUndo(ledger, inputOutpoint);
            ledger.rawUtxos.delete(inputOutpoint);
          }
        }
      }
      const originScriptHex = originScriptForTransaction(resolved);
      for (const [vout, output] of (tx.outputs ?? []).entries()) {
        const outputOutpoint = `${String(tx.txid).toLowerCase()}:${vout}`;
        trackVoucherWalletOutput(ledger, walletScripts, outputOutpoint, output, block.height);
        if (prevoutSource === "block") {
          trackOriginOutput(ledger, outputOutpoint, String(tx.txid).toLowerCase(), output, originScriptHex);
        } else {
          captureRawUtxoUndo(ledger, outputOutpoint);
          ledger.rawUtxos.set(outputOutpoint, {
            sats: BigInt(output.sats),
            scriptHex: output.scriptHex,
            originScriptHex,
          });
        }
      }
      const rawOutputValue = (tx.outputs ?? []).reduce((sum, output) => sum + BigInt(output.sats), 0n);
      const actualFeeSats = rawInputValue - rawOutputValue;
      const payload = payloadFor(tx, resolved, ruleVersionsOf(nodeLedger).maxSupportedVersion);
      if (payload) payloadCarrierIndexes.set(txIndex, payload.carrierInputIndex ?? null);
      // A reserved PAYOUT_RECORD only adds an event; the transaction continues as one without a payload.
      reportReservedPayoutRecord({ tx, payload, block, txIndex, events });
      const transactionContext = {
        mintStartHeight,
        mintDurationBlocks,
        tx,
        payload,
        block,
        txIndex,
        config,
        ledger,
        nodeLedger,
        verifyMint,
        claimAware,
        testMintConfiguration: testConfiguration?.mint ?? null,
        marketGateEnabled,
        resolved,
        events,
        verifyClaimOwnerProof,
        actualFeeSats,
        verifyStake,
        stateRoots,
        verifyTransfer,
        verifyListing,
        verifyMultiBuy,
        blockHash: blockHash === null ? null : String(blockHash).toLowerCase(),
        listingNodeCandidates,
        noNodePayoutScriptHex: NETWORK_MARKET_PARAMETERS[network].noReferrerPayoutScriptHex,
      };
      const spendsMarketAnchor = (tx.inputs ?? []).some((input) => ledger.anchorIndex.has(outpoint(input)));
      if (payload?.type === "MINT") {
        const startRejection = validateMintStartHeight(block.height, mintStartHeight);
        if (startRejection !== null) {
          events.push({
            type: "MINT",
            txid: tx.txid,
            height: block.height,
            txIndex,
            accepted: false,
            reason: startRejection,
            carrierInputIndex: payload.carrierInputIndex ?? null,
          });
          if (spendsMarketAnchor) await processMarketSpendTransaction(transactionContext);
          continue;
        }
      }
      // Refused by its type alone, so a node verifies no proof for a type that is not open yet.
      const activeRuleVersion = activeRuleVersionAt(nodeLedger, block.height);
      const phaseRejection = launchPhaseRejection(payload, {
        launchPhase,
        height: block.height,
        mintCloseHeight: ledger.mintCloseHeight,
        ruleVersion: activeRuleVersion,
      });
      const versionValidation =
        phaseRejection === null
          ? validatePayloadRuleVersion(payload, activeRuleVersion)
          : { ok: false, reason: phaseRejection };
      if (!versionValidation.ok) {
        if ((tx.inputs ?? []).some((input) => ledger.anchorIndex.has(outpoint(input)))) {
          await processMarketSpendTransaction({
            ...transactionContext,
            ruleVersionError: versionValidation.reason,
          });
        } else {
          events.push({
            type: payload?.type ?? "ZSAT_INVALID",
            txid: tx.txid,
            height: block.height,
            txIndex,
            accepted: false,
            reason: versionValidation.reason,
          });
        }
        continue;
      }
      // An invalid payload never reaches the type processors, even if it carries decoded fields. Spending a market
      // anchor then settles as a spend without a valid BUY or CANCEL.
      if (payload?.invalidReason) {
        events.push({
          type: payload.type,
          txid: tx.txid,
          height: block.height,
          txIndex,
          accepted: false,
          reason: payload.invalidReason,
          carrierInputIndex: payload.carrierInputIndex ?? null,
        });
        if (spendsMarketAnchor) await processMarketSpendTransaction(transactionContext);
        continue;
      }
      if (await processMintTransaction(transactionContext)) {
        if (spendsMarketAnchor) await processMarketSpendTransaction(transactionContext);
        continue;
      }
      if (await processClaimTransaction(transactionContext)) {
        if (spendsMarketAnchor) await processMarketSpendTransaction(transactionContext);
        continue;
      }
      if (await processNodeTransaction(transactionContext)) {
        if (spendsMarketAnchor) await processMarketSpendTransaction(transactionContext);
        continue;
      }
      if (await processTransferTransaction(transactionContext)) {
        if (spendsMarketAnchor) await processMarketSpendTransaction(transactionContext);
        continue;
      }
      if (await processVoucherBuyTransaction(transactionContext)) {
        if (spendsMarketAnchor) await processMarketSpendTransaction(transactionContext);
        continue;
      }
      await processListingTransaction(transactionContext);
      if (payload?.type === "LIST") {
        if (spendsMarketAnchor) await processMarketSpendTransaction(transactionContext);
        continue;
      }
      await processMarketSpendTransaction(transactionContext);
      continue;
    }
    for (const event of events.slice(blockEventStart)) {
      if (payloadCarrierIndexes.has(event.txIndex)) {
        event.carrierInputIndex = payloadCarrierIndexes.get(event.txIndex);
      }
    }
    if (marketGateEnabled) {
      updateMarketGate(nodeLedger, {
        height: block.height,
        mintCloseHeight: ledger.mintCloseHeight ?? null,
      });
    }
    advanceUpgradeVoting(nodeLedger, block.height, {
      network,
      mintStartHeight,
      mintSoldOutHeight: mintSoldOutHeightFromClose({
        startHeight: mintStartHeight,
        closeHeight: ledger.mintCloseHeight ?? null,
        durationBlocks: mintDurationBlocks,
      }),
    });
    if (marketGateEnabled && nodeLedger.marketOpenedAtHeight !== null)
      initializeMarketPrice(ledger, nodeLedger.marketOpenedAtHeight, config);
    if (ledger.currentPrice !== null && isPriceEvaluationHeight(block.height)) {
      const price = ledger.currentPrice;
      const currentLots = openLotsAtPrice(ledger, price);
      const sales = ledger.roundSales;
      const salesByTransaction = new Map();
      for (const sale of sales) {
        const transactionKey = `${sale.height}:${sale.txIndex}`;
        let transactionSales = salesByTransaction.get(transactionKey);
        if (!transactionSales) {
          transactionSales = { amountSats: 0n, sales: [] };
          salesByTransaction.set(transactionKey, transactionSales);
        }
        transactionSales.amountSats += BigInt(sale.amountSats);
        transactionSales.sales.push(sale);
      }
      const qualifyingSales = [];
      for (const transactionSales of salesByTransaction.values()) {
        if (meetsMinimumBuyTotal(transactionSales.amountSats, MIN_BUY_TOTAL_SATS)) {
          qualifyingSales.push(...transactionSales.sales);
        }
      }
      const transactionCount = new Set(qualifyingSales.map((sale) => `${sale.height}:${sale.txIndex}`)).size;
      const weightedMedian =
        transactionCount >= PRICE_MIN_SALES_FOR_ADJUSTMENT ? weightedSaleMedian(qualifyingSales, price) : null;
      let nextPrice = price,
        trigger = "unchanged";
      if (weightedMedian !== null && weightedMedian < price) {
        nextPrice = prevTick(price) ?? price;
        trigger = "burned_low_price_sales";
      } else if (weightedMedian !== null && currentLots.length === 0 && weightedMedian > price) {
        nextPrice = nextTick(price);
        trigger = "current_price_lots_bought_out_with_higher_sale";
      } else if (currentLots.length > 0 && block.height - ledger.resetHeight >= PRICE_NO_BUYER_TIMEOUT_BLOCKS) {
        nextPrice = prevTick(price) ?? price;
        trigger = "36_block_no_buyer_timeout";
      }
      const priceDecision = limitPriceDownshift({
        history: ledger.priceDownshifts,
        height: block.height,
        fromPrice: price,
        requestedPrice: nextPrice,
      });
      ledger.priceDownshifts = priceDecision.history;
      nextPrice = priceDecision.toPrice;
      const rateLimited = priceDecision.rateLimited;
      if (nextPrice !== price || rateLimited) {
        appendStateMmrValue("price/events", ledger.priceEvents, {
          height: block.height,
          from: price,
          to: nextPrice,
          trigger,
          ...(rateLimited ? { rateLimited: true } : {}),
        });
        if (nextPrice !== price) {
          ledger.currentPrice = nextPrice;
          ledger.resetHeight = block.height;
        }
      }
      ledger.roundSales = [];
      appendStateMmrValue("price/history", ledger.priceHistory, {
        height: block.height,
        price: ledger.currentPrice,
      });
    }
    // M5 settlement runs last, after every transaction, matured UNSTAKE completion (block start), the market gate,
    // upgrade voting and price evaluation, so a credit confirmed in block T_k is in that period's snapshot.
    applyVoucherSettlementBlockEnd(nodeLedger, { height: block.height, mintStartHeight });
    assertSupplyBalance(ledger, block.height);
    const stateRootRow = {
      height: block.height,
      blockHash: blockHash === null ? null : String(blockHash).toLowerCase(),
      ...stateDigest(ledger, nodeLedger, legacyRootHasher, rootMode, projectEveryBlock || onStateRoot !== null),
    };
    stateRoots.push(stateRootRow);
    onStateRoot?.({
      ...stateRootRow,
      ...(rootMode === "v1-benchmark" ? {} : { stateRootGroupRoots: { ...stateRootV2CacheFor(ledger).groupRoots } }),
    });
    nodeLedger.computedStateRootHistory = [
      ...nodeLedger.computedStateRootHistory.filter(
        (entry) => entry.height >= block.height - STATUS_DIGEST_INTERVAL_BLOCKS,
      ),
      { height: block.height, stateRoot: stateRootRow.stateRoot, blockHash: stateRootRow.blockHash },
    ];
    originIndexStoreFor(ledger)?.commitBlock(block.height, stateRootRow.blockHash);
    finishMarketBlockUndo(ledger);
    onBlockBoundary?.({
      phase: "end",
      height: block.height,
      stateRoot: stateRootRow.stateRoot,
      // Observers such as the chat snapshot index read these; they are not consensus state. Set iteration follows
      // insertion order, so the tail added in this block lists the block's spends in transaction order.
      noteLeafCount: (ledger.noteCommitments ?? []).length,
      newSpentNullifiers:
        ledger.spentNullifiers.size === spentNullifierCountBefore
          ? []
          : [...ledger.spentNullifiers].slice(spentNullifierCountBefore),
    });
  }
  if (ledger.__marketUndoHistory?.length === 0) delete ledger.__marketUndoHistory;
  return buildMarketReplayResult({
    events,
    stateRoots,
    ledger,
    nodeLedger,
    orderedBlocks,
    config,
    rootMode,
    viewHeight,
  });
}

// Value-weighted median of the round's sale prices (A7). Weights are summed per distinct price first, so an exact
// half-weight boundary always falls between two different prices; there the price closer to the current price wins,
// and an equal distance keeps the current price (A7 Q3).
function weightedSaleMedian(sales, currentPrice) {
  if (sales.length === 0) return null;
  const weightByPrice = new Map();
  for (const sale of sales) {
    weightByPrice.set(sale.unitPriceSats, (weightByPrice.get(sale.unitPriceSats) ?? 0n) + BigInt(sale.amountSats));
  }
  const buckets = [...weightByPrice].sort(([leftPrice], [rightPrice]) => leftPrice - rightPrice);
  const totalAmountSats = buckets.reduce((sum, [, weight]) => sum + weight, 0n);
  const current = BigInt(currentPrice);
  const distanceToCurrent = (price) => (BigInt(price) >= current ? BigInt(price) - current : current - BigInt(price));
  let cumulativeAmountSats = 0n;
  for (let index = 0; index < buckets.length; index += 1) {
    const [price, weight] = buckets[index];
    cumulativeAmountSats += weight;
    const doubledWeight = cumulativeAmountSats * 2n;
    if (doubledWeight > totalAmountSats) return price;
    if (doubledWeight === totalAmountSats) {
      const upperPrice = buckets[index + 1][0];
      const lowerDistance = distanceToCurrent(price);
      const upperDistance = distanceToCurrent(upperPrice);
      if (lowerDistance === upperDistance) return currentPrice;
      return lowerDistance < upperDistance ? price : upperPrice;
    }
  }
  throw new Error("weighted sale median could not be selected");
}

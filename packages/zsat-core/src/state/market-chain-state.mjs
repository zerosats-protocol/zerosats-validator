import { MARKET_UNDO_WINDOW_BLOCKS } from "../params/consensus.mjs";
import { replayMarketBlocksInternal } from "./market-replay-implementation.mjs";
import { assertFormalReplayOptions } from "./market-replay.mjs";
import { assertMarketBlockShape } from "./market-blocks.mjs";
import { selectMarketRollbackRecords } from "./market-rollback.mjs";
import { finishMarketBlockUndo, restoreMarketUndoRecord } from "./market-undo.mjs";

// Options a chain state keeps for its whole life: everything except the initial ledgers and any block list, so a
// large checkpoint passed at construction is not retained alongside the owned copy.
const NON_RETAINED_OPTIONS = ["initialLedger", "initialNodeLedger", "blocks", "startHeight"];

export async function createMarketChainStateInternal(
  options,
  replayRunner = (replayOptions) => replayMarketBlocksInternal(replayOptions, null),
) {
  const { config } = options ?? {};
  if (!config) throw new TypeError("market chain state requires config");
  // The construction replay copies the caller's ledgers once; afterwards the chain state owns its copies.
  const { startHeight, ...replayOptions } = options;
  const initial = await replayRunner({ ...replayOptions, blocks: [] });
  const retainedOptions = Object.fromEntries(
    Object.entries(options).filter(([name]) => !NON_RETAINED_OPTIONS.includes(name)),
  );
  // The owned path rolls back through undo records only; a checkpoint's full-ledger undo base is not kept.
  delete initial.ledger.__marketUndoBase;
  const chainState = {
    options: retainedOptions,
    replayRunner,
    ledger: initial.ledger,
    nodeLedger: initial.nodeLedger,
    height: resolveInitialHeight(initial.ledger, initial.nodeLedger, startHeight, Boolean(options.initialLedger)),
    stateRoot: initial.stateRoot,
    lastBlockEvents: [],
    unusableReason: null,
    queue: Promise.resolve(),
  };

  return {
    get ledger() {
      return chainState.ledger;
    },
    get nodeLedger() {
      return chainState.nodeLedger;
    },
    get height() {
      return chainState.height;
    },
    get stateRoot() {
      return chainState.stateRoot;
    },
    get lastBlockEvents() {
      return chainState.lastBlockEvents;
    },
    apply: (block) => enqueue(chainState, () => applyOwnedBlock(chainState, block)),
    rollbackTo: (targetHeight) => enqueue(chainState, () => rollbackOwnedChain(chainState, targetHeight)),
  };
}

// apply and rollbackTo mutate one owned ledger, so they run strictly in call order.
function enqueue(chainState, operation) {
  const run = chainState.queue.then(() => {
    if (chainState.unusableReason) throw new Error(`market chain state is unusable: ${chainState.unusableReason}`);
    return operation();
  });
  chainState.queue = run.catch(() => {});
  return run;
}

// The tip of a checkpoint is its newest replayed block. A chain state with no replayed block expects startHeight
// (default 0) as its first block. A checkpoint whose tip cannot be derived must say where it continues, and an
// explicit startHeight must agree with a derived tip.
function resolveInitialHeight(ledger, nodeLedger, startHeight, fromCheckpoint) {
  if (startHeight !== undefined && (!Number.isSafeInteger(startHeight) || startHeight < 0)) {
    throw new TypeError("startHeight must be a nonnegative safe integer");
  }
  const lastUndoHeight = ledger.__marketUndoHistory?.at(-1)?.height;
  const lastRootHeight = nodeLedger.computedStateRootHistory?.at(-1)?.height;
  const tipHeights = [lastUndoHeight, lastRootHeight].filter((height) => Number.isSafeInteger(height));
  if (tipHeights.length === 2 && lastUndoHeight !== lastRootHeight) {
    // The two histories are written together for every block; disagreeing tips mean a damaged checkpoint.
    throw new RangeError(
      `checkpoint undo history ends at ${lastUndoHeight} but its root history ends at ${lastRootHeight}`,
    );
  }
  if (tipHeights.length > 0) {
    const tipHeight = tipHeights[0];
    if (startHeight !== undefined && startHeight !== tipHeight + 1) {
      throw new RangeError(`startHeight ${startHeight} disagrees with the checkpoint tip ${tipHeight}`);
    }
    return tipHeight;
  }
  if (fromCheckpoint && startHeight === undefined) {
    throw new TypeError("a checkpoint without block history requires an explicit startHeight");
  }
  return (startHeight ?? 0) - 1;
}

// Every owned replay call (apply, failed-block restore, rollback) runs on the owned ledgers with the same options.
// A replay of no blocks (failed-block restore) passes viewHeight, the height of the restored tip.
function replayOwned(chainState, blocks, viewHeight = null) {
  return chainState.replayRunner({
    ...chainState.options,
    blocks,
    initialLedger: chainState.ledger,
    initialNodeLedger: chainState.nodeLedger,
    takeInitialStateOwnership: true,
    ...(viewHeight === null ? {} : { viewHeight }),
  });
}

async function applyOwnedBlock(chainState, block) {
  assertMarketBlockShape(block);
  if (block.height !== chainState.height + 1) {
    throw new RangeError(`market chain state expects block ${chainState.height + 1}, got ${block.height}`);
  }
  const historyBefore = [...(chainState.ledger.__marketUndoHistory ?? [])];
  const collectionSizesBefore = collectionSizes(chainState.ledger, chainState.nodeLedger);
  let result;
  try {
    result = await replayOwned(chainState, [block]);
  } catch (error) {
    await restoreAfterFailedBlock(chainState, block.height, historyBefore, collectionSizesBefore);
    throw error;
  }
  chainState.ledger = result.ledger;
  chainState.nodeLedger = result.nodeLedger;
  chainState.height = block.height;
  chainState.stateRoot = result.stateRoot;
  chainState.lastBlockEvents = result.events;
  return result.stateRoots[0];
}

// Sizes of every Map and Set on both ledgers. Comparing them after a failed-block restore catches an insert or delete
// that no undo record covered, including in collections outside the state root, at the cost of a few dozen numbers.
function collectionSizes(ledger, nodeLedger) {
  const sizes = {};
  for (const [ownerName, owner] of [
    ["ledger", ledger],
    ["nodeLedger", nodeLedger],
  ]) {
    for (const [field, value] of Object.entries(owner)) {
      if (value instanceof Map || value instanceof Set) sizes[`${ownerName}.${field}`] = value.size;
    }
  }
  return sizes;
}

// A block that throws partway has already changed the owned ledger. Undo it with the block's own undo record and
// confirm the root and every collection size are back to the pre-block values; otherwise refuse further use.
async function restoreAfterFailedBlock(chainState, height, historyBefore, collectionSizesBefore) {
  const ledger = chainState.ledger;
  const nodeLedger = chainState.nodeLedger;
  const failedRecord = ledger.__marketUndoHistory?.at(-1);
  try {
    if (failedRecord?.height === height) restoreMarketUndoRecord(ledger, nodeLedger, failedRecord);
    finishMarketBlockUndo(ledger);
    ledger.__marketUndoHistory = historyBefore;
    // consensus-math-allow: the restored tip is the block before the failed one, never below genesis.
    const restored = await replayOwned(chainState, [], Math.max(height - 1, 0));
    if (restored.stateRoot !== chainState.stateRoot) {
      chainState.unusableReason = `failed block ${height} could not be undone to the previous state root`;
      return;
    }
    const sizesAfter = collectionSizes(restored.ledger, restored.nodeLedger);
    const changed = Object.keys({ ...collectionSizesBefore, ...sizesAfter }).filter(
      (field) => collectionSizesBefore[field] !== sizesAfter[field],
    );
    if (changed.length > 0) {
      const fields = changed.join(", ");
      chainState.unusableReason = `failed block ${height} left changes the undo records do not cover: ${fields}`;
      return;
    }
    chainState.ledger = restored.ledger;
    chainState.nodeLedger = restored.nodeLedger;
  } catch (restoreError) {
    chainState.unusableReason = `failed block ${height} could not be undone: ${restoreError.message}`;
  }
}

async function rollbackOwnedChain(chainState, targetHeight) {
  if (!Number.isSafeInteger(targetHeight) || targetHeight < -1 || targetHeight > chainState.height) {
    throw new RangeError("rollback height must be between -1 and the current chain height");
  }
  const rollbackRecords = selectMarketRollbackRecords(
    chainState.ledger.__marketUndoHistory,
    targetHeight,
    chainState.height - targetHeight,
    MARKET_UNDO_WINDOW_BLOCKS,
  );
  if (!rollbackRecords) throw new RangeError("rollback exceeds the retained market undo window");
  try {
    // Each restore also drops its record and every newer one from the undo history.
    for (const record of rollbackRecords) {
      restoreMarketUndoRecord(chainState.ledger, chainState.nodeLedger, record);
    }
    // consensus-math-allow: the rollback target is the restored tip, never below genesis.
    const result = await replayOwned(chainState, [], Math.max(targetHeight, 0));
    chainState.ledger = result.ledger;
    chainState.nodeLedger = result.nodeLedger;
    chainState.stateRoot = result.stateRoot;
    chainState.height = targetHeight;
    chainState.lastBlockEvents = [];
  } catch (error) {
    // Some records may already be undone: the owned ledger no longer matches any height.
    chainState.unusableReason = `rollback to ${targetHeight} failed partway: ${error.message}`;
    throw error;
  }
  return chainState.stateRoot;
}

/**
 * Applies blocks in place on a ledger it owns and rolls back through the market undo window. Callers must treat
 * ledger and nodeLedger as read-only. Accepts the same options as replayMarketBlocks (no testing options), plus
 * startHeight: the first block height when no checkpoint is given (default 0), required for a checkpoint that has
 * no block history.
 *
 * Contract: a checkpoint ledger pair must come unchanged from a replay. Its derived root cache is reused, so a pair
 * edited in place outside replay can report a stale root. After a failed block, the restore is verified by state
 * root only; the undo records cover every map and set the block processor writes.
 */
export function createMarketChainState(options) {
  assertFormalReplayOptions(options);
  return createMarketChainStateInternal(options);
}

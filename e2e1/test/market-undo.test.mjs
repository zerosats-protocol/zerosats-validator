import test from "node:test";
import assert from "node:assert/strict";

import { replayMarketBlocksForTesting, rollbackMarketBlocksForTesting } from "./helpers/market-replay-testing.mjs";
import { createMarketLedger } from "../../packages/zsat-core/src/state/market-ledger.mjs";
import {
  beginMarketBlockUndoScope,
  finishMarketBlockUndo,
  restoreMarketUndoRecord,
} from "../../packages/zsat-core/src/state/market-undo.mjs";
import {
  associateNodeLedgerRootCache,
  markLedgerStateKeyDirty,
  markNodeLedgerStateKeyDirty,
} from "../../packages/zsat-core/src/state/state-root-v2-cache.mjs";

function withoutUndoBookkeeping(ledger) {
  const copy = structuredClone(ledger);
  delete copy.__marketUndoHistory;
  delete copy.__marketCurrentUndo;
  delete copy.__marketUndoBase;
  return copy;
}

test("undo restores set-backed keys: a new nullifier is removed and a cleared deviant stake comes back", () => {
  const ledger = createMarketLedger();
  ledger.spentNullifiers.add("nullifier-old");
  const nodeLedger = {
    digests: [],
    deviantStakeTxids: ["stake-a", "stake-b"],
    deviantStakeTxidSet: new Set(["stake-a", "stake-b"]),
  };
  associateNodeLedgerRootCache(ledger, nodeLedger);
  const record = beginMarketBlockUndoScope(ledger, nodeLedger, 7);

  markLedgerStateKeyDirty(ledger, "nullifiers", "nullifier-new");
  ledger.spentNullifiers.add("nullifier-new");
  markNodeLedgerStateKeyDirty(nodeLedger, "deviant-stakes", "stake-a");
  markNodeLedgerStateKeyDirty(nodeLedger, "deviant-stakes", "stake-c");
  nodeLedger.deviantStakeTxids = ["stake-b", "stake-c"];
  nodeLedger.deviantStakeTxidSet = new Set(["stake-b", "stake-c"]);
  finishMarketBlockUndo(ledger);

  restoreMarketUndoRecord(ledger, nodeLedger, record);

  assert.deepEqual([...ledger.spentNullifiers].sort(), ["nullifier-old"]);
  assert.deepEqual(nodeLedger.deviantStakeTxids, ["stake-a", "stake-b"]);
  assert.deepEqual([...nodeLedger.deviantStakeTxidSet].sort(), ["stake-a", "stake-b"]);
});

test("rollback without undo history replays retained blocks from an empty ledger", async () => {
  const config = { mint: {}, market: { opening_price_fallback_unit_price: 10 } };
  const blocks = [0, 1, 2, 3].map((height) => ({ height, transactions: [] }));
  const applied = await replayMarketBlocksForTesting({ blocks, config });
  const retainedReplay = await replayMarketBlocksForTesting({ blocks: blocks.slice(0, 2), config });
  // A ledger loaded from persisted state after a restart carries no in-memory undo history.
  const persistedLedger = withoutUndoBookkeeping(applied.ledger);

  const rolledBack = await rollbackMarketBlocksForTesting({
    blocks,
    rollbackToHeight: 1,
    config,
    initialLedger: persistedLedger,
    initialNodeLedger: applied.nodeLedger,
  });

  assert.equal(retainedReplay.stateRoots.length, 2);
  assert.equal(rolledBack.stateRoot, retainedReplay.stateRoot);
  assert.deepEqual(
    rolledBack.stateRoots.map(({ height, stateRoot }) => [height, stateRoot]),
    retainedReplay.stateRoots.map(({ height, stateRoot }) => [height, stateRoot]),
  );
  assert.deepEqual(withoutUndoBookkeeping(rolledBack.ledger), withoutUndoBookkeeping(retainedReplay.ledger));
});

test("in-window undo rollback reports views at the rollback height", async () => {
  const config = { mint: {}, market: { opening_price_fallback_unit_price: 10 } };
  const blocks = Array.from({ length: 40 }, (_, height) => ({ height, transactions: [] }));
  const applied = await replayMarketBlocksForTesting({ blocks, config });
  const retainedReplay = await replayMarketBlocksForTesting({ blocks: blocks.slice(0, 31), config });

  const rolledBack = await rollbackMarketBlocksForTesting({
    blocks,
    rollbackToHeight: 30,
    config,
    initialLedger: applied.ledger,
    initialNodeLedger: applied.nodeLedger,
  });

  assert.equal(rolledBack.stateRoot, retainedReplay.stateRoot);
  assert.deepEqual(rolledBack.marketPriceView, retainedReplay.marketPriceView);
});

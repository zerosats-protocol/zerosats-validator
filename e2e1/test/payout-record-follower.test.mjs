import test from "node:test";
import assert from "node:assert/strict";
import { encodePayoutRecordScriptHex } from "../../packages/zsat-core/src/encoding/payout-record.mjs";
import { createMarketChainState } from "../../packages/zsat-core/src/state/market-chain-state.mjs";
import { createChainFollower } from "../node-api/chain-follower.mjs";
import { notesScanView } from "../node-api/views.mjs";
import { explorerBlockView } from "../node-api/explorer.mjs";
import { blockSourceFor, chainOf, config, verifyMint } from "./helpers/node-api-fixture.mjs";

const RECORD_HEIGHT = 2;
const RECORD_TXID = "9d".repeat(32);
const LIST_HASH_HEX = "e88093cdcc28db131e5fc19bca4aad7cef41da92e6b650a21df8061722e717a9";
const RECORD_SCRIPT_HEX = encodePayoutRecordScriptHex({ period: 2, listHashHex: LIST_HASH_HEX });
// The same 45 bytes behind PUSHDATA1 are not a PAYOUT_RECORD carrier, so this transaction has no ZSAT effect at all.
const NOT_A_RECORD_SCRIPT_HEX = `6a4c2d${RECORD_SCRIPT_HEX.slice(4)}`;

function plainTransaction(outputScriptHex) {
  return {
    txid: RECORD_TXID,
    inputs: [{ txid: "77".repeat(32), vout: 0, prevout: { sats: 50_000, scriptHex: `0014${"55".repeat(20)}` } }],
    outputs: [
      { sats: 0, scriptHex: outputScriptHex },
      { sats: 49_000, scriptHex: `0014${"66".repeat(20)}` },
    ],
  };
}

// A three-block MINT chain with one extra plain transaction appended to block 2.
async function followChainWith(outputScriptHex) {
  const chain = chainOf(3);
  chain[RECORD_HEIGHT].transactions = [...chain[RECORD_HEIGHT].transactions, plainTransaction(outputScriptHex)];
  const chainState = await createMarketChainState({ config, claimAware: false, verifyMint });
  const follower = createChainFollower({ chainState, blockSource: blockSourceFor(chain) });
  await follower.sync();
  const recordEvents = chainState.lastBlockEvents.filter((event) => event.txid === RECORD_TXID);
  const views = await follower.read((snapshot) => ({
    blockRecord: snapshot.blockRecords.get(RECORD_HEIGHT),
    scan: notesScanView(snapshot, { fromHeight: 0, limit: 10 }),
    explorerBlock: explorerBlockView(snapshot, RECORD_HEIGHT),
  }));
  return { follower, recordEvents, ...views };
}

test("the chain follower records a block whose only ZSAT effect is a reserved PAYOUT_RECORD", async () => {
  const withRecord = await followChainWith(RECORD_SCRIPT_HEX);
  const withoutRecord = await followChainWith(NOT_A_RECORD_SCRIPT_HEX);

  assert.equal(withRecord.follower.height, 2);
  assert.deepEqual(withRecord.recordEvents, [
    {
      type: "PAYOUT_RECORD",
      txid: RECORD_TXID,
      height: RECORD_HEIGHT,
      txIndex: 1,
      accepted: false,
      reason: "PAYOUT_RECORD: reserved, not yet active",
      outputIndex: 0,
    },
  ]);
  assert.deepEqual(withoutRecord.recordEvents, []);

  // No state change: the block root and every group root equal those of the block without the carrier.
  assert.equal(withRecord.blockRecord.height, RECORD_HEIGHT);
  assert.equal(withRecord.blockRecord.stateRoot, withoutRecord.blockRecord.stateRoot);
  assert.deepEqual(withRecord.blockRecord.stateRootGroupRoots, withoutRecord.blockRecord.stateRootGroupRoots);
  assert.equal(withRecord.blockRecord.leafCount, 1);
  assert.equal(withRecord.blockRecord.noteRoot, withoutRecord.blockRecord.noteRoot);

  // The note scan is unaffected: three blocks, one MINT leaf each, identical to the chain without the record.
  assert.deepEqual(
    withRecord.scan.blocks.map((block) => [block.height, block.leafCount]),
    [
      [0, 1],
      [1, 1],
      [2, 1],
    ],
  );
  assert.equal(withRecord.scan.nextHeight, null);
  assert.deepEqual(withRecord.scan, withoutRecord.scan);

  // The explorer lists the rejected PAYOUT_RECORD next to the block's MINT and keeps the same root and stats.
  const explorerBlock = withRecord.explorerBlock;
  assert.equal(explorerBlock.height, RECORD_HEIGHT);
  assert.equal(explorerBlock.stateRoot, withRecord.blockRecord.stateRoot);
  assert.deepEqual(explorerBlock.counts, { MINT: 1, PAYOUT_RECORD: 1 });
  assert.deepEqual(explorerBlock.transactions.at(-1), {
    txid: RECORD_TXID,
    type: "PAYOUT_RECORD",
    valid: false,
    reason: "transaction rejected by replay validation",
  });
  assert.deepEqual(withoutRecord.explorerBlock.counts, { MINT: 1 });
  assert.deepEqual(explorerBlock.stats, withoutRecord.explorerBlock.stats);
});

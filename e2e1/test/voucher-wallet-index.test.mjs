import test from "node:test";
import assert from "node:assert/strict";
import {
  ensureVoucherWalletIndex,
  isVoucherWalletOutpoint,
  spendVoucherWalletOutput,
  trackVoucherWalletOutput,
  voucherWalletScripts,
} from "../../packages/zsat-core/src/state/voucher-wallet-index.mjs";
import { protocolDestinations } from "../../packages/zsat-core/src/rules/protocol-destinations.mjs";
import { replayMarketBlocks } from "../../packages/zsat-core/src/state/market-replay.mjs";
import { createMarketChainState } from "../../packages/zsat-core/src/state/market-chain-state.mjs";
import {
  beginMarketBlockUndoScope,
  finishMarketBlockUndo,
  restoreMarketUndoRecord,
} from "../../packages/zsat-core/src/state/market-undo.mjs";
import { syntheticBlockHash } from "./helpers/payload-carrier-fixture.mjs";
import config from "../config.json" with { type: "json" };

const P2WSH_COLD = `0020${"ae".repeat(32)}`;
const P2TR_HOT = `5120${"2d".repeat(32)}`;
const OTHER_SCRIPT = `0014${"66".repeat(20)}`;
const REGTEST_COLD = protocolDestinations("regtest").voucherPayoutScriptHex;
const REGTEST_HOT = protocolDestinations("regtest").voucherHotPayoutScriptHex;
const FUNDING_TXID = "77".repeat(32);
const PAY_TXID = "a1".repeat(32);
const SPEND_TXID = "b2".repeat(32);

test("voucher wallet scripts are the network cold and hot scripts", () => {
  assert.deepEqual(voucherWalletScripts("regtest"), [
    "00147cc22f153f2741585028990a37f7f165f75c7849",
    "5120cafd90c7026f0b6ab98df89490d02732881f2f4b5900856358dddff4679c2ffb",
  ]);
  // Signet: the 2-of-3 P2WSH cold wallet (Q7) and the P2TR hot wallet.
  assert.deepEqual(voucherWalletScripts("signet"), [
    "0020ae33b3cc1e685af7acc33f295068b3cc648e93378c4442c3f734308138cee519",
    "51202d02bede254e0cbdee1a6bef7a6bb60cbfff8fc2b8e96d974ded2ace71ad7097",
  ]);
  assert.deepEqual(voucherWalletScripts("mainnet"), []);
});

test("a cold P2WSH and a hot P2TR output are indexed, spent and restored by block undo", () => {
  const ledger = {};
  ensureVoucherWalletIndex(ledger);
  const nodeLedger = {};
  const scripts = [P2WSH_COLD, P2TR_HOT];
  beginMarketBlockUndoScope(ledger, nodeLedger, 10);
  trackVoucherWalletOutput(ledger, scripts, `${PAY_TXID}:0`, { sats: 25_000n, scriptHex: P2WSH_COLD }, 10);
  trackVoucherWalletOutput(ledger, scripts, `${PAY_TXID}:1`, { sats: "4700", scriptHex: P2TR_HOT.toUpperCase() }, 10);
  trackVoucherWalletOutput(ledger, scripts, `${PAY_TXID}:2`, { sats: 1_000n, scriptHex: OTHER_SCRIPT }, 10);
  finishMarketBlockUndo(ledger);
  assert.deepEqual(
    [...ledger.voucherWalletOutpoints],
    [
      [`${PAY_TXID}:0`, { sats: "25000", scriptHex: P2WSH_COLD, height: 10 }],
      [`${PAY_TXID}:1`, { sats: "4700", scriptHex: P2TR_HOT, height: 10 }],
    ],
  );
  assert.equal(isVoucherWalletOutpoint(ledger, `${PAY_TXID}:0`), true);
  assert.equal(isVoucherWalletOutpoint(ledger, `${PAY_TXID}:1`), true);
  assert.equal(isVoucherWalletOutpoint(ledger, `${PAY_TXID}:2`), false);
  assert.equal(isVoucherWalletOutpoint(ledger, null), false);
  assert.equal(isVoucherWalletOutpoint({}, `${PAY_TXID}:0`), false);

  const record = beginMarketBlockUndoScope(ledger, nodeLedger, 11);
  spendVoucherWalletOutput(ledger, `${PAY_TXID}:0`);
  spendVoucherWalletOutput(ledger, `${PAY_TXID}:2`);
  finishMarketBlockUndo(ledger);
  assert.equal(isVoucherWalletOutpoint(ledger, `${PAY_TXID}:0`), false);
  assert.equal(ledger.voucherWalletOutpoints.size, 1);
  restoreMarketUndoRecord(ledger, nodeLedger, record);
  assert.deepEqual(ledger.voucherWalletOutpoints.get(`${PAY_TXID}:0`), {
    sats: "25000",
    scriptHex: P2WSH_COLD,
    height: 10,
  });
  assert.equal(ledger.voucherWalletOutpoints.size, 2);
});

function payingBlock(coldScript, hotScript) {
  return {
    height: 5,
    blockHash: syntheticBlockHash(5),
    transactions: [
      {
        txid: PAY_TXID,
        inputs: [{ txid: FUNDING_TXID, vout: 0, prevout: { sats: 60_000n, scriptHex: OTHER_SCRIPT } }],
        outputs: [
          { sats: 25_000n, scriptHex: coldScript },
          { sats: 30_000n, scriptHex: hotScript },
          { sats: 4_000n, scriptHex: OTHER_SCRIPT },
        ],
      },
    ],
  };
}

const spendingBlock = {
  height: 6,
  blockHash: syntheticBlockHash(6),
  transactions: [
    {
      txid: SPEND_TXID,
      inputs: [{ txid: PAY_TXID, vout: 1, prevout: { sats: 30_000n, scriptHex: REGTEST_HOT } }],
      outputs: [{ sats: 29_000n, scriptHex: OTHER_SCRIPT }],
    },
  ],
};

test("replay indexes voucher wallet outputs outside the state root", async () => {
  const paying = await replayMarketBlocks({ config, blocks: [payingBlock(REGTEST_COLD, REGTEST_HOT)] });
  const elsewhere = await replayMarketBlocks({ config, blocks: [payingBlock(OTHER_SCRIPT, OTHER_SCRIPT)] });
  assert.deepEqual(
    [...paying.ledger.voucherWalletOutpoints],
    [
      [`${PAY_TXID}:0`, { sats: "25000", scriptHex: REGTEST_COLD, height: 5 }],
      [`${PAY_TXID}:1`, { sats: "30000", scriptHex: REGTEST_HOT, height: 5 }],
    ],
  );
  assert.equal(elsewhere.ledger.voucherWalletOutpoints.size, 0);
  assert.equal(paying.stateRoot, elsewhere.stateRoot);
  const blockMode = await replayMarketBlocks({
    config,
    blocks: [payingBlock(REGTEST_COLD, REGTEST_HOT), spendingBlock],
    prevoutSource: "block",
  });
  assert.deepEqual([...blockMode.ledger.voucherWalletOutpoints.keys()], [`${PAY_TXID}:0`]);
});

test("chain state removes a spent voucher wallet output and a reorg restores the index", async () => {
  const chain = await createMarketChainState({ config, startHeight: 5 });
  const emptyRoot = chain.stateRoot;
  await chain.apply(payingBlock(REGTEST_COLD, REGTEST_HOT));
  const rootAfterPay = chain.stateRoot;
  await chain.apply(spendingBlock);
  assert.deepEqual([...chain.ledger.voucherWalletOutpoints.keys()], [`${PAY_TXID}:0`]);
  assert.equal(isVoucherWalletOutpoint(chain.ledger, `${PAY_TXID}:1`), false);
  await chain.rollbackTo(5);
  assert.equal(chain.stateRoot, rootAfterPay);
  assert.deepEqual([...chain.ledger.voucherWalletOutpoints.keys()], [`${PAY_TXID}:0`, `${PAY_TXID}:1`]);
  assert.deepEqual(chain.ledger.voucherWalletOutpoints.get(`${PAY_TXID}:1`), {
    sats: "30000",
    scriptHex: REGTEST_HOT,
    height: 5,
  });
  await chain.rollbackTo(4);
  assert.equal(chain.ledger.voucherWalletOutpoints.size, 0);
  assert.equal(chain.stateRoot, emptyRoot);
});

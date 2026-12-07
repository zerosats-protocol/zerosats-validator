import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import * as browser from "../src/consensus-browser.mjs";
import * as walletApi from "../wallet-api/index.mjs";
import { walletNetworkSetting } from "../wallet-api/wallet-network.mjs";
import { assertNodeConfigMatchesConsensus } from "../../packages/zsat-core/src/params/market-config.mjs";

test("the browser entry and wallet-api share one previewFees and one network setting", () => {
  assert.equal(browser.previewFees, walletApi.previewFees);
  assert.equal(browser.setWalletNetwork, walletApi.setWalletNetwork);
  browser.setWalletNetwork("signet");
  assert.equal(walletNetworkSetting(), "signet");
  walletApi.setWalletNetwork("regtest");
  assert.equal(browser.walletNetworkSetting(), "regtest");
  assert.throws(() => browser.setWalletNetwork("testnet"), /unsupported wallet network/);
});

test("a browser fee preview prices a fractional fee rate and its vouchers", () => {
  browser.setWalletNetwork("regtest");
  assert.deepEqual(browser.previewFees({ operation: "TRANSFER", feeRateSatVb: 1.5, estimatedVsize: 405 }), {
    operation: "TRANSFER",
    networkFeeSats: 608,
    requiredVouchers: 1,
  });
  assert.equal(
    browser.previewFees({ operation: "TRANSFER", feeRateSatVb: 20, estimatedVsize: 405 }).requiredVouchers,
    3,
  );
});

test("VOUCHER_BUY fee preview defaults to five vouchers and uses pinned destinations", async () => {
  browser.setWalletNetwork("regtest");
  const statusView = {
    config: JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8")),
  };
  const quote = browser.previewFees({
    operation: "VOUCHER_BUY",
    feeRateSatVb: 2,
    estimatedVsize: 300,
    statusView,
  });
  assert.deepEqual(quote, {
    operation: "VOUCHER_BUY",
    networkFeeSats: 600,
    voucherCount: 5,
    voucherPaymentSats: "25000",
    voucherPayoutScriptHex: "00147cc22f153f2741585028990a37f7f165f75c7849",
    voucherHotPayoutScriptHex: "5120cafd90c7026f0b6ab98df89490d02732881f2f4b5900856358dddff4679c2ffb",
  });
  assert.equal(
    browser.previewFees({
      operation: "VOUCHER_BUY",
      feeRateSatVb: 2,
      estimatedVsize: 300,
      statusView,
      voucherCount: 2,
    }).voucherPaymentSats,
    "10000",
  );
});

test("voucher purchase and settlement constants come from one source", async () => {
  assert.equal(browser.MAX_VOUCHERS_PER_BUY, 100);
  assert.equal(browser.VOUCHER_SETTLEMENT_PERIOD_BLOCKS, 1_008);
  assert.equal(browser.VOUCHER_SETTLEMENT_NODE_FEE_SATS, 300n);
  assert.equal("FULL_PRIVACY_VOUCHER_DEBIT_COUNT" in browser, false);
  const config = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));
  assert.equal(config.nodes.settlement_period_blocks, browser.VOUCHER_SETTLEMENT_PERIOD_BLOCKS);
  assert.doesNotThrow(() =>
    assertNodeConfigMatchesConsensus(config.nodes, { strict: true, network: config.protocol.network }),
  );
  assert.throws(
    () =>
      assertNodeConfigMatchesConsensus(
        { ...config.nodes, settlement_period_blocks: 144 },
        { strict: true, network: config.protocol.network },
      ),
    /settlement_period_blocks does not match/,
  );
  assert.throws(
    () => assertNodeConfigMatchesConsensus({ ...config.nodes, settlement_period_blocks: 144 }),
    /settlement_period_blocks does not match/,
  );
});

test("the browser entry and wallet-api share one nextViewKeyIndex", () => {
  assert.equal(browser.nextViewKeyIndex, walletApi.nextViewKeyIndex);
  assert.equal(browser.nextViewKeyIndex([]), 1);
  assert.equal(browser.nextViewKeyIndex([1, 2, 4]), 3);
  assert.throws(() => browser.nextViewKeyIndex([0]), RangeError);
});

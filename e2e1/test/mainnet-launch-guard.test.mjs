import test from "node:test";
import assert from "node:assert/strict";
import regtestConfig from "../config.json" with { type: "json" };
import signetConfig from "../config.signet.json" with { type: "json" };
import {
  assertMainnetLaunchParameters,
  KNOWN_TEST_PARAMETER_VALUES,
} from "../../packages/zsat-core/src/params/mainnet-launch-guard.mjs";
import { replayMarketBlocks } from "../../packages/zsat-core/src/state/market-replay.mjs";
import { checkedProtocol } from "../src/wallet-preview-browser.mjs";
import { validateNodeStartupConfiguration, SIGNET_TEST_OWNER_WARNING } from "../node-api/network-safety.mjs";
import { setWalletNetwork } from "../wallet-api/wallet-network.mjs";
import { encodeSegwitAddress } from "../../packages/zsat-core/src/encoding/bech32.mjs";

function completeMainnetConfig() {
  const config = structuredClone(regtestConfig);
  config.protocol.network = "mainnet";
  config.referral.no_referrer_reward_owner_id = "1";
  config.referral.no_referrer_reward_view_pk_hex = "01".repeat(32);
  config.mint.treasury_script = `5120${"01".repeat(32)}`;
  config.mint.voucher_pool_script = `5120${"02".repeat(32)}`;
  config.mint.treasury_address = encodeSegwitAddress("bc", config.mint.treasury_script);
  config.mint.voucher_pool_address = encodeSegwitAddress("bc", config.mint.voucher_pool_script);
  config.mint.voucher_payout_script = config.mint.voucher_pool_script;
  config.mint.voucher_hot_payout_script = `5120${"04".repeat(32)}`;
  config.mint.voucher_hot_payout_address = encodeSegwitAddress("bc", config.mint.voucher_hot_payout_script);
  config.market.no_referrer_payout_script = `5120${"03".repeat(32)}`;
  return config;
}

function replaceWithTestValue(config, field, value) {
  if (field === "noReferrerRewardOwnerId") config.referral.no_referrer_reward_owner_id = value;
  if (field === "noReferrerRewardViewPkHex") config.referral.no_referrer_reward_view_pk_hex = value;
  if (field === "treasuryAddress") {
    if (/^(?:0014|5120)/.test(value)) config.mint.treasury_script = value;
    else config.mint.treasury_address = value;
  }
  if (field === "voucherPoolAddress") {
    if (/^(?:0014|5120)/.test(value)) config.mint.voucher_pool_script = value;
    else config.mint.voucher_pool_address = value;
  }
  if (field === "voucherHotPayoutAddress") {
    if (/^(?:0014|5120)/.test(value)) config.mint.voucher_hot_payout_script = value;
    else config.mint.voucher_hot_payout_address = value;
  }
  if (field === "noReferrerPayoutScriptHex") config.market.no_referrer_payout_script = value;
  return config;
}

const replacements = [
  ...KNOWN_TEST_PARAMETER_VALUES.noReferrerRewardOwnerIds.map((value) => ["noReferrerRewardOwnerId", value]),
  ...KNOWN_TEST_PARAMETER_VALUES.noReferrerRewardViewPkHexes.map((value) => ["noReferrerRewardViewPkHex", value]),
  ...KNOWN_TEST_PARAMETER_VALUES.treasuryAddresses.map((value) => ["treasuryAddress", value]),
  ...KNOWN_TEST_PARAMETER_VALUES.voucherPoolAddresses.map((value) => ["voucherPoolAddress", value]),
  ...KNOWN_TEST_PARAMETER_VALUES.bitcoinAddresses.map((value) => ["voucherHotPayoutAddress", value]),
  ...KNOWN_TEST_PARAMETER_VALUES.bitcoinScripts.map((value) => ["voucherHotPayoutAddress", value]),
  ...KNOWN_TEST_PARAMETER_VALUES.bitcoinAddresses.flatMap((value) => [
    ["treasuryAddress", value],
    ["voucherPoolAddress", value],
  ]),
  ...KNOWN_TEST_PARAMETER_VALUES.bitcoinScripts.flatMap((value) => [
    ["treasuryAddress", value],
    ["voucherPoolAddress", value],
  ]),
  ...KNOWN_TEST_PARAMETER_VALUES.noReferrerPayoutScriptHexes.map((value) => ["noReferrerPayoutScriptHex", value]),
  ...KNOWN_TEST_PARAMETER_VALUES.bitcoinScripts.map((value) => ["noReferrerPayoutScriptHex", value]),
];

test("known test-value inventory is derived from regtest/signet keys, addresses and payout scripts", () => {
  assert.deepEqual(KNOWN_TEST_PARAMETER_VALUES.networks, ["regtest", "signet"]);
  assert.equal(KNOWN_TEST_PARAMETER_VALUES.noReferrerRewardOwnerIds.includes(""), false);
  assert.equal(KNOWN_TEST_PARAMETER_VALUES.noReferrerRewardViewPkHexes.includes(""), false);
  assert.equal(
    KNOWN_TEST_PARAMETER_VALUES.bitcoinAddresses.includes(signetConfig.market.no_referrer_payout_address),
    true,
  );
  assert.equal(KNOWN_TEST_PARAMETER_VALUES.noReferrerRewardAddresses.length, 2);
});

test("mainnet refuses every known regtest/signet value at node start, replay, and wallet build", async () => {
  setWalletNetwork("mainnet");
  try {
    for (const [field, value] of replacements) {
      const isRawKeyField = field === "noReferrerRewardOwnerId" || field === "noReferrerRewardViewPkHex";
      const isScriptHex = /^(?:[0-9a-f]{2})+$/i.test(value);
      const errorCode =
        isRawKeyField || isScriptHex ? "MAINNET_TEST_PARAMETER_REJECTED" : "MAINNET_PARAMETER_FORMAT_INVALID";
      const errorName = isRawKeyField || isScriptHex ? "RangeError" : "TypeError";
      const expected = { name: errorName, message: `${errorCode}: ${field}` };
      assert.throws(
        () => validateNodeStartupConfiguration(replaceWithTestValue(completeMainnetConfig(), field, value)),
        expected,
        `node accepted test value for ${field}`,
      );
      await assert.rejects(
        replayMarketBlocks({
          blocks: [],
          config: replaceWithTestValue(completeMainnetConfig(), field, value),
        }),
        expected,
        `replay accepted test value for ${field}`,
      );
      assert.throws(
        () => checkedProtocol({ config: replaceWithTestValue(completeMainnetConfig(), field, value) }),
        expected,
        `wallet accepted test value for ${field}`,
      );
    }
  } finally {
    setWalletNetwork("regtest");
  }
});

test("mainnet refuses unset launch placeholders and signet startup emits its internal-test warning", () => {
  assert.throws(() => assertMainnetLaunchParameters(completeMainnetConfig()), {
    name: "TypeError",
    message: "MAINNET_LAUNCH_PARAMETER_UNSET: noReferrerRewardOwnerId",
  });
  const warnings = [];
  assert.equal(
    validateNodeStartupConfiguration(signetConfig, { writeWarning: (warning) => warnings.push(warning) }),
    true,
  );
  assert.deepEqual(warnings, [SIGNET_TEST_OWNER_WARNING]);
});

test("mainnet rejects test scripts even when re-encoded as mainnet addresses", () => {
  const testScriptHex = KNOWN_TEST_PARAMETER_VALUES.bitcoinScripts[0];
  const mainnetAddress = encodeSegwitAddress("bc", testScriptHex);
  const addressFields = [
    ["treasuryAddress", (config) => (config.mint.treasury_address = mainnetAddress)],
    ["voucherPoolAddress", (config) => (config.mint.voucher_pool_address = mainnetAddress)],
    ["voucherHotPayoutAddress", (config) => (config.mint.voucher_hot_payout_address = mainnetAddress)],
    ["noReferrerPayoutScriptHex", (config) => (config.market.no_referrer_payout_script = mainnetAddress)],
  ];

  for (const [field, replace] of addressFields) {
    const config = completeMainnetConfig();
    replace(config);
    assert.throws(() => assertMainnetLaunchParameters(config), {
      name: "RangeError",
      message: `MAINNET_TEST_PARAMETER_REJECTED: ${field}`,
    });
  }
});

test("mainnet rejects malformed payout destinations with a field-specific format error", () => {
  const config = completeMainnetConfig();
  config.mint.treasury_address = "not-a-mainnet-address";
  assert.throws(() => assertMainnetLaunchParameters(config), {
    name: "TypeError",
    message: "MAINNET_PARAMETER_FORMAT_INVALID: treasuryAddress",
  });
});

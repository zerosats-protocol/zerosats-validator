import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import regtestConfig from "../config.json" with { type: "json" };
import signetConfig from "../config.signet.json" with { type: "json" };
import {
  assertMainnetLaunchParameters,
  KNOWN_TEST_PARAMETER_VALUES,
  requiredMainnetLaunchValues,
} from "../../packages/zsat-core/src/params/mainnet-launch-guard.mjs";
import {
  CIRCUIT_ASSET_ID,
  NETWORK_MARKET_PARAMETERS,
  NETWORK_MINT_PARAMETERS,
  NETWORK_UPGRADE_PARAMETERS,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { GENESIS_PARAMETER_HASHES } from "../../packages/zsat-core/src/params/upgrade-rule-hashes.mjs";
import { VERIFICATION_KEY_SHA256 } from "../../packages/zsat-core/src/params/verification-key-files.mjs";
import { assertStatusViewMatchesProtocol } from "../../packages/zsat-core/src/rules/protocol-destinations.mjs";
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
    message: "MAINNET_LAUNCH_PARAMETER_UNSET: treasuryAddress",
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

// Review 22 M-1: mainnet runs "btc-10pct", which has no no-referrer reward owner, so a fully configured mainnet
// without one passes, and a mainnet table on any other MINT referral mode is refused.
function ceremonyProofKeys() {
  const file = (byte) => ({ file: "ceremony", bytes: 1, sha256: byte.repeat(32) });
  return {
    verificationKeySha256: { claimOwner: "a1".repeat(32), transfer2x2Referral: "a2".repeat(32), hold: "" },
    verificationKeyCanonicalSha256: { claimOwner: "a3".repeat(32), transfer2x2Referral: "a4".repeat(32) },
    artifacts: {
      claimOwner: { wasm: file("a5"), zkey: file("a6") },
      transfer2x2Referral: { wasm: file("a7"), zkey: file("a8") },
      hold: { verificationKeyCanonicalSha256: "", wasm: { sha256: "" }, zkey: { sha256: "" } },
    },
  };
}

function configuredMainnetTables(config) {
  return {
    mint: {
      ...NETWORK_MINT_PARAMETERS.mainnet,
      treasuryAddress: config.mint.treasury_address,
      voucherPoolAddress: config.mint.voucher_pool_address,
      voucherHotPayoutAddress: config.mint.voucher_hot_payout_address,
    },
    market: {
      ...NETWORK_MARKET_PARAMETERS.mainnet,
      noReferrerPayoutScriptHex: config.market.no_referrer_payout_script,
    },
    upgrade: { ...NETWORK_UPGRADE_PARAMETERS.mainnet, guardianEnabled: true, anchorNodeSignPkHex: "05".repeat(32) },
    proofKeys: ceremonyProofKeys(),
    genesisRuleHash: "b1".repeat(32),
    genesisParameterHash: "b2".repeat(32),
  };
}

test("a fully configured btc-10pct mainnet passes the launch guard without a no-referrer reward owner", () => {
  const config = completeMainnetConfig();
  delete config.referral.no_referrer_reward_owner_id;
  delete config.referral.no_referrer_reward_view_pk_hex;
  const tables = configuredMainnetTables(config);
  assert.equal(tables.mint.noReferrerRewardOwnerId, "");
  assert.equal(tables.mint.noReferrerRewardViewPkHex, "");
  assert.equal(assertMainnetLaunchParameters(config, tables), true);
  // The proof keys are part of the same guard: the node, the replay and the wallet all run it.
  assert.throws(() => assertMainnetLaunchParameters(config, { ...tables, proofKeys: undefined }), {
    message: "MAINNET_LAUNCH_PARAMETER_UNSET: verificationKeySha256.claimOwner",
  });
  const developmentKeys = ceremonyProofKeys();
  developmentKeys.verificationKeySha256.claimOwner = VERIFICATION_KEY_SHA256.claimOwner;
  assert.throws(() => assertMainnetLaunchParameters(config, { ...tables, proofKeys: developmentKeys }), {
    message: "MAINNET_TEST_PARAMETER_REJECTED: verificationKeySha256.claimOwner",
  });
  for (const field of ["genesisRuleHash", "genesisParameterHash"]) {
    for (const hash of ["", "b1".repeat(31)]) {
      assert.throws(() => assertMainnetLaunchParameters(config, { ...tables, [field]: hash }), {
        message: `MAINNET_LAUNCH_PARAMETER_UNSET: ${field}`,
      });
    }
  }
  // The release's own hashes: the rules are pinned, the parameters are not before they are decided.
  const { genesisRuleHash, genesisParameterHash, ...withoutHashes } = tables;
  assert.equal(assertMainnetLaunchParameters(config, { ...withoutHashes, genesisParameterHash }), true);
  if (GENESIS_PARAMETER_HASHES.mainnet === "") {
    assert.throws(() => assertMainnetLaunchParameters(config, { ...withoutHashes, genesisRuleHash }), {
      message: "MAINNET_LAUNCH_PARAMETER_UNSET: genesisParameterHash",
    });
  }
  assert.deepEqual(
    requiredMainnetLaunchValues().map(([field]) => field),
    ["treasuryAddress", "voucherPoolAddress", "voucherHotPayoutAddress", "noReferrerPayoutScriptHex"],
  );
  assert.throws(
    () =>
      assertMainnetLaunchParameters(config, { ...tables, mint: { ...tables.mint, mintReferralMode: "zsat-note-v1" } }),
    { message: "MAINNET_LAUNCH_PARAMETER_INVALID: mintReferralMode" },
  );
  assert.throws(
    () => assertMainnetLaunchParameters(config, { ...tables, mint: { ...tables.mint, treasuryAddress: "" } }),
    {
      message: "MAINNET_LAUNCH_PARAMETER_UNSET: treasuryAddress",
    },
  );
});

test("a config with another asset id than the circuits' is refused", async () => {
  for (const circuit of ["transfer2x2-referral", "hold"]) {
    const source = await readFile(new URL(`../circuits/${circuit}.circom`, import.meta.url), "utf8");
    assert.equal(source.split(`assetId === ${CIRCUIT_ASSET_ID};`).length, 2, circuit);
  }

  // Node start, replay and the wallet compare the config with it.
  const mismatch = { name: "RangeError", message: "protocol.asset_id does not match its formal consensus parameter" };
  for (const network of [regtestConfig, signetConfig]) {
    for (const assetId of [1, "0", null]) {
      const wrong = structuredClone(network);
      wrong.protocol.asset_id = assetId;
      assert.throws(() => validateNodeStartupConfiguration(wrong, { writeWarning() {} }), mismatch);
      await assert.rejects(replayMarketBlocks({ blocks: [], config: wrong }), mismatch);
      assert.throws(() => assertStatusViewMatchesProtocol({ config: wrong }, wrong.protocol.network), {
        field: "config.protocol.asset_id",
      });
    }
    const missing = structuredClone(network);
    delete missing.protocol.asset_id;
    assert.throws(() => validateNodeStartupConfiguration(missing, { writeWarning() {} }), {
      message: "protocol.asset_id is required by formal consensus parameters",
    });
  }
});

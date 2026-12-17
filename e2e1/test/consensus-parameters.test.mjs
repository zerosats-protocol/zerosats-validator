import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  ANCHOR_REFUND_SATS_PER_SHARE,
  ATOMIC_PER_SHARE,
  ATOMIC_PER_ZSAT,
  BUYER_FIXED_FEE_SATS,
  MAX_BUY_LOTS,
  MAX_LIST_LOTS,
  MAX_LISTING_BURN_BPS,
  MAX_PRICE_DOWN_TICKS_PER_WINDOW,
  PRICE_DOWN_WINDOW_BLOCKS,
  MAX_MINT_SHARES_PER_TX,
  MIN_MINT_SHARES_PER_TX,
  MINT_TOTAL_SHARES,
  MINT_TOTAL_SUPPLY_ATOMIC,
  MIN_BUY_TOTAL_SATS,
  MIN_LOT_PRICE_SATS,
  MIN_VALID_NODES_TO_OPEN,
  MARKET_OPEN_FALLBACK_DELAY_BLOCKS,
  MIN_VALID_NODES_TO_OPEN_AFTER_FALLBACK,
  MIN_ACTIVE_STAKES_FOR_DIVERGENCE_PAUSE,
  NORMAL_SIGNAL_BLOCKS,
  NORMAL_ACTIVATION_DELAY,
  NORMAL_THRESHOLD_BPS,
  EMERGENCY_SIGNAL_BLOCKS,
  EMERGENCY_ACTIVATION_DELAY,
  EMERGENCY_THRESHOLD_BPS,
  QUIET_PERIOD_BLOCKS,
  OPEN_WARMUP_BLOCKS,
  OPENING_PRICE_FALLBACK_SATS_PER_ZSAT,
  OPENING_PRICE_POLICY,
  MIN_STAKE_ATOMIC,
  NETWORK_MARKET_PARAMETERS,
  REFERRAL_REWARD_ATOMIC_PER_SHARE,
  STATUS_DIGEST_INTERVAL_BLOCKS,
  VOUCHER_PRICE_SATS,
  VOUCHERS_PER_MINT,
  ZSAT_PER_SHARE,
  assertSupportedNetwork,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { NETWORK_MINT_PARAMETERS } from "../../packages/zsat-core/src/params/consensus.mjs";
import { getConsensusParameters } from "../wallet-api/index.mjs";
import { minimumStakeAtomicForStatus } from "../src/wallet-preview-browser.mjs";
import { replayMarketBlocks } from "../../packages/zsat-core/src/state/market-replay.mjs";
import { createValidatedTestConfiguration } from "../../packages/zsat-core/src/testing/test-configuration.mjs";
import { replayMarketBlocksWithTestConfiguration } from "../../packages/zsat-core/src/testing/market-replay.mjs";
import {
  assertMarketConfigMatchesConsensus,
  assertMintConfigMatchesConsensus,
  assertNodeConfigMatchesConsensus,
} from "../../packages/zsat-core/src/params/market-config.mjs";

test("assertSupportedNetwork rejects inherited object property names", () => {
  for (const network of ["constructor", "__proto__", "toString"]) {
    assert.throws(() => assertSupportedNetwork(network), {
      name: "TypeError",
      message: "config.protocol.network must name a supported network",
    });
  }
  assert.equal(assertSupportedNetwork("regtest"), "regtest");
});

test("formal node configuration requires unstake delay even when nodes configuration is absent", async () => {
  const config = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));
  config.nodes = { stake_atomic_zsat: config.nodes.stake_atomic_zsat };
  assert.throws(() => assertMintConfigMatchesConsensus(config, { strict: true }), {
    name: "TypeError",
    message: "nodes.unstake_delay_blocks is required by formal consensus parameters",
  });
});

test("wallet stake preview rejects legacy stake fallback without an explicit network", () => {
  assert.throws(
    () =>
      minimumStakeAtomicForStatus({
        config: { nodes: { stake_atomic_zsat: "1000" } },
      }),
    {
      name: "TypeError",
      message: "config.protocol.network must name a supported network",
    },
  );
});

test("testing replay restores stake consistency checks", async () => {
  const config = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));
  const testConfiguration = createValidatedTestConfiguration(config);
  config.nodes.stake_atomic_zsat = "1";
  assert.throws(() => replayMarketBlocksWithTestConfiguration({ blocks: [], config }, testConfiguration), {
    name: "TypeError",
    message: "test configuration does not match the replay config values",
  });
});

test("test mint start defaults to frozen network parameters and accepts explicit overrides", async () => {
  const config = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));
  delete config.mint.mint_start_height;
  const regtest = createValidatedTestConfiguration(config);
  assert.equal(regtest.mint.mintStartHeight, NETWORK_MINT_PARAMETERS.regtest.mintStartHeight);

  config.protocol.network = "signet";
  const signetDefault = createValidatedTestConfiguration(config);
  assert.equal(signetDefault.mint.mintStartHeight, 330_980);
  config.mint.mint_start_height = 42;
  const signetTest = createValidatedTestConfiguration(config);
  assert.equal(signetTest.mint.mintStartHeight, 42);
});

test("formal replay accepts the frozen signet MINT start", async () => {
  const config = JSON.parse(await readFile(new URL("../config.signet.json", import.meta.url), "utf8"));
  await assert.doesNotReject(replayMarketBlocks({ blocks: [], config }));
});

test("wallet consensus parameters match config values and are immutable", async () => {
  const config = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));

  assert.equal(MAX_MINT_SHARES_PER_TX, 20);
  assert.equal(MIN_MINT_SHARES_PER_TX, 1);
  assert.equal(MAX_MINT_SHARES_PER_TX, config.mint.max_transaction_shares);
  assert.equal(VOUCHERS_PER_MINT, 5);
  assert.equal(VOUCHERS_PER_MINT, config.mint.voucher_count_per_mint);
  assert.equal(VOUCHER_PRICE_SATS, 5_000n);
  assert.equal(VOUCHER_PRICE_SATS, BigInt(config.mint.voucher_price_sats));
  assert.equal(BigInt(VOUCHERS_PER_MINT) * VOUCHER_PRICE_SATS, 25_000n);
  assert.equal(MIN_BUY_TOTAL_SATS, 12_500n);
  assert.equal(MIN_BUY_TOTAL_SATS, BigInt(config.market.min_buy_total_sats));
  assert.equal(MIN_LOT_PRICE_SATS, 100_000n);
  assert.equal(MIN_LOT_PRICE_SATS, BigInt(config.market.min_lot_price_sats));
  assert.equal(ANCHOR_REFUND_SATS_PER_SHARE, 330n);
  assert.equal(ANCHOR_REFUND_SATS_PER_SHARE, BigInt(config.market.anchor_refund_sats_per_share));
  assert.equal(BUYER_FIXED_FEE_SATS, 2_500n);
  assert.equal(BUYER_FIXED_FEE_SATS, BigInt(config.market.buyer_fixed_fee_sats));
  assert.equal(MAX_BUY_LOTS, 20);
  assert.equal(MAX_LIST_LOTS, 20);
  assert.equal(MAX_LISTING_BURN_BPS, 5_000);
  assert.equal(MAX_PRICE_DOWN_TICKS_PER_WINDOW, 6);
  assert.equal(PRICE_DOWN_WINDOW_BLOCKS, 144);
  assert.equal(MIN_VALID_NODES_TO_OPEN, 10);
  assert.equal(MARKET_OPEN_FALLBACK_DELAY_BLOCKS, 1_008);
  assert.equal(MIN_VALID_NODES_TO_OPEN_AFTER_FALLBACK, 1);
  assert.equal(MIN_ACTIVE_STAKES_FOR_DIVERGENCE_PAUSE, 4);
  assert.equal(MIN_VALID_NODES_TO_OPEN, config.market.min_valid_nodes_to_open);
  assert.equal(NORMAL_SIGNAL_BLOCKS, 1_008);
  assert.equal(NORMAL_ACTIVATION_DELAY, 1_008);
  assert.equal(NORMAL_THRESHOLD_BPS, 9_000);
  assert.equal(EMERGENCY_SIGNAL_BLOCKS, 144);
  assert.equal(EMERGENCY_ACTIVATION_DELAY, 144);
  assert.equal(EMERGENCY_THRESHOLD_BPS, 7_500);
  assert.equal(QUIET_PERIOD_BLOCKS, 12);
  assert.equal(OPEN_WARMUP_BLOCKS, 144);
  assert.equal(OPEN_WARMUP_BLOCKS, config.market.open_warmup_blocks);
  assert.equal(OPENING_PRICE_FALLBACK_SATS_PER_ZSAT, 10);
  assert.equal(OPENING_PRICE_FALLBACK_SATS_PER_ZSAT, config.market.opening_price_fallback_unit_price);
  assert.equal(OPENING_PRICE_POLICY, config.market.opening_price_policy);
  assert.equal(MIN_STAKE_ATOMIC, BigInt(config.nodes.stake_atomic_zsat));
  assert.equal(NETWORK_MARKET_PARAMETERS.regtest.noReferrerPayoutScriptHex, config.market.no_referrer_payout_script);
  assert.equal(STATUS_DIGEST_INTERVAL_BLOCKS, 144);
  assert.equal(STATUS_DIGEST_INTERVAL_BLOCKS, config.nodes.status_digest_interval_blocks);
  assert.equal(ZSAT_PER_SHARE, 9_000n);
  assert.equal(ATOMIC_PER_ZSAT, 100_000_000n);
  assert.equal(ATOMIC_PER_SHARE, 900_000_000_000n);
  assert.equal(ATOMIC_PER_SHARE, BigInt(config.mint.zsat_atomic_per_share));
  assert.equal(ATOMIC_PER_SHARE / ATOMIC_PER_ZSAT, ZSAT_PER_SHARE);
  assert.equal(REFERRAL_REWARD_ATOMIC_PER_SHARE, 100_000_000_000n);
  assert.equal(REFERRAL_REWARD_ATOMIC_PER_SHARE, BigInt(config.referral.reward_atomic_zsat_per_share));
  assert.equal(BigInt(MINT_TOTAL_SHARES) * ATOMIC_PER_SHARE, 1_890_000_000_000_000n);
  assert.equal(MINT_TOTAL_SUPPLY_ATOMIC, 2_100_000_000_000_000n);
  assert.equal(
    MINT_TOTAL_SUPPLY_ATOMIC,
    BigInt(MINT_TOTAL_SHARES) * (ATOMIC_PER_SHARE + REFERRAL_REWARD_ATOMIC_PER_SHARE),
  );
  assert.equal(BigInt(MAX_MINT_SHARES_PER_TX) * ATOMIC_PER_SHARE, 18_000_000_000_000n);
  // Whole-share MINT rewards divide exactly because ATOMIC_PER_SHARE is divisible by nine.
  const maximumMintNoteAtomic =
    BigInt(MAX_MINT_SHARES_PER_TX) * ATOMIC_PER_SHARE +
    (BigInt(MAX_MINT_SHARES_PER_TX) * ATOMIC_PER_SHARE * REFERRAL_REWARD_ATOMIC_PER_SHARE) / ATOMIC_PER_SHARE;
  assert.equal(maximumMintNoteAtomic, 20_000_000_000_000n);
  assert.ok(maximumMintNoteAtomic < 1n << 64n);

  assert.throws(() => getConsensusParameters(), /config\.protocol\.network must name a supported network/);
  const parameters = getConsensusParameters("regtest");
  assert.deepEqual(parameters, {
    MAX_MINT_SHARES_PER_TX: 20,
    VOUCHERS_PER_MINT: 5,
    VOUCHER_PRICE_SATS: 5_000n,
    MIN_BUY_TOTAL_SATS: 12_500n,
    MIN_LOT_PRICE_SATS: 100_000n,
    ANCHOR_REFUND_SATS_PER_SHARE: 330n,
    BUYER_FIXED_FEE_SATS: 2_500n,
    MAX_BUY_LOTS: 20,
    MAX_LIST_LOTS: 20,
    MAX_LISTING_BURN_BPS: 5_000,
    MAX_PRICE_DOWN_TICKS_PER_WINDOW: 6,
    PRICE_DOWN_WINDOW_BLOCKS: 144,
    ZSAT_PER_SHARE: 9_000n,
    REFERRAL_REWARD_ATOMIC_PER_SHARE: 100_000_000_000n,
    MIN_VALID_NODES_TO_OPEN: 10,
    MARKET_OPEN_FALLBACK_DELAY_BLOCKS: 1_008,
    MIN_VALID_NODES_TO_OPEN_AFTER_FALLBACK: 1,
    MIN_ACTIVE_STAKES_FOR_DIVERGENCE_PAUSE: 4,
    NORMAL_SIGNAL_BLOCKS: 1_008,
    NORMAL_ACTIVATION_DELAY: 1_008,
    NORMAL_THRESHOLD_BPS: 9_000,
    EMERGENCY_SIGNAL_BLOCKS: 144,
    EMERGENCY_ACTIVATION_DELAY: 144,
    EMERGENCY_THRESHOLD_BPS: 7_500,
    QUIET_PERIOD_BLOCKS: 12,
    OPEN_WARMUP_BLOCKS: 144,
    OPENING_PRICE_FALLBACK_SATS_PER_ZSAT: 10,
    OPENING_PRICE_POLICY: "last_minted_stage_unit_price",
    MIN_STAKE_ATOMIC: 10_000_000_000_000n,
    MINT_DURATION_BLOCKS: 12_096,
    // The network's MINT referral mode (regtest's default is the original rule; DESIGN-MINT-REFERRAL-BTC-20261207).
    MINT_REFERRAL_MODE: "zsat-note-v1",
    MINT_REFERRAL_BPS: 1_000n,
    MINT_REFERRAL_MIN_SATS: 546n,
    MINT_TOTAL_SUPPLY_ATOMIC: 2_100_000_000_000_000n,
    MINT_STAGE_SHARES: 100,
    MINT_TOTAL_SHARES: 2_100,
    NETWORK_MARKET_PARAMETERS: {
      regtest: {
        noReferrerPayoutScriptHex: config.market.no_referrer_payout_script,
        noReferrerPayoutAddress: "bcrt1pnc76necrfu5jjv786mmf60aj6ydxspr8tls8kdy0uue4naup3dsqrm5ccz",
        minimumStakeAtomic: 10_000_000_000_000n,
        minimumNodes: 10,
        openFallbackDelayBlocks: 1_008,
        fallbackMinimumNodes: 1,
        marketWarmupBlocks: 144,
      },
      signet: {
        noReferrerPayoutScriptHex: "5120b0980e4568144e25d8d9482b8e6c742972ae026719d8b837b148afc9cc1ad240",
        noReferrerPayoutAddress: "tb1pkzvqu3tgz38ztkxefq4cumr599e2uqn8r8vtsda3fzhunnq66fqqv0c30u",
        minimumStakeAtomic: 100_000_000_000n,
        minimumNodes: 10,
        openFallbackDelayBlocks: 144,
        fallbackMinimumNodes: 1,
        marketWarmupBlocks: 36,
      },
      mainnet: {
        noReferrerPayoutScriptHex: "",
        noReferrerPayoutAddress: "",
        minimumStakeAtomic: 10_000_000_000_000n,
        minimumNodes: 10,
        openFallbackDelayBlocks: 1_008,
        fallbackMinimumNodes: 1,
        marketWarmupBlocks: 144,
      },
      rehearsal: {
        noReferrerPayoutScriptHex: "51207c92a1bed2c5748e4d92b448bf42c194e275341c176e41d4bf52a8380de5d09b",
        noReferrerPayoutAddress: "tb1p0jf2r0kjc46gunvjk3yt7skpjn382dquzahyr49l225rsr096zds6ajsq4",
        minimumStakeAtomic: 10_000_000_000_000n,
        minimumNodes: 10,
        openFallbackDelayBlocks: 1_008,
        fallbackMinimumNodes: 1,
        marketWarmupBlocks: 144,
      },
    },
    PRICE_EVAL_INTERVAL_BLOCKS: 6,
    PRICE_MIN_SALES_FOR_ADJUSTMENT: 3,
    PRICE_NO_BUYER_TIMEOUT_BLOCKS: 36,
    PRICE_TICK_FIXED_INTERVALS: [
      { start: 1, end: 20, step: 1 },
      { start: 20, end: 50, step: 2 },
      { start: 50, end: 100, step: 5 },
      { start: 100, end: 200, step: 10 },
      { start: 200, end: 500, step: 25 },
      { start: 500, end: 1_000, step: 50 },
    ],
    STATUS_DIGEST_INTERVAL_BLOCKS: 144,
    ATOMIC_PER_ZSAT: 100_000_000n,
    ATOMIC_PER_SHARE: 900_000_000_000n,
  });
  assert.equal(Object.isFrozen(parameters), true);
  const signetParameters = getConsensusParameters("signet");
  assert.deepEqual(
    [
      signetParameters.MINT_DURATION_BLOCKS,
      signetParameters.MINT_STAGE_SHARES,
      signetParameters.MINT_TOTAL_SHARES,
      signetParameters.MIN_STAKE_ATOMIC,
      signetParameters.MARKET_OPEN_FALLBACK_DELAY_BLOCKS,
      signetParameters.OPEN_WARMUP_BLOCKS,
    ],
    [144, 2, 42, 100_000_000_000n, 144, 36],
  );
  assert.throws(() => {
    parameters.MAX_BUY_LOTS = 1;
  }, TypeError);
});

test("network mint parameters use the approved share scale on all networks", async () => {
  assert.deepEqual(
    ["mainnet", "regtest"].map((network) => [
      NETWORK_MINT_PARAMETERS[network].durationBlocks,
      NETWORK_MINT_PARAMETERS[network].stageShares,
      NETWORK_MINT_PARAMETERS[network].totalShares,
    ]),
    [
      [12_096, 100, 2_100],
      [12_096, 100, 2_100],
    ],
  );
  assert.deepEqual(
    [
      NETWORK_MINT_PARAMETERS.signet.durationBlocks,
      NETWORK_MINT_PARAMETERS.signet.stageShares,
      NETWORK_MINT_PARAMETERS.signet.totalShares,
    ],
    [144, 2, 42],
  );
  assert.equal(NETWORK_MINT_PARAMETERS.signet.stageUnitPricesSatsPerZsat.length, 21);
  assert.equal(NETWORK_MINT_PARAMETERS.signet.mintStartHeight, 330_980);
  assert.equal(NETWORK_MINT_PARAMETERS.mainnet.mintStartHeight, null);
  const signetConfig = JSON.parse(await readFile(new URL("../config.signet.json", import.meta.url), "utf8"));
  assert.equal(signetConfig.mint.lock_duration_blocks, NETWORK_MINT_PARAMETERS.signet.durationBlocks);
  assert.equal(signetConfig.mint.stage_shares, NETWORK_MINT_PARAMETERS.signet.stageShares);
  assert.equal(signetConfig.mint.max_shares, NETWORK_MINT_PARAMETERS.signet.totalShares);
  assert.equal(BigInt(signetConfig.nodes.stake_atomic_zsat), NETWORK_MARKET_PARAMETERS.signet.minimumStakeAtomic);
  assert.equal(signetConfig.market.open_warmup_blocks, NETWORK_MARKET_PARAMETERS.signet.marketWarmupBlocks);
  assert.equal(
    signetConfig.market.open_fallback_delay_blocks,
    NETWORK_MARKET_PARAMETERS.signet.openFallbackDelayBlocks,
  );
  assertMintConfigMatchesConsensus(signetConfig, { strict: true });
  assertNodeConfigMatchesConsensus(signetConfig.nodes, {
    strict: true,
    network: "signet",
  });
  assertMarketConfigMatchesConsensus(signetConfig.market, {
    strict: true,
    network: "signet",
  });
  await assert.doesNotReject(replayMarketBlocks({ blocks: [], config: signetConfig }));
  assert.deepEqual(
    [NETWORK_MARKET_PARAMETERS.mainnet, NETWORK_MARKET_PARAMETERS.regtest].map((parameters) => [
      parameters.minimumStakeAtomic,
      parameters.openFallbackDelayBlocks,
      parameters.marketWarmupBlocks,
    ]),
    [
      [10_000_000_000_000n, 1_008, 144],
      [10_000_000_000_000n, 1_008, 144],
    ],
  );
  assert.deepEqual(
    [
      NETWORK_MARKET_PARAMETERS.signet.minimumStakeAtomic,
      NETWORK_MARKET_PARAMETERS.signet.openFallbackDelayBlocks,
      NETWORK_MARKET_PARAMETERS.signet.marketWarmupBlocks,
    ],
    [100_000_000_000n, 144, 36],
  );
});

test("signet keeps two shares per stage at the new share amount", () => {
  assert.equal(NETWORK_MINT_PARAMETERS.signet.stageShares, 2);
  assert.equal(NETWORK_MINT_PARAMETERS.signet.totalShares, 42);
  assert.equal(ATOMIC_PER_SHARE, 900_000_000_000n);
  assert.equal(REFERRAL_REWARD_ATOMIC_PER_SHARE, 100_000_000_000n);
  assert.equal(BigInt(NETWORK_MINT_PARAMETERS.signet.totalShares) * ATOMIC_PER_SHARE, 37_800_000_000_000n);
  assert.equal(
    BigInt(NETWORK_MINT_PARAMETERS.signet.totalShares) * (ATOMIC_PER_SHARE + REFERRAL_REWARD_ATOMIC_PER_SHARE),
    42_000_000_000_000n,
  );
});

test("signet mint quote and close height golden vector", async () => {
  const { quoteMintPayment } = await import("../../packages/zsat-core/src/rules/mint-pricing.mjs");
  const { computeMintCloseHeight } = await import("../../packages/zsat-core/src/rules/mint-claim.mjs");
  const signetConfig = JSON.parse(await readFile(new URL("../config.signet.json", import.meta.url), "utf8"));
  assert.equal(quoteMintPayment(10, 0, signetConfig.mint), 1_080_000n);
  assert.equal(
    computeMintCloseHeight({
      startHeight: 100,
      durationBlocks: NETWORK_MINT_PARAMETERS.signet.durationBlocks,
    }),
    244,
  );
});

test("market config rejects values that disagree with formal consensus parameters", async () => {
  const config = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));
  assertMarketConfigMatchesConsensus(config.market);
  assertMintConfigMatchesConsensus(config);
  assertMarketConfigMatchesConsensus(config.market, {
    strict: true,
    network: "regtest",
  });
  assertMintConfigMatchesConsensus(config, { strict: true });
  assertNodeConfigMatchesConsensus(config.nodes, {
    strict: true,
    network: "regtest",
  });
  assert.throws(
    () =>
      assertMarketConfigMatchesConsensus({
        ...config.market,
        min_buy_total_sats: 12_499,
      }),
    /does not match its formal consensus parameter/,
  );
  assert.throws(
    () =>
      assertMintConfigMatchesConsensus({
        ...config,
        mint: { ...config.mint, voucher_price_sats: 4_999 },
      }),
    /does not match its formal consensus parameter/,
  );
  assert.throws(
    () =>
      assertMintConfigMatchesConsensus({
        ...config,
        referral: { ...config.referral, reward_atomic_zsat_per_share: 1 },
      }),
    /does not match its formal consensus parameter/,
  );
  // Two nodes with different no-referrer owners would credit MINT rewards to different notes and fork.
  assert.throws(
    () =>
      assertMintConfigMatchesConsensus(
        {
          ...config,
          referral: {
            ...config.referral,
            no_referrer_reward_owner_id: "987654321987654321",
          },
        },
        { strict: true, network: "regtest" },
      ),
    {
      name: "RangeError",
      message: "referral.no_referrer_reward_owner_id does not match its formal network parameter",
    },
  );
  assert.throws(
    () =>
      assertMintConfigMatchesConsensus(
        { ...config, protocol: { ...config.protocol, network: "mainnet" } },
        { strict: true },
      ),
    {
      name: "RangeError",
      message: "MAINNET_TEST_PARAMETER_REJECTED: noReferrerRewardOwnerId",
    },
  );
  assert.throws(
    () =>
      assertMarketConfigMatchesConsensus(
        {
          ...config.market,
          min_valid_nodes_to_open: config.market.min_valid_nodes_to_open + 1,
        },
        { strict: true, network: "regtest" },
      ),
    /min_valid_nodes_to_open does not match/,
  );
  assert.throws(
    () =>
      assertMarketConfigMatchesConsensus(
        {
          ...config.market,
          open_warmup_blocks: config.market.open_warmup_blocks + 1,
        },
        { strict: true, network: "regtest" },
      ),
    /open_warmup_blocks does not match/,
  );
  assert.throws(
    () =>
      assertMarketConfigMatchesConsensus(
        { ...config.market, opening_price_policy: "caller-selected" },
        { strict: true, network: "regtest" },
      ),
    /opening_price_policy does not match/,
  );
  assert.throws(
    () =>
      assertMarketConfigMatchesConsensus(
        {
          ...config.market,
          no_referrer_payout_script: "5120" + "00".repeat(32),
        },
        { strict: true, network: "regtest" },
      ),
    /no_referrer_payout_script does not match/,
  );
  assert.throws(
    () =>
      assertNodeConfigMatchesConsensus(
        {
          ...config.nodes,
          stake_atomic_zsat: String(BigInt(config.nodes.stake_atomic_zsat) + 1n),
        },
        { strict: true, network: "regtest" },
      ),
    /stake_atomic_zsat does not match/,
  );
  assert.throws(() => assertNodeConfigMatchesConsensus(config.nodes, { strict: true }), {
    name: "TypeError",
    message: "no formal node parameters are configured for undefined",
  });
});

test("no-referrer reward address is derived from the network owner id and view key", async () => {
  const { NETWORK_MINT_PARAMETERS: derived } = await import("../src/consensus-params.mjs");
  const { decodeZsatAddress } = await import("../../packages/zsat-core/src/encoding/address.mjs");
  const { deriveViewPublicKey } = await import("../src/exp2/note-encryption.mjs");
  const testKey = JSON.parse(
    await readFile(new URL("../fixtures/no-referrer-reward/test-view-key.json", import.meta.url), "utf8"),
  );
  assert.equal(
    Buffer.from(deriveViewPublicKey(Buffer.from(testKey.viewSecretHex, "hex"))).toString("hex"),
    testKey.viewPkHex,
  );
  assert.equal(
    derived.regtest.noReferrerRewardAddress,
    "rzsat1qz5y8dn3zhlhfrnw5s7aquxmgz9yvkyf7n3ryz4p7n8hpuc3jt0smc" +
      "26q6d60k5pf63e6gmjxykauv29nuxewj3jzguxfwuk5xe7yzmdyty09e",
  );
  assert.equal(
    derived.signet.noReferrerRewardAddress,
    "tzsat1qz5y8dn3zhlhfrnw5s7aquxmgz9yvkyf7n3ryz4p7n8hpuc3jt0smc" +
      "26q6d60k5pf63e6gmjxykauv29nuxewj3jzguxfwuk5xe7yzmdl3njjy",
  );
  assert.equal(derived.mainnet.noReferrerRewardAddress, null);
  const decoded = decodeZsatAddress(derived.regtest.noReferrerRewardAddress, "regtest");
  assert.equal(String(decoded.ownerPk), derived.regtest.noReferrerRewardOwnerId);
  assert.equal(decoded.viewPkHex, testKey.viewPkHex);
});

test("MINT reward notes without a referrer always use the network's formal owner", async () => {
  const { deriveMintNotes, noReferrerRewardOwnerId } = await import(
    "../../packages/zsat-core/src/rules/mint-notes.mjs"
  );
  const { NETWORK_MINT_PARAMETERS: core } = await import("../../packages/zsat-core/src/params/consensus.mjs");
  const config = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));
  const formalOwner = core.regtest.noReferrerRewardOwnerId;
  // A node whose config disagrees still derives the formal owner, so its reward note matches every other node's.
  const misconfigured = {
    ...config,
    referral: { ...config.referral, no_referrer_reward_owner_id: "987654321" },
  };
  const record = {
    requestedShares: 1,
    buyerPk: "12345",
    referral: { referrerPk: "0" },
  };
  const notes = await deriveMintNotes({
    record,
    txid: "ab".repeat(32),
    allocatedShares: 1,
    mintSoldAtomic: 0n,
    config: misconfigured,
  });
  assert.equal(notes.referral.ownerPk, formalOwner);
  assert.throws(
    () =>
      noReferrerRewardOwnerId({
        protocol: {},
        referral: { no_referrer_reward_owner_id: "42" },
      }),
    {
      name: "TypeError",
      message: "config.protocol.network must name a supported network",
    },
  );
  assert.throws(() => noReferrerRewardOwnerId({ protocol: { network: "mainnet" } }), {
    name: "TypeError",
    message: "no formal no-referrer reward owner is configured for mainnet",
  });
  assert.deepEqual([core.mainnet.noReferrerRewardOwnerId, core.mainnet.noReferrerRewardViewPkHex], ["", ""]);
});

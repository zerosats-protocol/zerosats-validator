// MINT referral mode "btc-10pct" (project decision 2026-12-07, DESIGN-MINT-REFERRAL-BTC-20261207.md): the per-network
// mode, issuance and pricing. Signet and the recorded regtest chains keep "zsat-note-v1" (check:replay-roots).
import test from "node:test";
import assert from "node:assert/strict";
import {
  ATOMIC_PER_SHARE,
  MINT_REFERRAL_MIN_SATS,
  MINT_STAGE_UNIT_PRICES_SATS_PER_ZSAT,
  MINT_TOTAL_SUPPLY_ATOMIC,
  NETWORK_MINT_PARAMETERS,
  mintEconomicsFor,
  mintReferralModeFor,
  mintReferralSats,
  mintTotalSupplyAtomic,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { quoteMintAtomicPayment, quoteMintPayment } from "../../packages/zsat-core/src/rules/mint-pricing.mjs";
import { assertMintConfigMatchesConsensus } from "../../packages/zsat-core/src/params/market-config.mjs";
import { createMintStatusView } from "../../packages/zsat-core/src/status-view.mjs";
import { createStatusViewRaw } from "../../packages/zsat-core/src/status-view-raw.mjs";
import { createMarketLedger } from "../../packages/zsat-core/src/state/market-ledger.mjs";
import { createNodeLedger } from "../../packages/zsat-core/src/state/node-ledger.mjs";
import { copyState } from "../../packages/zsat-core/src/state/mint-state-snapshot.mjs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { paramsView } from "../node-api/views.mjs";
import { replayMintBlocks } from "../src/mint-replay.mjs";
import { ATOMIC_PER_BTC_SHARE, BTC, btcConfig } from "./helpers/mint-referral-btc-fixture.mjs";

test("each network has a fixed MINT referral mode; only regtest may select btc-10pct", () => {
  assert.equal(mintReferralModeFor({ protocol: { network: "mainnet" } }), BTC);
  assert.equal(mintReferralModeFor({ protocol: { network: "signet" } }), "zsat-note-v1");
  assert.equal(mintReferralModeFor({ protocol: { network: "regtest" } }), "zsat-note-v1");
  assert.equal(mintReferralModeFor({ protocol: { network: "regtest" }, mint: { referral_mode: BTC } }), BTC);
  assert.throws(
    () => mintReferralModeFor({ protocol: { network: "signet" }, mint: { referral_mode: BTC } }),
    /not allowed on signet/,
  );
  assert.throws(
    () => mintReferralModeFor({ protocol: { network: "mainnet" }, mint: { referral_mode: "zsat-note-v1" } }),
    /not allowed on mainnet/,
  );
  assert.throws(() => mintReferralModeFor({ protocol: { network: "regtest" }, mint: { referral_mode: "x" } }));
});

test("btc-10pct shares are 10,000 ZSAT and the supply is exactly 21,000,000 ZSAT", () => {
  const economics = mintEconomicsFor({ protocol: { network: "mainnet" } });
  assert.equal(economics.zsatPerShare, 10_000n);
  assert.equal(economics.atomicPerShare, ATOMIC_PER_BTC_SHARE);
  assert.equal(economics.referralRewardAtomicPerShare, 0n);
  assert.equal(economics.baseSatsPerShare, 100_000n);
  assert.equal(mintTotalSupplyAtomic({ protocol: { network: "mainnet" } }), 2_100_000_000_000_000n);
  // The original rule is unchanged: 9,000 ZSAT to the buyer plus 1,000 ZSAT referral, also 21,000,000 in total.
  const legacy = mintEconomicsFor({ protocol: { network: "signet" } });
  assert.equal(legacy.atomicPerShare, ATOMIC_PER_SHARE);
  assert.equal(mintTotalSupplyAtomic({ protocol: { network: "regtest" } }), MINT_TOTAL_SUPPLY_ATOMIC);
});

test("mintReferralSats floors 10% and drops a share below the dust minimum", () => {
  assert.deepEqual(mintReferralSats(100_000n), { referralSats: 10_000n, effectiveReferralSats: 10_000n });
  assert.deepEqual(mintReferralSats(100_009n), { referralSats: 10_000n, effectiveReferralSats: 10_000n });
  assert.deepEqual(mintReferralSats(5_460n), { referralSats: 546n, effectiveReferralSats: 546n });
  assert.deepEqual(mintReferralSats(5_459n), { referralSats: 545n, effectiveReferralSats: 0n });
  assert.equal(MINT_REFERRAL_MIN_SATS, 546n);
  assert.throws(() => mintReferralSats(-1n));
});

test("btc-10pct prices a share at the per-ZSAT price times 10,000, 4.75 BTC for the whole sale", () => {
  const mintConfig = {
    stage_shares: NETWORK_MINT_PARAMETERS.mainnet.stageShares,
    max_shares: NETWORK_MINT_PARAMETERS.mainnet.totalShares,
    stage_unit_prices: MINT_STAGE_UNIT_PRICES_SATS_PER_ZSAT,
    zsat_atomic_per_share: ATOMIC_PER_BTC_SHARE,
  };
  assert.equal(quoteMintPayment(1, 0, mintConfig), 100_000n);
  assert.equal(quoteMintPayment(1, 1_000, mintConfig), 200_000n);
  assert.equal(quoteMintPayment(1, 2_099, mintConfig), 400_000n);
  let total = 0n;
  for (let sold = 0; sold < 2_100; sold += 20) total += quoteMintPayment(20, sold, mintConfig);
  assert.equal(total, 475_000_000n);
  assert.equal(quoteMintAtomicPayment(ATOMIC_PER_BTC_SHARE / 2n, 0n, mintConfig), 50_000n);
  // The original rule's config keeps its 90,000 sats share.
  const legacy = { ...mintConfig, zsat_atomic_per_share: ATOMIC_PER_SHARE };
  assert.equal(quoteMintPayment(1, 0, legacy), 90_000n);
  assert.throws(() => quoteMintPayment(1, 0, { ...mintConfig, zsat_atomic_per_share: 123n }), /consensus value/);
});

test("the strict config check pins the btc-10pct values on regtest and refuses them on signet", async () => {
  const config = await btcConfig();
  assert.doesNotThrow(() => assertMintConfigMatchesConsensus(config, { strict: true }));
  const wrongShare = { ...config, mint: { ...config.mint, zsat_atomic_per_share: Number(ATOMIC_PER_SHARE) } };
  assert.throws(() => assertMintConfigMatchesConsensus(wrongShare, { strict: true }), /zsat_atomic_per_share/);
  const wrongReward = { ...config, referral: { ...config.referral, reward_atomic_zsat_per_share: 1 } };
  assert.throws(() => assertMintConfigMatchesConsensus(wrongReward, { strict: true }), /reward_atomic/);
  const signet = { ...config, protocol: { ...config.protocol, network: "signet" } };
  assert.throws(() => assertMintConfigMatchesConsensus(signet, { strict: true }), /not allowed on signet/);
});

test("mainnet is pinned to btc-10pct and refuses any other mode in its configuration", () => {
  assert.equal(NETWORK_MINT_PARAMETERS.mainnet.mintReferralMode, BTC);
  assert.equal(NETWORK_MINT_PARAMETERS.mainnet.mintReferralModeSelectable, false);
  assert.equal(NETWORK_MINT_PARAMETERS.signet.mintReferralModeSelectable, false);
  assert.equal(Object.isFrozen(NETWORK_MINT_PARAMETERS.mainnet), true);
  for (const mode of ["zsat-note-v1", "btc-5pct", "", 0]) {
    assert.throws(
      () => mintEconomicsFor({ protocol: { network: "mainnet" }, mint: { referral_mode: mode } }),
      undefined,
      `mode ${String(mode)}`,
    );
  }
  assert.equal(mintReferralModeFor({ protocol: { network: "mainnet" }, mint: { referral_mode: BTC } }), BTC);
});

test("review 22 low items: btc-10pct needs its atomic value, views and snapshots count shares by mode", async () => {
  const base = {
    stage_shares: 100,
    max_shares: 2_100,
    stage_unit_prices: MINT_STAGE_UNIT_PRICES_SATS_PER_ZSAT,
  };
  assert.throws(() => quoteMintPayment(1, 0, { ...base, referral_mode: BTC }), /required for MINT referral mode/);
  assert.throws(
    () => quoteMintPayment(1, 0, { ...base, referral_mode: BTC, zsat_atomic_per_share: ATOMIC_PER_SHARE }),
    /does not match MINT referral mode/,
  );
  assert.equal(
    quoteMintPayment(1, 0, { ...base, referral_mode: BTC, zsat_atomic_per_share: ATOMIC_PER_BTC_SHARE }),
    100_000n,
  );
  assert.equal(quoteMintPayment(1, 0, { ...base, referral_mode: "zsat-note-v1" }), 90_000n);

  const state = { mintSoldAtomic: (3n * ATOMIC_PER_BTC_SHARE).toString() };
  const btcView = createMintStatusView({ state, height: 5, network: "regtest", referralMode: BTC });
  assert.equal(btcView.mintedShares, 3);
  assert.equal(btcView.stages[0].priceSatsPerShare, 100_000);
  const config = await btcConfig();
  const raw = createStatusViewRaw({
    ledger: createMarketLedger(),
    nodeLedger: createNodeLedger(config),
    height: 5,
    stateRoot: "00".repeat(32),
    network: "regtest",
    referralMode: config.mint.referral_mode,
  });
  assert.equal(raw.mint.stages[0].priceSatsPerShare, 100_000);
  // Review 23 M-2: the view names the mode its numbers follow, so a wallet can refuse a view in another mode.
  assert.equal(btcView.referralMode, BTC);
  assert.equal(raw.mint.referralMode, BTC);
  const legacyView = createMintStatusView({ state: { mintSoldAtomic: "0" }, height: 5, network: "regtest" });
  assert.equal(legacyView.stages[0].priceSatsPerShare, 90_000);
  assert.equal(legacyView.referralMode, "zsat-note-v1");
  assert.equal(createMintStatusView({ state, height: 5, network: "signet" }).referralMode, "zsat-note-v1");

  const snapshot = {
    utxos: new Map(),
    bindings: new Map(),
    mintedShares: 2,
    mintedAtomic: 0n,
    burnedAtomic: 0n,
    circulatingAtomic: 0n,
    overpaymentSats: 0,
    overpaymentLedger: [],
    pendingRefundShares: 0,
    commitments: [],
    pendingEntitlements: new Map(),
    pendingClaimAtomic: 0n,
  };
  assert.throws(() => copyState(snapshot), /must carry mintSoldAtomic/);
  assert.equal(copyState({ ...snapshot, mintedShares: 0 }).mintSoldAtomic, "0");
  assert.equal(copyState({ ...snapshot, mintSoldAtomic: 7n }).mintSoldAtomic, "7");
});

test("review 23 M-3: /params reports the share size, reward and supply of the node's referral mode", () => {
  const constants = paramsView();
  // The original rule (signet, regtest by default) serves exactly the constants, as before.
  assert.deepEqual(paramsView({ network: "signet" }), constants);
  assert.deepEqual(paramsView({ network: "regtest" }), constants);
  const btc = paramsView({ network: "regtest", referralMode: BTC });
  assert.equal(btc.ZSAT_PER_SHARE, 10_000n);
  assert.equal(btc.ATOMIC_PER_SHARE, ATOMIC_PER_BTC_SHARE);
  assert.equal(btc.MINT_BASE_SATS_PER_SHARE, 100_000n);
  assert.equal(btc.REFERRAL_REWARD_ATOMIC_PER_SHARE, 0n);
  assert.equal(
    btc.MINT_TOTAL_SUPPLY_ATOMIC,
    BigInt(NETWORK_MINT_PARAMETERS.regtest.totalShares) * ATOMIC_PER_BTC_SHARE,
  );
  assert.deepEqual(Object.keys(btc), Object.keys(constants));
});

test("review 23 low: the MINT-only replay tool refuses btc-10pct instead of counting 9,000-ZSAT shares", async () => {
  const directory = await mkdtemp(join(tmpdir(), "zsat-mint-replay-btc-"));
  try {
    const configPath = join(directory, "config.json");
    await writeFile(configPath, JSON.stringify(await btcConfig()));
    await assert.rejects(replayMintBlocks({ blockFiles: [], configPath }), /original MINT rule only/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

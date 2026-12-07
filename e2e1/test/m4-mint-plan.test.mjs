import test from "node:test";
import assert from "node:assert/strict";
import {
  ATOMIC_PER_SHARE,
  ATOMIC_PER_ZSAT,
  MAX_CLAIM_OWNERS,
  MIN_BUY_TOTAL_SATS,
  MIN_LOT_PRICE_SATS,
  MAX_MINT_SHARES_PER_TX,
  MIN_MINT_SHARES_PER_TX,
  MIN_STAKE_ATOMIC,
  MAX_PRICE_DOWN_TICKS_PER_WINDOW,
  PRICE_MIN_SALES_FOR_ADJUSTMENT,
  NETWORK_MINT_PARAMETERS,
  MINT_STAGE_UNIT_PRICES_SATS_PER_ZSAT,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { getMintAtomicStageQuote, unitPriceAtShare } from "../../packages/zsat-core/src/rules/mint-pricing.mjs";
import {
  quoteCurrentPriceListingBurn,
  meetsMinimumBuyTotal,
} from "../../packages/zsat-core/src/rules/market-policy.mjs";
import { lotAmountSats, nextTick, prevTick } from "../../packages/zsat-core/src/rules/price-ticks.mjs";
import { generateFreshChainSchedule } from "../scripts/fresh-chain-schedule.mjs";
import { M4_ONE_FIFTH_TEST_PARAMETERS } from "../scripts/m4-one-fifth-test-parameters.mjs";
import { priceTestClaimAtomic } from "../scripts/helpers/m3-price-test-reserve.mjs";
import { deriveM4MintPlan } from "../scripts/m4-mint-plan.mjs";

test("one-fifth M4 MINT plan derives quantities from regtest consensus and sells out below the duration", () => {
  const consensus = NETWORK_MINT_PARAMETERS.regtest;
  const schedule = generateFreshChainSchedule({
    seed: "z1-h2-v1",
    minters: 20,
    nodes: 4,
    operations: 100,
    params: {
      totalSharesDivisor: 5,
      endBlocks: M4_ONE_FIFTH_TEST_PARAMETERS.mintTestEndBlocks,
      marketOpenNodeGate: M4_ONE_FIFTH_TEST_PARAMETERS.marketOpenNodeGate,
    },
  });
  const plan = deriveM4MintPlan({
    totalSharesCap: schedule.regtestParameters.totalSharesCap,
    nodes: schedule.scale.nodes,
    minters: schedule.scale.minters,
    stageShares: consensus.stageShares,
    maxSharesPerTransaction: MAX_MINT_SHARES_PER_TX,
  });

  assert.equal(BigInt(schedule.regtestParameters.totalSharesCap), BigInt(consensus.totalShares) / 5n);
  assert.equal(schedule.regtestParameters.minters, schedule.scale.minters);
  assert.equal(schedule.regtestParameters.nodes, schedule.scale.nodes);
  assert.equal(plan.nodes, schedule.regtestParameters.marketOpenNodeGate);
  assert.equal(schedule.regtestParameters.mintDurationBlocks, consensus.durationBlocks);
  assert.equal(schedule.regtestParameters.mintStageShares, consensus.stageShares);
  assert.deepEqual(schedule.regtestParameters.mintStageUnitPricesSatsPerZsat, MINT_STAGE_UNIT_PRICES_SATS_PER_ZSAT);
  assert.deepEqual(schedule.mintPlan, plan);
  assert.equal(plan.minimumStakeAtomic, MIN_STAKE_ATOMIC.toString());
  assert.equal(plan.minimumStakeShares, 12);
  assert.equal(plan.stakeChangeReserveShares, 2);
  assert.equal(plan.stakeSharesPerNode, 14);
  assert.deepEqual(plan.stakeSeedMintsPerNode, [7, 7]);
  assert.equal(plan.minSharesPerTransaction, MIN_MINT_SHARES_PER_TX);
  assert.equal(
    plan.mainMintShares.reduce((sum, shares) => sum + BigInt(shares), 0n),
    264n,
  );
  assert.deepEqual(plan.mainMintShares, [...Array(13).fill(MAX_MINT_SHARES_PER_TX), 4]);
  assert.equal(plan.mainMintShares.length, 14, "the referred MINT batch creates 14 buyer/referral records");
  assert.equal(M4_ONE_FIFTH_TEST_PARAMETERS.marketOpenWarmupBlocks, 29);
  assert.equal(plan.minterSeedShares.length, schedule.scale.minters, "each distinct minter has a seed record");
  assert.equal(
    plan.minterSeedShares[Math.floor(schedule.scale.minters / 3)],
    MIN_MINT_SHARES_PER_TX,
    "the selected referrer has a qualifying MINT seed",
  );
  assert.equal(
    plan.nodes * M4_ONE_FIFTH_TEST_PARAMETERS.stakeInputNoteCount + plan.minterSeedShares.length,
    28,
    "the no-referrer seed MINTs create at least one eligible reward record",
  );
  const capFillRecordCount =
    M4_ONE_FIFTH_TEST_PARAMETERS.tradeReserveMintCount +
    M4_ONE_FIFTH_TEST_PARAMETERS.e1IndependentLotCount * M4_ONE_FIFTH_TEST_PARAMETERS.e1EntitlementRecordsPerLot;
  assert.equal(plan.minimumCapFillRecordCount, capFillRecordCount);
  assert.deepEqual(plan.capFillShares.slice(0, capFillRecordCount), Array(capFillRecordCount).fill(1));
  assert.deepEqual(plan.capFillShares.slice(capFillRecordCount), [20, 4]);
  assert.equal(plan.capFillShares.length, capFillRecordCount + 2);

  const minimumOneShareLotSats = lotAmountSats(MINT_STAGE_UNIT_PRICES_SATS_PER_ZSAT[0], ATOMIC_PER_SHARE);
  assert.equal(minimumOneShareLotSats, 90_000n);
  assert.ok(minimumOneShareLotSats < MIN_LOT_PRICE_SATS);
  assert.equal(meetsMinimumBuyTotal(minimumOneShareLotSats, MIN_BUY_TOTAL_SATS), true);
  const listableLotAtomic = 2n * ATOMIC_PER_SHARE;
  assert.deepEqual(
    quoteCurrentPriceListingBurn({
      currentPrice: MINT_STAGE_UNIT_PRICES_SATS_PER_ZSAT[0],
      lots: [
        {
          valueAtomic: listableLotAtomic.toString(),
          unitPriceSats: MINT_STAGE_UNIT_PRICES_SATS_PER_ZSAT[0],
          priceSats: "180000",
        },
      ],
    }).buyerLotValuesAtomic,
    [listableLotAtomic.toString()],
  );

  const mintRequests = [
    ...Array.from({ length: schedule.scale.nodes }, () => plan.stakeSeedMintsPerNode).flat(),
    ...plan.minterSeedShares,
    ...plan.mainMintShares,
    ...plan.capFillShares,
  ];
  let soldShares = 0n;
  const crossedStageBoundaries = [];
  for (const requestedShares of mintRequests) {
    assert.ok(requestedShares > 0);
    assert.ok(requestedShares <= MAX_MINT_SHARES_PER_TX);
    const quote = getMintAtomicStageQuote(BigInt(requestedShares) * ATOMIC_PER_SHARE, soldShares * ATOMIC_PER_SHARE, {
      stage_shares: consensus.stageShares,
      stage_unit_prices: consensus.stageUnitPricesSatsPerZsat,
      max_shares: schedule.regtestParameters.totalSharesCap,
    });
    if (quote.crossingAtomic > 0n) {
      const boundaryShares = (soldShares / BigInt(consensus.stageShares) + 1n) * BigInt(consensus.stageShares);
      crossedStageBoundaries.push(boundaryShares);
    }
    soldShares += BigInt(requestedShares);
    assert.ok(soldShares <= BigInt(schedule.regtestParameters.totalSharesCap));
  }
  assert.equal(soldShares, BigInt(schedule.regtestParameters.totalSharesCap));
  assert.deepEqual(crossedStageBoundaries, [100n, 200n, 300n, 400n]);
  const totalM4MintTransactions = mintRequests.length + M4_ONE_FIFTH_TEST_PARAMETERS.postSelloutOverpayAttemptCount;
  assert.equal(totalM4MintTransactions, 101);
  assert.ok(totalM4MintTransactions * 2 < consensus.durationBlocks);
  assert.ok(totalM4MintTransactions * 2 < schedule.regtestParameters.endBlocks);

  for (let nodeIndex = 0; nodeIndex < plan.nodes; nodeIndex += 1) {
    const nodeSeedShares = plan.stakeSeedMintsPerNode;
    const stakeNoteAtomicValues = nodeSeedShares.map((shares) => BigInt(shares) * ATOMIC_PER_SHARE);
    const nodeInputNoteAtomic = stakeNoteAtomicValues.reduce((sum, value) => sum + value, 0n);
    const stakeChangeAtomic = nodeInputNoteAtomic - MIN_STAKE_ATOMIC;

    assert.equal(stakeNoteAtomicValues.length, 2, `node ${nodeIndex} STAKE uses two CLAIM notes`);
    assert.deepEqual(stakeNoteAtomicValues, [7n * ATOMIC_PER_SHARE, 7n * ATOMIC_PER_SHARE]);
    assert.ok(nodeInputNoteAtomic >= MIN_STAKE_ATOMIC, `node ${nodeIndex} meets minimum stake`);
    assert.equal(stakeChangeAtomic, 2_600_000_000_000n, `node ${nodeIndex} leaves stake change`);
    assert.ok(stakeChangeAtomic > 0n, `node ${nodeIndex} can create the UNSTAKE change note`);

    const unstakeRefundNoteAtomic = MIN_STAKE_ATOMIC;
    assert.ok(unstakeRefundNoteAtomic <= nodeInputNoteAtomic, `node ${nodeIndex} UNSTAKE refund is backed`);
    assert.equal(
      unstakeRefundNoteAtomic + stakeChangeAtomic,
      nodeInputNoteAtomic,
      `node ${nodeIndex} STAKE principal and change conserve note value`,
    );
  }

  const stakeChangeNoteAtomic = BigInt(plan.stakeChangeReserveShares) * ATOMIC_PER_SHARE;
  assert.ok(stakeChangeNoteAtomic >= ATOMIC_PER_SHARE, "the post-STAKE change note covers one-share LIST lot value");
  const tradeReserveMintCount = M4_ONE_FIFTH_TEST_PARAMETERS.tradeReserveMintCount;
  const tradeReserveNoteShares = plan.capFillShares
    .slice(0, tradeReserveMintCount)
    .reduce((sum, shares) => sum + BigInt(shares), 0n);
  const tradeReserveNoteAtomic = tradeReserveNoteShares * ATOMIC_PER_SHARE;
  // Round the required atomic lot value up so its quoted sats cannot fall below the minimum lot price.
  const minimumBootstrapLotAtomic =
    (BigInt(MIN_LOT_PRICE_SATS) * ATOMIC_PER_ZSAT + BigInt(MINT_STAGE_UNIT_PRICES_SATS_PER_ZSAT[0]) - 1n) /
    BigInt(MINT_STAGE_UNIT_PRICES_SATS_PER_ZSAT[0]);
  const smallBootstrapLotCount = PRICE_MIN_SALES_FOR_ADJUSTMENT - 1;
  const bootstrapLotAtomicValues = [
    tradeReserveNoteAtomic - BigInt(smallBootstrapLotCount) * minimumBootstrapLotAtomic,
    ...Array.from({ length: smallBootstrapLotCount }, () => minimumBootstrapLotAtomic),
  ];
  const bootstrapListingInputAtomic = bootstrapLotAtomicValues.reduce((sum, value) => sum + value, 0n);
  assert.equal(tradeReserveNoteShares, 4n, "four trade-reserve MINTs form a four-share CLAIM note");
  assert.ok(bootstrapListingInputAtomic <= tradeReserveNoteAtomic, "LIST lots fit in the trade-reserve note");
  assert.ok(
    bootstrapLotAtomicValues.every((value) => value > 0n && value <= tradeReserveNoteAtomic),
    "each lot consumed by BUY is backed by the listed note",
  );
  assert.equal(bootstrapListingInputAtomic, tradeReserveNoteAtomic, "bootstrap LIST accounts for the full source note");
  let boughtLotAtomic = 0n;
  for (const lotAtomic of bootstrapLotAtomicValues) {
    boughtLotAtomic += lotAtomic;
    assert.ok(boughtLotAtomic <= tradeReserveNoteAtomic, "cumulative BUY lots never exceed the listed note");
  }
  assert.equal(boughtLotAtomic, tradeReserveNoteAtomic, "BUY can consume exactly the value that LIST escrowed");

  const mainClaimGroups = [];
  for (let offset = 0; offset < plan.mainMintShares.length; offset += MAX_CLAIM_OWNERS) {
    const rows = plan.mainMintShares.slice(offset, offset + MAX_CLAIM_OWNERS);
    mainClaimGroups.push(rows.reduce((sum, shares) => sum + BigInt(shares), 0n));
  }
  assert.deepEqual(mainClaimGroups, [80n, 80n, 80n, 24n], "main MINT buyer records form four CLAIM notes");
  assert.deepEqual(
    Array.from(
      { length: 3 },
      (_, index) => plan.mainMintShares.slice(index * MAX_CLAIM_OWNERS, (index + 1) * MAX_CLAIM_OWNERS).length,
    ),
    [4, 4, 4],
    "buyer and referral CLAIM batches respect the four-owner proof limit",
  );
  assert.ok(mainClaimGroups[0] > 0n && mainClaimGroups[1] > 0n, "LIST and TRANSFER source notes have value");
  assert.equal(M4_ONE_FIFTH_TEST_PARAMETERS.legacyTransferCount, 91);
  assert.equal(mainClaimGroups[1], 80n, "the second CLAIM note funds the complete TRANSFER chain");
  const mainSellerNoteShares = mainClaimGroups[0];
  // Floor the first seller lot; the second lot receives any remainder so CANCEL conserves the note.
  const firstSellerLotShares = mainSellerNoteShares / 2n;
  const secondSellerLotShares = mainSellerNoteShares - firstSellerLotShares;
  assert.deepEqual([firstSellerLotShares, secondSellerLotShares], [40n, 40n]);
  assert.equal(
    firstSellerLotShares + secondSellerLotShares,
    mainSellerNoteShares,
    "two LIST lots and their CANCEL refund notes conserve the source CLAIM value",
  );
  assert.equal(firstSellerLotShares, 40n, "the first CANCEL refund note funds the second seller LIST");
  assert.equal(secondSellerLotShares, 40n, "the second CANCEL refund note preserves the other seller lot");
  const transferNoteAtomicValues = Array.from(
    { length: M4_ONE_FIFTH_TEST_PARAMETERS.legacyTransferCount },
    () => mainClaimGroups[1] * ATOMIC_PER_SHARE,
  );
  assert.equal(transferNoteAtomicValues.length, 91, "the full-note TRANSFER chain has 91 successor notes");
  assert.ok(
    transferNoteAtomicValues.every((value) => value === 80n * ATOMIC_PER_SHARE),
    "every TRANSFER spends and recreates the full 80-share note",
  );

  const capFillBuyerRecords = plan.capFillShares.map((shares, index) => ({
    id: `cap-fill-buyer-${index}`,
    shares,
    claimed: false,
  }));
  const tradeClaimedIds = new Set(capFillBuyerRecords.slice(0, tradeReserveMintCount).map((row) => row.id));
  const unclaimedCapFillRecords = capFillBuyerRecords.filter((row) => !tradeClaimedIds.has(row.id));
  const requiredE1RecordCount =
    M4_ONE_FIFTH_TEST_PARAMETERS.e1IndependentLotCount * M4_ONE_FIFTH_TEST_PARAMETERS.e1EntitlementRecordsPerLot;
  const selectedE1Rows = unclaimedCapFillRecords.slice(0, requiredE1RecordCount);
  const unclaimedE1Shares = selectedE1Rows.map((row) => row.shares);
  assert.equal(tradeClaimedIds.size, 4, "the trade reserve CLAIM consumes the first four buyer records");
  assert.equal(unclaimedCapFillRecords.length, 54, "54 cap-buyer records remain unclaimed after trade CLAIM");
  assert.equal(selectedE1Rows.length, 52, "52 cap-buyer records fund E1");
  assert.deepEqual(
    selectedE1Rows.map((row) => row.id),
    Array.from({ length: 52 }, (_, index) => `cap-fill-buyer-${index + 4}`),
  );
  assert.ok(unclaimedE1Shares.every((shares) => shares === MIN_MINT_SHARES_PER_TX));

  const finalMintedSharePosition = plan.totalSharesCap - 1;
  const finalMintStagePrice = unitPriceAtShare(finalMintedSharePosition, {
    stage_shares: consensus.stageShares,
    max_shares: plan.totalSharesCap,
    stage_unit_prices: consensus.stageUnitPricesSatsPerZsat,
  });
  const bootstrapPrice = nextTick(finalMintStagePrice);
  assert.equal(finalMintStagePrice, 14);
  assert.equal(bootstrapPrice, 15);
  let conservativeE1FloorPrice = bootstrapPrice;
  for (let tickIndex = 0; tickIndex < MAX_PRICE_DOWN_TICKS_PER_WINDOW + 1; tickIndex += 1) {
    conservativeE1FloorPrice = prevTick(conservativeE1FloorPrice);
  }
  assert.equal(conservativeE1FloorPrice, 8, "E1's seven downward ticks cannot fall below 8 sats/ZSAT");
  const e1LotAtomic = priceTestClaimAtomic({
    unitPriceSats: conservativeE1FloorPrice,
    minLotPriceSats: MIN_LOT_PRICE_SATS,
    lotShareBps: M4_ONE_FIFTH_TEST_PARAMETERS.e1LotShareBps,
    lotCount: 1,
  });
  const e1ReserveAtomic = priceTestClaimAtomic({
    unitPriceSats: conservativeE1FloorPrice,
    minLotPriceSats: MIN_LOT_PRICE_SATS,
    lotShareBps: M4_ONE_FIFTH_TEST_PARAMETERS.e1LotShareBps,
    lotCount: M4_ONE_FIFTH_TEST_PARAMETERS.e1IndependentLotCount,
  });
  const e1RecordCount =
    M4_ONE_FIFTH_TEST_PARAMETERS.e1IndependentLotCount * M4_ONE_FIFTH_TEST_PARAMETERS.e1EntitlementRecordsPerLot;
  const selectedE1Atomic = BigInt(e1RecordCount) * ATOMIC_PER_SHARE;
  const e1ClaimNoteAtomic = BigInt(M4_ONE_FIFTH_TEST_PARAMETERS.e1EntitlementRecordsPerLot) * ATOMIC_PER_SHARE;
  assert.equal(e1LotAtomic, 1_500_000_000_000n);
  assert.equal(e1ReserveAtomic, 39_000_000_000_000n);
  assert.ok(selectedE1Atomic >= e1ReserveAtomic, "unclaimed records fund all 26 independent E1 lots");
  assert.equal(e1ClaimNoteAtomic - e1LotAtomic, 300_000_000_000n, "each E1 LIST leaves change");
  const e1LotPriceSats = lotAmountSats(conservativeE1FloorPrice, e1LotAtomic);
  assert.ok(e1LotPriceSats >= MIN_LOT_PRICE_SATS, "E1 LIST lot meets the minimum lot price");
  assert.equal(meetsMinimumBuyTotal(e1LotPriceSats, MIN_BUY_TOTAL_SATS), true);
  const e1BuyOutputAtomic = quoteCurrentPriceListingBurn({
    currentPrice: conservativeE1FloorPrice,
    lots: [
      {
        valueAtomic: e1LotAtomic.toString(),
        unitPriceSats: conservativeE1FloorPrice,
        priceSats: e1LotPriceSats.toString(),
      },
    ],
  }).buyerLotValuesAtomic;
  assert.deepEqual(e1BuyOutputAtomic, [e1LotAtomic.toString()], "each E1 BUY note funds a later grace LIST");
  for (let lotIndex = 0; lotIndex < M4_ONE_FIFTH_TEST_PARAMETERS.e1IndependentLotCount; lotIndex += 1) {
    const recordStart = lotIndex * M4_ONE_FIFTH_TEST_PARAMETERS.e1EntitlementRecordsPerLot;
    const noteAtomic = unclaimedE1Shares
      .slice(recordStart, recordStart + M4_ONE_FIFTH_TEST_PARAMETERS.e1EntitlementRecordsPerLot)
      .reduce((sum, shares) => sum + BigInt(shares) * ATOMIC_PER_SHARE, 0n);
    assert.equal(noteAtomic, 2n * ATOMIC_PER_SHARE, `E1 CLAIM ${lotIndex + 1} note amount`);
    assert.ok(noteAtomic >= e1LotAtomic, `E1 CLAIM ${lotIndex + 1} covers its LIST lot`);
  }
  const e1RoundsIncludingRecovery = MAX_PRICE_DOWN_TICKS_PER_WINDOW + 2;
  const e1LotsConsumedByRounds = e1RoundsIncludingRecovery * M4_ONE_FIFTH_TEST_PARAMETERS.e1LotsPerRound;
  const e1GraceReserveCount = M4_ONE_FIFTH_TEST_PARAMETERS.e1IndependentLotCount - e1LotsConsumedByRounds;
  assert.equal(e1LotsConsumedByRounds, 24, "seven price rounds and one recovery round use 24 notes");
  assert.equal(e1GraceReserveCount, 2, "two reserve notes remain for referral-grace BUY coverage");
  assert.equal(e1GraceReserveCount, M4_ONE_FIFTH_TEST_PARAMETERS.e1ReferralGraceBuyCount);
  assert.equal(BigInt(e1BuyOutputAtomic[0]), e1LotAtomic, "each grace BUY output note funds its cross-node LIST");
  assert.ok(
    M4_ONE_FIFTH_TEST_PARAMETERS.e1EntitlementRecordsPerLot <= MAX_CLAIM_OWNERS,
    "each E1 CLAIM fits within the owner proof limit",
  );
  assert.ok(plan.nodes >= 2, "the cross-node BUY can select two distinct stake groups");
});

test("M4 plan rejects caps too small for stake, distinct-minter and trade coverage", () => {
  assert.throws(
    () =>
      deriveM4MintPlan({
        totalSharesCap: 100,
        nodes: 4,
        minters: 20,
        stageShares: 100,
        maxSharesPerTransaction: MAX_MINT_SHARES_PER_TX,
      }),
    {
      name: "RangeError",
      message: "M4 MINT cap cannot cover the planned seed and trade reserve",
    },
  );
});

test("M4 mint requests cross stage boundaries derived from the selected stage size", () => {
  const stageShares = 76;
  const plan = deriveM4MintPlan({
    totalSharesCap: 378,
    nodes: 4,
    minters: 20,
    stageShares,
    maxSharesPerTransaction: MAX_MINT_SHARES_PER_TX,
  });
  const mintRequests = [
    ...Array.from({ length: plan.nodes }, () => plan.stakeSeedMintsPerNode).flat(),
    ...plan.minterSeedShares,
    ...plan.mainMintShares,
    ...plan.capFillShares,
  ];
  let soldShares = 0n;
  const crossedStageBoundaries = [];
  const exactStageBoundaries = [];
  for (const requestedShares of mintRequests) {
    const quote = getMintAtomicStageQuote(BigInt(requestedShares) * ATOMIC_PER_SHARE, soldShares * ATOMIC_PER_SHARE, {
      stage_shares: stageShares,
      stage_unit_prices: MINT_STAGE_UNIT_PRICES_SATS_PER_ZSAT,
      max_shares: plan.totalSharesCap,
    });
    if (quote.crossingAtomic > 0n) {
      const boundaryShares = (soldShares / BigInt(stageShares) + 1n) * BigInt(stageShares);
      crossedStageBoundaries.push(boundaryShares);
    }
    soldShares += BigInt(requestedShares);
    if (soldShares % BigInt(stageShares) === 0n && soldShares < BigInt(plan.totalSharesCap)) {
      exactStageBoundaries.push(soldShares);
    }
  }

  assert.deepEqual(crossedStageBoundaries, [152n, 228n]);
  assert.deepEqual(exactStageBoundaries, [76n, 304n]);
});

import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_MINT_STAGE_UNIT_PRICES,
  unitPriceAtShare,
  quoteMintPayment,
  affordableMintShares,
  allocateMintPayment,
  quoteMintAtomicPayment,
  quoteMintAtomicPaymentAtNextStage,
  getMintAtomicStageQuote,
  getMintStageView,
} from "../src/mint-pricing.mjs";
import {
  ATOMIC_PER_SHARE,
  MAX_MINT_SHARES_PER_TX,
  MINT_STAGE_SHARES,
  MINT_TOTAL_SHARES,
  NETWORK_MINT_PARAMETERS,
} from "../../packages/zsat-core/src/params/consensus.mjs";

const config = {
  stage_shares: NETWORK_MINT_PARAMETERS.regtest.stageShares,
  max_shares: MINT_TOTAL_SHARES,
  stage_unit_prices: DEFAULT_MINT_STAGE_UNIT_PRICES,
};

test("mint price exports require explicit stage size and total supply", () => {
  const missingMintParameters = "mint.stage_shares and mint.max_shares must be explicitly provided";
  assert.throws(() => getMintStageView(0), { name: "TypeError", message: missingMintParameters });
  assert.throws(() => quoteMintPayment(1, 0, { stage_shares: MINT_STAGE_SHARES }), {
    name: "TypeError",
    message: missingMintParameters,
  });
});

test("21-stage schedule prices each 9,000-ZSAT share at its canonical stage price", () => {
  const lastShareInFirstStage = MINT_STAGE_SHARES - 1;
  assert.equal(unitPriceAtShare(lastShareInFirstStage, config), 10);
  assert.equal(unitPriceAtShare(MINT_STAGE_SHARES, config), 11);
  assert.equal(quoteMintPayment(1, lastShareInFirstStage, config), 90_000n);
  assert.equal(quoteMintPayment(1, MINT_STAGE_SHARES, config), 99_000n);
});

test("mint crossing the first stage boundary prices each share in its own stage", () => {
  const sharesBeforeBoundary = MINT_STAGE_SHARES - 10;
  assert.equal(quoteMintPayment(MAX_MINT_SHARES_PER_TX, sharesBeforeBoundary, config), 10n * 90_000n + 10n * 99_000n);
});

test("underpayment fills only affordable shares in deterministic stage order", () => {
  const sharesBeforeBoundary = MINT_STAGE_SHARES - 10;
  assert.equal(affordableMintShares(2_100_000n, MAX_MINT_SHARES_PER_TX, sharesBeforeBoundary, config), 20);
  assert.equal(affordableMintShares(1_800_000n, MAX_MINT_SHARES_PER_TX, sharesBeforeBoundary, config), 19);
  assert.equal(quoteMintPayment(18, sharesBeforeBoundary, config), 1_692_000n);
});

test("last schedule segment remains price 40 and full issuance totals 427,500,000 sats", () => {
  assert.equal(unitPriceAtShare(MINT_TOTAL_SHARES - 1, config), 40);
  assert.equal(quoteMintPayment(MINT_TOTAL_SHARES, 0, config), 427_500_000n);
});

test("quotes crossing multiple stages use each canonical stage price", () => {
  const initialSoldShares = MINT_STAGE_SHARES - 10;
  const requestedShares = MINT_TOTAL_SHARES - initialSoldShares;
  assert.equal(quoteMintPayment(requestedShares, initialSoldShares, config), 419_400_000n);
});

test("affordability and quote validation reject the same noncanonical stage table", () => {
  const invalidConfig = { ...config, stage_unit_prices: [10, 11] };
  assert.throws(() => quoteMintPayment(1, 0, invalidConfig), /stage schedule/);
  assert.throws(() => affordableMintShares(10_000n, 1, 0, invalidConfig), /stage schedule/);
});

test("network stage size controls stage boundaries and total supply", () => {
  const signetConfig = {
    ...config,
    stage_shares: NETWORK_MINT_PARAMETERS.signet.stageShares,
    max_shares: NETWORK_MINT_PARAMETERS.signet.totalShares,
  };
  assert.equal(unitPriceAtShare(1, signetConfig), 10);
  assert.equal(unitPriceAtShare(2, signetConfig), 11);
  assert.equal(quoteMintPayment(10, 0, signetConfig), 1_080_000n);
  assert.equal(quoteMintAtomicPayment(ATOMIC_PER_SHARE, 42n * ATOMIC_PER_SHARE, signetConfig), 0n);
});

test("fractional mint allocation carries atomic units across stage boundaries and never exceeds supply", () => {
  const firstStageEnd = BigInt(MINT_STAGE_SHARES) * ATOMIC_PER_SHARE;
  const oneAtomicPrice = allocateMintPayment(1n, ATOMIC_PER_SHARE, firstStageEnd, config);
  assert.equal(oneAtomicPrice.allocatedAtomic, 9_090_909n);
  assert.equal(oneAtomicPrice.chargedSats, 1n);
  assert.equal(oneAtomicPrice.overpaymentSats, 0n);
  assert.equal(oneAtomicPrice.mintSoldAtomic, firstStageEnd + 9_090_909n);

  const soldNearCap = BigInt(MINT_TOTAL_SHARES) * ATOMIC_PER_SHARE - 1n;
  const soldOut = allocateMintPayment(3n, ATOMIC_PER_SHARE, soldNearCap, config);
  assert.equal(soldOut.allocatedAtomic, 1n);
  assert.equal(soldOut.chargedSats, 1n);
  assert.equal(soldOut.overpaymentSats, 2n);
  assert.equal(soldOut.mintSoldAtomic, BigInt(MINT_TOTAL_SHARES) * ATOMIC_PER_SHARE);
  assert.ok(soldOut.mintSoldAtomic <= BigInt(MINT_TOTAL_SHARES) * ATOMIC_PER_SHARE);
  assert.equal(quoteMintAtomicPayment(20n * ATOMIC_PER_SHARE, soldNearCap, config), 1n);
});

test("sequential capped MINT payments cross two stage boundaries exactly", () => {
  const requestedShares = BigInt(MAX_MINT_SHARES_PER_TX);
  const requestAtomic = requestedShares * ATOMIC_PER_SHARE;
  const stagesToAllocate = 10n;
  const requestedStageShares = BigInt(MINT_STAGE_SHARES) * stagesToAllocate;
  const transactionCount = Number(requestedStageShares / requestedShares);
  let mintSoldAtomic = BigInt(MINT_STAGE_SHARES - 1) * ATOMIC_PER_SHARE;
  let allocatedTotalAtomic = 0n;
  for (let transactionIndex = 0; transactionIndex < transactionCount; transactionIndex += 1) {
    const paymentSats = quoteMintAtomicPayment(requestAtomic, mintSoldAtomic, config);
    const allocation = allocateMintPayment(paymentSats, requestAtomic, mintSoldAtomic, config);
    assert.equal(allocation.allocatedAtomic, requestAtomic);
    assert.equal(allocation.overpaymentSats, 0n);
    allocatedTotalAtomic += allocation.allocatedAtomic;
    mintSoldAtomic = allocation.mintSoldAtomic;
  }
  const soldBeforeNextStage = requestedStageShares + BigInt(MINT_STAGE_SHARES - 1);
  assert.equal(mintSoldAtomic, soldBeforeNextStage * ATOMIC_PER_SHARE);
  const secondBoundaryPayment = quoteMintAtomicPayment(requestAtomic, mintSoldAtomic, config);
  const secondBoundary = allocateMintPayment(secondBoundaryPayment, requestAtomic, mintSoldAtomic, config);
  assert.equal(secondBoundary.allocatedAtomic, requestAtomic);
  assert.equal(secondBoundary.overpaymentSats, 0n);
  assert.equal(secondBoundary.mintSoldAtomic, (soldBeforeNextStage + requestedShares) * ATOMIC_PER_SHARE);
  assert.equal(allocatedTotalAtomic, requestedStageShares * ATOMIC_PER_SHARE);
  assert.ok(secondBoundary.mintSoldAtomic <= BigInt(MINT_TOTAL_SHARES) * ATOMIC_PER_SHARE);
});

test("seeded mint sequences conserve every payment and never exceed issuance", () => {
  const seed = 0x08a3n;
  let randomState = seed;
  const nextRandom = (maximum) => {
    randomState = (randomState * 6364136223846793005n + 1442695040888963407n) & 0xffffffffffffffffn;
    return randomState % maximum;
  };
  const maximumAtomic = BigInt(MINT_TOTAL_SHARES) * ATOMIC_PER_SHARE;
  for (let sequence = 0; sequence < 100; sequence += 1) {
    let mintSoldAtomic = maximumAtomic - BigInt(1 + Number(nextRandom(40n))) * ATOMIC_PER_SHARE;
    const initialMintSoldAtomic = mintSoldAtomic;
    let allocatedTotalAtomic = 0n;
    const transactions = Array.from({ length: 100 }, (_, transactionIndex) => ({
      orderKey: nextRandom(1_000_000n),
      requestedAtomic: BigInt(1 + Number(nextRandom(20n))) * ATOMIC_PER_SHARE,
      paymentSats: nextRandom(3_000_001n),
      transactionIndex,
    })).sort((left, right) => (left.orderKey < right.orderKey ? -1 : left.orderKey > right.orderKey ? 1 : 0));
    for (const { requestedAtomic, paymentSats, transactionIndex } of transactions) {
      const allocation = allocateMintPayment(paymentSats, requestedAtomic, mintSoldAtomic, config);
      assert.equal(
        allocation.mintSoldAtomic,
        mintSoldAtomic + allocation.allocatedAtomic,
        `seed ${seed}, sequence ${sequence}, tx ${transactionIndex}`,
      );
      assert.equal(
        allocation.chargedSats + allocation.overpaymentSats,
        paymentSats,
        `seed ${seed}, sequence ${sequence}, tx ${transactionIndex}`,
      );
      allocatedTotalAtomic += allocation.allocatedAtomic;
      mintSoldAtomic = allocation.mintSoldAtomic;
      assert.ok(mintSoldAtomic <= maximumAtomic, `seed ${seed}, sequence ${sequence}, tx ${transactionIndex}`);
    }
    assert.equal(allocatedTotalAtomic, mintSoldAtomic - initialMintSoldAtomic);
    assert.equal(mintSoldAtomic, maximumAtomic, `seed ${seed}, sequence ${sequence} must reach sellout`);
  }
});

test("next-stage mint quote uses the shared stage traversal", () => {
  assert.equal(quoteMintAtomicPaymentAtNextStage(2n * ATOMIC_PER_SHARE, 99n * ATOMIC_PER_SHARE, config), 198_000n);
  assert.equal(quoteMintAtomicPaymentAtNextStage(2n * ATOMIC_PER_SHARE, 100n * ATOMIC_PER_SHARE, config), 198_000n);
  assert.deepEqual(getMintAtomicStageQuote(2n * ATOMIC_PER_SHARE, 99n * ATOMIC_PER_SHARE, config), {
    currentPaymentSats: 189_000n,
    nextStagePaymentSats: 198_000n,
    crossingAtomic: ATOMIC_PER_SHARE,
  });
});

import {
  CONSENSUS_MINT_ECONOMICS,
  ZSAT_PER_SHARE,
  ATOMIC_PER_SHARE,
  ATOMIC_PER_ZSAT,
  MAX_MINT_SHARES_PER_TX,
} from "../params/consensus.mjs";

export const DEFAULT_MINT_STAGE_UNIT_PRICES = CONSENSUS_MINT_ECONOMICS.stageUnitPricesSatsPerZsat;

function forEachMintStageTranche(requestedAtomic, cursorAtomic, maximumAtomic, prices, stageShares, visit) {
  const stageAtomic = BigInt(stageShares) * ATOMIC_PER_SHARE;
  let remainingAtomic = requestedAtomic;
  let positionAtomic = cursorAtomic;
  while (remainingAtomic > 0n && positionAtomic < maximumAtomic) {
    // bigint-division: floor selects the stage containing the current atomic-unit position.
    const stageIndex = positionAtomic / stageAtomic;
    const boundedIndex = stageIndex < BigInt(prices.length) ? stageIndex : BigInt(prices.length - 1);
    const stageEnd = (stageIndex + 1n) * stageAtomic;
    const stageRemaining = (stageEnd < maximumAtomic ? stageEnd : maximumAtomic) - positionAtomic;
    const trancheAtomic = remainingAtomic < stageRemaining ? remainingAtomic : stageRemaining;
    const acceptedAtomic = visit(trancheAtomic, BigInt(prices[Number(boundedIndex)]));
    if (acceptedAtomic === false) break;
    positionAtomic += acceptedAtomic;
    remainingAtomic -= acceptedAtomic;
  }
  return { positionAtomic, remainingAtomic };
}

export function allocateMintPayment(paymentSats, requestedAtomic, mintSoldAtomic, mintConfig) {
  const prices = stagePricesFor(mintConfig);
  let remainingSats = BigInt(paymentSats);
  const requestedAmountAtomic = BigInt(requestedAtomic);
  let cursorAtomic = BigInt(mintSoldAtomic);
  const maximumAtomic = BigInt(mintNetworkValues(mintConfig).totalShares) * ATOMIC_PER_SHARE;
  const maximumRequestAtomic = BigInt(MAX_MINT_SHARES_PER_TX) * ATOMIC_PER_SHARE;
  if (
    remainingSats < 0n ||
    requestedAmountAtomic < 0n ||
    requestedAmountAtomic > maximumRequestAtomic ||
    cursorAtomic < 0n ||
    cursorAtomic > maximumAtomic
  ) {
    throw new RangeError("mint payment, request, or sold amount is outside consensus bounds");
  }
  let allocatedAtomic = 0n;
  let chargedSats = 0n;
  const traversal = forEachMintStageTranche(
    requestedAmountAtomic,
    cursorAtomic,
    maximumAtomic,
    prices,
    mintNetworkValues(mintConfig).stageShares,
    (stageRemainingAtomic, priceSatsPerZsat) => {
      // Floor affordability so allocation never exceeds the sats available at this stage price.
      // bigint-division: floor affordable atomic units to avoid allocating beyond payment.
      const affordableAtomic = (remainingSats * ATOMIC_PER_ZSAT) / priceSatsPerZsat;
      const trancheAtomic = stageRemainingAtomic < affordableAtomic ? stageRemainingAtomic : affordableAtomic;
      if (trancheAtomic === 0n) return false;
      // Ceiling charge so every allocated atomic unit is fully paid.
      // bigint-division: ceiling charge ensures the buyer pays for every allocated atomic unit.
      const trancheCost = (trancheAtomic * priceSatsPerZsat + ATOMIC_PER_ZSAT - 1n) / ATOMIC_PER_ZSAT;
      allocatedAtomic += trancheAtomic;
      chargedSats += trancheCost;
      remainingSats -= trancheCost;
      return trancheAtomic;
    },
  );
  cursorAtomic = traversal.positionAtomic;
  return Object.freeze({
    allocatedAtomic,
    chargedSats,
    overpaymentSats: BigInt(paymentSats) - chargedSats,
    mintSoldAtomic: cursorAtomic,
  });
}

export function quoteMintAtomicPayment(requestedAtomic, mintSoldAtomic, mintConfig) {
  const prices = stagePricesFor(mintConfig);
  let remainingAtomic = BigInt(requestedAtomic);
  let cursorAtomic = BigInt(mintSoldAtomic);
  const maximumAtomic = BigInt(mintNetworkValues(mintConfig).totalShares) * ATOMIC_PER_SHARE;
  let sats = 0n;
  const maximumRequestAtomic = BigInt(MAX_MINT_SHARES_PER_TX) * ATOMIC_PER_SHARE;
  if (
    remainingAtomic < 0n ||
    remainingAtomic > maximumRequestAtomic ||
    cursorAtomic < 0n ||
    cursorAtomic > maximumAtomic
  ) {
    throw new RangeError("mint amount or sold position is outside consensus bounds");
  }
  forEachMintStageTranche(
    remainingAtomic,
    cursorAtomic,
    maximumAtomic,
    prices,
    mintNetworkValues(mintConfig).stageShares,
    (trancheAtomic, price) => {
      // Ceiling each tranche separately prevents undercharging at fractional atomic boundaries.
      sats += (trancheAtomic * price + ATOMIC_PER_ZSAT - 1n) / ATOMIC_PER_ZSAT;
      return trancheAtomic;
    },
  );
  return sats;
}

export function quoteMintAtomicPaymentAtNextStage(requestedAtomic, mintSoldAtomic, mintConfig) {
  const networkValues = mintNetworkValues(mintConfig);
  const stageAtomic = BigInt(networkValues.stageShares) * ATOMIC_PER_SHARE;
  const soldAtomic = BigInt(mintSoldAtomic);
  const maximumAtomic = BigInt(networkValues.totalShares) * ATOMIC_PER_SHARE;
  // bigint-division: floor to the stage containing the sold position.
  const stageEnd = (soldAtomic / stageAtomic + 1n) * stageAtomic;
  const remainingInStage = stageEnd - soldAtomic;
  const requestedAmountAtomic = BigInt(requestedAtomic);
  if (requestedAmountAtomic <= remainingInStage || stageEnd >= maximumAtomic) {
    return quoteMintAtomicPayment(requestedAmountAtomic, soldAtomic, mintConfig);
  }
  const nextStagePosition = stageEnd;
  return quoteMintAtomicPayment(requestedAmountAtomic, nextStagePosition, mintConfig);
}

export function getMintAtomicStageQuote(requestedAtomic, mintSoldAtomic, mintConfig) {
  const requestedAmountAtomic = BigInt(requestedAtomic);
  const soldAtomic = BigInt(mintSoldAtomic);
  const networkValues = mintNetworkValues(mintConfig);
  const stageAtomic = BigInt(networkValues.stageShares) * ATOMIC_PER_SHARE;
  const maximumAtomic = BigInt(networkValues.totalShares) * ATOMIC_PER_SHARE;
  // bigint-division: floor to the stage containing the sold position.
  const stageEnd = (soldAtomic / stageAtomic + 1n) * stageAtomic;
  const allocatableAtomic =
    requestedAmountAtomic < maximumAtomic - soldAtomic ? requestedAmountAtomic : maximumAtomic - soldAtomic;
  const crossingAtomic =
    stageEnd < maximumAtomic && allocatableAtomic > stageEnd - soldAtomic
      ? allocatableAtomic - (stageEnd - soldAtomic)
      : 0n;
  return Object.freeze({
    currentPaymentSats: quoteMintAtomicPayment(requestedAmountAtomic, soldAtomic, mintConfig),
    nextStagePaymentSats: quoteMintAtomicPaymentAtNextStage(requestedAmountAtomic, soldAtomic, mintConfig),
    crossingAtomic,
  });
}

function mintNetworkValues(mintConfig) {
  const stageShares = mintConfig?.stage_shares;
  const totalShares = mintConfig?.max_shares;
  if (!Number.isSafeInteger(stageShares) || stageShares < 1 || !Number.isSafeInteger(totalShares) || totalShares < 1) {
    throw new TypeError("mint.stage_shares and mint.max_shares must be explicitly provided");
  }
  return {
    stageShares,
    totalShares,
  };
}

function stagePricesFor(mintConfig) {
  const prices = mintConfig?.stage_unit_prices ?? DEFAULT_MINT_STAGE_UNIT_PRICES;
  if (
    !Array.isArray(prices) ||
    prices.length !== DEFAULT_MINT_STAGE_UNIT_PRICES.length ||
    prices.some((price, index) => !Number.isSafeInteger(price) || price !== DEFAULT_MINT_STAGE_UNIT_PRICES[index])
  ) {
    throw new TypeError("mint stage schedule does not match consensus parameters");
  }
  const stageShares = mintNetworkValues(mintConfig).stageShares;
  if (!Number.isSafeInteger(stageShares) || stageShares < 1) throw new TypeError("mint.stage_shares is invalid");
  return prices;
}

export function unitPriceAtShare(soldShares, mintConfig) {
  const stageSize = mintNetworkValues(mintConfig).stageShares;
  const prices = stagePricesFor(mintConfig);
  if (!Number.isSafeInteger(soldShares) || soldShares < 0)
    throw new RangeError("soldShares must be a nonnegative integer");
  const stageIndex = BigInt(soldShares) / BigInt(stageSize);
  const lastStageIndex = BigInt(prices.length - 1);
  return prices[Number(stageIndex < lastStageIndex ? stageIndex : lastStageIndex)];
}

export function quoteMintPayment(shares, soldShares, mintConfig) {
  if (!Number.isSafeInteger(shares) || shares < 0 || !Number.isSafeInteger(soldShares) || soldShares < 0)
    throw new RangeError("shares and soldShares must be nonnegative integers");
  const stageSize = mintNetworkValues(mintConfig).stageShares;
  const prices = stagePricesFor(mintConfig);
  let remaining = BigInt(shares);
  let cursor = BigInt(soldShares);
  const stageSizeBigInt = BigInt(stageSize);
  const lastStageIndex = BigInt(prices.length - 1);
  let sats = 0n;
  while (remaining > 0n) {
    const stageIndex = cursor / stageSizeBigInt;
    const cappedStageIndex = stageIndex < lastStageIndex ? stageIndex : lastStageIndex;
    const stageRemaining =
      cappedStageIndex === lastStageIndex ? remaining : stageSizeBigInt - (cursor % stageSizeBigInt);
    const count = remaining < stageRemaining ? remaining : stageRemaining;
    sats += count * BigInt(prices[Number(cappedStageIndex)]) * ZSAT_PER_SHARE;
    cursor += count;
    remaining -= count;
  }
  return sats;
}

export function affordableMintShares(paymentSats, requestedShares, soldShares, mintConfig) {
  stagePricesFor(mintConfig);
  if (BigInt(paymentSats) < 0n) throw new RangeError("paymentSats must be nonnegative");
  if (
    !Number.isSafeInteger(requestedShares) ||
    requestedShares < 0 ||
    !Number.isSafeInteger(soldShares) ||
    soldShares < 0
  ) {
    throw new RangeError("requestedShares and soldShares must be nonnegative integers");
  }
  let available = BigInt(paymentSats);
  let shares = 0n;
  const requestedSharesBigInt = BigInt(requestedShares);
  while (shares < requestedSharesBigInt) {
    const sharePosition = Number(BigInt(soldShares) + shares);
    const cost = BigInt(unitPriceAtShare(sharePosition, mintConfig)) * ZSAT_PER_SHARE;
    if (available < cost) break;
    available -= cost;
    shares += 1n;
  }
  return Number(shares);
}

export function getMintStageView(soldShares, mintConfig) {
  const stageSize = mintNetworkValues(mintConfig).stageShares;
  const prices = stagePricesFor(mintConfig);
  if (!Number.isSafeInteger(soldShares) || soldShares < 0)
    throw new RangeError("soldShares must be a nonnegative integer");
  const stageIndexBigInt = BigInt(soldShares) / BigInt(stageSize);
  const lastStageIndex = BigInt(prices.length - 1);
  const currentStageIndex = Number(stageIndexBigInt < lastStageIndex ? stageIndexBigInt : lastStageIndex);
  const soldInCurrentStage =
    currentStageIndex === prices.length - 1 ? soldShares - currentStageIndex * stageSize : soldShares % stageSize;
  return Object.freeze({
    stages: Object.freeze(
      prices.map((priceSatsPerZsat, index) => {
        const priceSatsPerShareBigInt = BigInt(priceSatsPerZsat) * ZSAT_PER_SHARE;
        // The published stage schedule is bounded far below Number.MAX_SAFE_INTEGER.
        if (priceSatsPerShareBigInt > BigInt(Number.MAX_SAFE_INTEGER)) {
          throw new RangeError("priceSatsPerShare exceeds the safe integer range");
        }
        return Object.freeze({
          stage: index + 1,
          priceSatsPerZsat,
          priceSatsPerShare: Number(priceSatsPerShareBigInt),
        });
      }),
    ),
    currentStage: currentStageIndex + 1,
    soldInCurrentStage,
    totalSold: soldShares,
  });
}

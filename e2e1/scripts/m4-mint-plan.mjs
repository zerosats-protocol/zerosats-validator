import {
  ATOMIC_PER_SHARE,
  MAX_MINT_SHARES_PER_TX,
  MIN_MINT_SHARES_PER_TX,
  MIN_STAKE_ATOMIC,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { M4_ONE_FIFTH_TEST_PARAMETERS } from "./m4-one-fifth-test-parameters.mjs";

const STAKE_CLAIM_NOTES_PER_NODE = M4_ONE_FIFTH_TEST_PARAMETERS.stakeInputNoteCount;
const STAKE_CHANGE_RESERVE_SHARES = 2n;
export function deriveM4MintPlan({
  totalSharesCap,
  nodes,
  minters,
  stageShares,
  maxSharesPerTransaction = MAX_MINT_SHARES_PER_TX,
  mainMintTransactionCount = undefined,
}) {
  assertPositiveSafeInteger(totalSharesCap, "totalSharesCap");
  assertPositiveSafeInteger(nodes, "nodes");
  assertPositiveSafeInteger(minters, "minters");
  assertPositiveSafeInteger(stageShares, "stageShares");
  assertPositiveSafeInteger(maxSharesPerTransaction, "maxSharesPerTransaction");
  if (minters < 7) throw new RangeError("M4 MINT plan needs a seed minter for the referral scenario");
  if (mainMintTransactionCount !== undefined) {
    assertPositiveSafeInteger(mainMintTransactionCount, "mainMintTransactionCount");
  }

  const totalSharesCapBigInt = BigInt(totalSharesCap);
  const maxSharesPerTransactionBigInt = BigInt(maxSharesPerTransaction);
  const stageSharesBigInt = BigInt(stageShares);
  const minimumStakeSharesBigInt = ceilDividePositive(MIN_STAKE_ATOMIC, ATOMIC_PER_SHARE);
  // Reserve two shares for positive change; two equal MINTs become the two notes consumed by STAKE.
  const stakeSharesPerNodeBigInt = minimumStakeSharesBigInt + STAKE_CHANGE_RESERVE_SHARES;
  const stakeSeedMintsPerNode = splitAcrossMints(stakeSharesPerNodeBigInt, STAKE_CLAIM_NOTES_PER_NODE);
  const stakeSeedShares = stakeSharesPerNodeBigInt * BigInt(nodes);
  const minterSeedShares = Array(minters).fill(MIN_MINT_SHARES_PER_TX);
  const minterSeedTotalShares = BigInt(minterSeedShares.length) * BigInt(MIN_MINT_SHARES_PER_TX);
  const tradeReserveShares = BigInt(M4_ONE_FIFTH_TEST_PARAMETERS.tradeReserveMintCount) * maxSharesPerTransactionBigInt;
  const mainMintCapacity = totalSharesCapBigInt - stakeSeedShares - minterSeedTotalShares - tradeReserveShares;
  if (mainMintCapacity <= 0n) {
    throw new RangeError("M4 MINT cap cannot cover the planned seed and trade reserve");
  }

  const seedSoldShares = stakeSeedShares + minterSeedTotalShares;
  const mainMintShares =
    mainMintTransactionCount === undefined
      ? splitIntoMaximumMints(
          mainMintCapacity,
          maxSharesPerTransactionBigInt,
          seedSoldShares,
          stageSharesBigInt,
          totalSharesCapBigInt,
        )
      : splitIntoMaximumMints(
          minBigInt(mainMintCapacity, BigInt(mainMintTransactionCount) * maxSharesPerTransactionBigInt),
          maxSharesPerTransactionBigInt,
          seedSoldShares,
          stageSharesBigInt,
          totalSharesCapBigInt,
        );
  const mainMintTotalShares = sumShareCounts(mainMintShares);
  const capFillTotalShares = totalSharesCapBigInt - seedSoldShares - mainMintTotalShares;
  const minimumCapFillRecordCount =
    M4_ONE_FIFTH_TEST_PARAMETERS.tradeReserveMintCount +
    M4_ONE_FIFTH_TEST_PARAMETERS.e1IndependentLotCount * M4_ONE_FIFTH_TEST_PARAMETERS.e1EntitlementRecordsPerLot;
  const capFillRecordShares = BigInt(minimumCapFillRecordCount) * BigInt(MIN_MINT_SHARES_PER_TX);
  if (capFillTotalShares < capFillRecordShares) {
    throw new RangeError("M4 MINT cap cannot cover the trade and E1 entitlement records");
  }
  const capFillShares = Array(minimumCapFillRecordCount).fill(MIN_MINT_SHARES_PER_TX);
  const remainingCapFillShares = capFillTotalShares - capFillRecordShares;
  if (remainingCapFillShares > 0n) {
    capFillShares.push(
      ...splitIntoMaximumMints(
        remainingCapFillShares,
        maxSharesPerTransactionBigInt,
        seedSoldShares + mainMintTotalShares + capFillRecordShares,
        stageSharesBigInt,
        totalSharesCapBigInt,
      ),
    );
  }

  return Object.freeze({
    nodes,
    minters,
    totalSharesCap,
    stageShares,
    minimumStakeAtomic: MIN_STAKE_ATOMIC.toString(),
    minimumStakeShares: toSafeShareCount(minimumStakeSharesBigInt),
    stakeChangeReserveShares: toSafeShareCount(STAKE_CHANGE_RESERVE_SHARES),
    minSharesPerTransaction: MIN_MINT_SHARES_PER_TX,
    maxSharesPerTransaction,
    stakeSharesPerNode: toSafeShareCount(stakeSharesPerNodeBigInt),
    stakeSeedMintsPerNode: Object.freeze(stakeSeedMintsPerNode),
    minterSeedShares: Object.freeze(minterSeedShares),
    mainMintShares: Object.freeze(mainMintShares),
    capFillShares: Object.freeze(capFillShares),
    minimumCapFillRecordCount,
  });
}

function splitIntoMaximumMints(
  totalShares,
  maximumSharesPerTransaction,
  initialSoldShares,
  stageShares,
  totalSharesCap,
) {
  const shares = [];
  let remainingShares = totalShares;
  let soldShares = initialSoldShares;
  while (remainingShares > 0n) {
    let requestedShares = minBigInt(remainingShares, maximumSharesPerTransaction);
    const nextStageBoundary = (soldShares / stageShares + 1n) * stageShares;
    if (
      requestedShares > 1n &&
      soldShares + requestedShares === nextStageBoundary &&
      nextStageBoundary < totalSharesCap &&
      remainingShares > requestedShares
    ) {
      requestedShares -= 1n;
    }
    shares.push(toSafeShareCount(requestedShares));
    soldShares += requestedShares;
    remainingShares -= requestedShares;
  }
  return shares;
}

function splitAcrossMints(totalShares, mintCount) {
  const mintCountBigInt = BigInt(mintCount);
  // Round down each base allocation; distribute the remainder as one share so totals stay exact.
  const baseShares = totalShares / mintCountBigInt;
  const extraShares = totalShares % mintCountBigInt;
  return Array.from({ length: mintCount }, (_, index) =>
    toSafeShareCount(baseShares + (BigInt(index) < extraShares ? 1n : 0n)),
  );
}

function assertPositiveSafeInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
}

function sumShareCounts(values) {
  return values.reduce((total, value) => total + BigInt(value), 0n);
}

function toSafeShareCount(value) {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError("planned MINT share count is outside the safe wallet range");
  }
  // The wallet MINT API accepts safe integer share counts; planning math remains BigInt up to this boundary.
  return Number(value);
}

function minBigInt(left, right) {
  return left < right ? left : right;
}

function ceilDividePositive(dividend, divisor) {
  // Round up so the share amount always covers the full consensus minimum stake.
  return (dividend + divisor - 1n) / divisor;
}

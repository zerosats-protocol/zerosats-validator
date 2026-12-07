import { MINT_DURATION_BLOCKS, MINT_TOTAL_SHARES } from "../params/consensus.mjs";
import { verifyMintTransactionInternal } from "../rules/mint-verifier-implementation.mjs";

export function verifyMintTransactionForTesting(options, testConfiguration) {
  const maxShares = Number(testConfiguration?.mint?.maxShares);
  const lockDurationBlocks = Number(testConfiguration?.mint?.lockDurationBlocks);
  if (!Number.isSafeInteger(maxShares) || maxShares < 1 || maxShares > MINT_TOTAL_SHARES)
    throw new RangeError("test mint maxShares is outside the validated test configuration range");
  if (!Number.isSafeInteger(lockDurationBlocks) || lockDurationBlocks < 1 || lockDurationBlocks > MINT_DURATION_BLOCKS)
    throw new RangeError("test mint lock duration is outside the validated test configuration range");
  if (
    Number(options?.config?.mint?.max_shares) !== maxShares ||
    Number(options?.config?.mint?.lock_duration_blocks) !== lockDurationBlocks
  )
    throw new TypeError("test mint configuration does not match config.mint values");
  return verifyMintTransactionInternal(options, testConfiguration.mint);
}

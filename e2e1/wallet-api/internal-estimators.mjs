// Internal regtest fee estimation helpers. They intentionally expose only vsize;
// protocol callers cannot obtain a provisional PSBT from these helpers.
import { buildDigest, buildStake, buildTransfer } from "./index.mjs";

export async function estimateStakeVsize(args) {
  return (await buildStake(args)).estimatedVsize;
}

export function estimateDigestVsize(args) {
  return buildDigest(args).estimatedVsize;
}

export async function estimateTransferVsize(args) {
  return (await buildTransfer(args)).estimatedVsize;
}

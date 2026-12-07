import { isRetryableFollowingError } from "./retryable-errors.mjs";

export async function runFollowingPollTick({ followerSync, digestPoll, onChainRetry, onChainFatal, onDigestError }) {
  try {
    await followerSync();
  } catch (error) {
    if (isRetryableFollowingError(error)) {
      onChainRetry(error);
      return "chain-retry";
    }
    onChainFatal(error);
    return "chain-fatal";
  }

  try {
    await digestPoll();
  } catch (error) {
    onDigestError(error);
  }
  return "synced";
}

export function exitAfterFatalFollowingError(error, { clearPoll, closeServer, exit = process.exit, log }) {
  const errorCode = typeof error?.code === "string" ? error.code : "FOLLOWING_FAILED";
  const errorMessage = error instanceof Error ? error.message : String(error);
  log(`zerosats node: fatal following error code=${errorCode} message=${errorMessage}`);
  clearPoll();
  closeServer(() => {});
  exit(1);
}

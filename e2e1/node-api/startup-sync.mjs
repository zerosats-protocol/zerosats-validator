import { isRetryableFollowingError } from "./retryable-errors.mjs";

export function createStartupSyncController({
  rpc,
  follower,
  replayStartHeight,
  onReady = async () => {},
  onRetry = () => {},
}) {
  if (!rpc || typeof rpc.getBlockchainInfo !== "function" || typeof rpc.getBlockHash !== "function") {
    throw new TypeError("startup sync requires getBlockchainInfo and getBlockHash RPC methods");
  }
  if (!follower || typeof follower.sync !== "function" || typeof follower.setCheckpointHash !== "function") {
    throw new TypeError("startup sync requires a follower with sync and setCheckpointHash methods");
  }
  if (!Number.isSafeInteger(replayStartHeight) || replayStartHeight < 0) {
    throw new RangeError("replay start height must be a nonnegative safe integer");
  }

  let ready = false;
  let lastProgress = {
    syncing: true,
    initialblockdownload: null,
    blocks: null,
    headers: null,
    verificationprogress: null,
    requiredStartHeight: replayStartHeight,
  };
  let lastRetryReason = null;
  let pollInFlight = null;
  let onReadyComplete = false;

  async function poll() {
    if (ready) return null;
    if (pollInFlight) return pollInFlight;
    pollInFlight = pollOnce().finally(() => {
      pollInFlight = null;
    });
    return pollInFlight;
  }

  async function pollOnce() {
    let info;
    try {
      info = await rpc.getBlockchainInfo();
    } catch (error) {
      if (isRetryableFollowingError(error)) return retry(error);
      throw error;
    }

    if (
      typeof info?.initialblockdownload !== "boolean" ||
      !Number.isSafeInteger(info.blocks) ||
      info.blocks < 0 ||
      !Number.isSafeInteger(info.headers) ||
      info.headers < 0 ||
      typeof info.verificationprogress !== "number" ||
      !Number.isFinite(info.verificationprogress)
    ) {
      throw new TypeError("getblockchaininfo returned invalid synchronization progress");
    }
    lastProgress = {
      syncing: true,
      initialblockdownload: info.initialblockdownload === true,
      blocks: info.blocks,
      headers: info.headers,
      verificationprogress: info.verificationprogress,
      requiredStartHeight: replayStartHeight,
    };
    if (info.initialblockdownload === true || info.blocks < replayStartHeight - 1) return lastProgress;

    if (!onReadyComplete) {
      let checkpointHash;
      try {
        checkpointHash = replayStartHeight > 0 ? await rpc.getBlockHash(replayStartHeight - 1) : null;
      } catch (error) {
        if (isRetryableFollowingError(error)) return retry(error);
        throw error;
      }
      follower.setCheckpointHash(checkpointHash);
      await onReady({ checkpointHash });
      onReadyComplete = true;
    }
    try {
      await follower.sync();
    } catch (error) {
      if (isRetryableFollowingError(error)) return retry(error);
      throw error;
    }
    ready = true;
    lastRetryReason = null;
    return null;
  }

  function retry(error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (reason !== lastRetryReason) onRetry(reason);
    lastRetryReason = reason;
    return lastProgress;
  }

  return {
    get isReady() {
      return ready;
    },
    get status() {
      return ready ? null : { ...lastProgress };
    },
    poll,
  };
}

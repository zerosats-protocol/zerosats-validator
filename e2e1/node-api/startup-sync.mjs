import { isRetryableFollowingError } from "./retryable-errors.mjs";

export function createStartupSyncController({
  rpc,
  follower,
  replayStartHeight,
  // Called with bitcoind's { chain, genesisHash } on its first answer, synced or not; throws to refuse the chain.
  verifyChain = null,
  onReady = async () => {},
  // Called with the height the startup replay reached, before the node reports itself ready.
  onSynced = async () => {},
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
  let chainVerified = verifyChain === null;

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

    if (!chainVerified) {
      let genesisHash;
      try {
        genesisHash = await rpc.getBlockHash(0);
      } catch (error) {
        if (isRetryableFollowingError(error)) return retry(error);
        throw error;
      }
      verifyChain({ chain: info?.chain, genesisHash });
      chainVerified = true;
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
    await onSynced(follower.height);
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

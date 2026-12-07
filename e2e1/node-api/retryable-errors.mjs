import { BitcoindRpcError } from "./bitcoind-rpc.mjs";

const TRANSIENT_RPC_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ETIMEDOUT",
  "EPIPE",
]);

export function isRetryableFollowingError(error) {
  // A deployment failure stays fatal even when the underlying read failure looks transient.
  let deploymentCause = error;
  while (deploymentCause) {
    if (String(deploymentCause.code ?? "").startsWith("ERR_VERIFICATION_KEY_")) return false;
    deploymentCause = deploymentCause.cause;
  }
  if (error?.code === "CHAIN_SYNC_ERROR") return true;
  if (error instanceof BitcoindRpcError) return true;
  let current = error;
  while (current) {
    if (current.name === "AbortError" || current.name === "TimeoutError") return true;
    if (TRANSIENT_RPC_ERROR_CODES.has(current.code)) return true;
    current = current.cause;
  }
  return false;
}

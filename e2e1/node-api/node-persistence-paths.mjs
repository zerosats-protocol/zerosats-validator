import { isAbsolute } from "node:path";

function validateAbsolutePersistentPath(path, environmentName, errorCode) {
  if (typeof path !== "string" || path.length === 0 || !isAbsolute(path)) {
    const error = new TypeError(`${errorCode}: ${environmentName} must be an absolute path`);
    error.code = errorCode;
    throw error;
  }
  return path;
}

export function validateDigestStateFilePath(path) {
  return validateAbsolutePersistentPath(path, "ZSAT_DIGEST_STATE_FILE", "DIGEST_STATE_PATH_INVALID");
}

export function validateRelayCarrierIndexFilePath(path) {
  return validateAbsolutePersistentPath(path, "ZSAT_RELAY_CARRIER_INDEX_FILE", "RELAY_CARRIER_INDEX_PATH_INVALID");
}

export function validateNodePersistencePaths({ enabled, digestStateFile, relayCarrierIndexFile }) {
  const validatedDigestStateFile =
    enabled || digestStateFile !== undefined ? validateDigestStateFilePath(digestStateFile) : undefined;
  const validatedRelayCarrierIndexFile =
    enabled || relayCarrierIndexFile !== undefined
      ? validateRelayCarrierIndexFilePath(relayCarrierIndexFile)
      : undefined;
  return {
    digestStateFile: validatedDigestStateFile,
    relayCarrierIndexFile: validatedRelayCarrierIndexFile,
  };
}

/** ZSAT_PRESIGN_STATE_FILE is optional: unset keeps presignatures in memory only, as before. */
export function validatePresignStateFilePath(path) {
  if (path === undefined || path === "") return undefined;
  return validateAbsolutePersistentPath(path, "ZSAT_PRESIGN_STATE_FILE", "PRESIGN_STATE_PATH_INVALID");
}

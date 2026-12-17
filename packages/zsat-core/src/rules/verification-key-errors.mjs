import { RULE_VERSION_TABLE_ERROR_CODE } from "../params/rule-version-table-error.mjs";

// A wrong or corrupted verification key is a node deployment failure, not an invalid transaction: every proof
// verifier must let it escape so the node stops instead of rejecting valid transactions and forking its state. A
// missing rule-version table entry (params/rule-version-table-error.mjs) is a software defect of the same kind.
export const VERIFICATION_KEY_ERROR_CODES = Object.freeze({
  UNREADABLE: "ERR_VERIFICATION_KEY_UNREADABLE",
  NOT_PINNED: "ERR_VERIFICATION_KEY_NOT_PINNED",
  HASH_MISMATCH: "ERR_VERIFICATION_KEY_HASH_MISMATCH",
  JSON_INVALID: "ERR_VERIFICATION_KEY_JSON_INVALID",
});

const DEPLOYMENT_ERROR_CODES = new Set([...Object.values(VERIFICATION_KEY_ERROR_CODES), RULE_VERSION_TABLE_ERROR_CODE]);

export function rethrowVerificationKeyError(error) {
  if (DEPLOYMENT_ERROR_CODES.has(error?.code)) throw error;
}

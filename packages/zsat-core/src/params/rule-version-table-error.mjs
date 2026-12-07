// Every rule version this software implements has an entry in each per-version table (checked when consensus.mjs
// loads), and replay only ever asks for the version active at a height. A missing entry, or a lookup without a
// version, is therefore a software defect, not a property of the transaction: replay stops with this error on the
// LIST, STAKE and BUY paths alike instead of judging one transaction invalid (spec-upgrade-safety v2 preparation).
export const RULE_VERSION_TABLE_ERROR_CODE = "ERR_RULE_VERSION_TABLE_MISSING";

export function ruleVersionTableError(message) {
  const error = new RangeError(message);
  error.code = RULE_VERSION_TABLE_ERROR_CODE;
  return error;
}

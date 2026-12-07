// 08b2 (project decision): a note sent to a recipient carries either ZSAT or privacy credits, never both.
// A credit-only note (value 0, credits >= 1) is allowed. This is a wallet rule, not a consensus rule: the
// transfer circuit cannot tell the recipient output from change or a self-merge, both of which may hold both.
// The prover marks the recipient output with RECIPIENT_OUTPUT_INDEX; change and self-merges carry no mark.
export const RECIPIENT_OUTPUT_INDEX = 0;

function nonNegativeInteger(value, name) {
  let integer;
  if (typeof value === "bigint") integer = value;
  else if (typeof value === "number" && Number.isSafeInteger(value)) integer = BigInt(value);
  else if (typeof value === "string" && /^-?(0|[1-9][0-9]*)$/.test(value)) integer = BigInt(value);
  else throw new TypeError(`recipient note ${name} must be an integer`);
  if (integer < 0n) throw new RangeError(`recipient note ${name} must be non-negative`);
  return integer;
}

// Returns the recipient note's value and credits as BigInt after checking the rule.
export function assertSingleKindRecipientNote(valueAtomic, credits) {
  const value = nonNegativeInteger(valueAtomic, "value");
  const creditCount = nonNegativeInteger(credits, "credits");
  if (value === 0n && creditCount === 0n) throw new RangeError("recipient note must carry ZSAT or privacy credits");
  if (value > 0n && creditCount > 0n) {
    throw new RangeError("recipient note must carry either ZSAT or privacy credits, not both");
  }
  return { valueAtomic: value, credits: creditCount };
}

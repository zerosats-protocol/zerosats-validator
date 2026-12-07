import { PAYLOAD_TYPES, RESERVED_PAYLOAD_TYPES } from "../../packages/zsat-core/src/encoding/payload-envelope.mjs";

export const FORMAL_TRANSACTION_TYPES = Object.freeze(
  Object.keys(PAYLOAD_TYPES).filter((type) => !RESERVED_PAYLOAD_TYPES.includes(PAYLOAD_TYPES[type])),
);

export function countReplayEvents(events) {
  const acceptedByType = {};
  const rejectedByReason = {};
  const rejected = events.filter((event) => event.accepted === false);

  for (const type of [...FORMAL_TRANSACTION_TYPES].sort()) {
    const count = events.filter((event) => event.accepted === true && event.type === type).length;
    if (count > 0) acceptedByType[type] = count;
  }
  for (const reason of [...new Set(rejected.map((event) => event.reason))].sort()) {
    rejectedByReason[reason] = rejected.filter((event) => event.reason === reason).length;
  }
  return { acceptedByType, rejectedByReason };
}

export function assertReplayCounts(summary, expected) {
  const differences = [];
  for (const key of ["acceptedByType", "rejectedByReason"]) {
    const actualEntries = Object.entries(summary[key] ?? {}).sort(([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0,
    );
    const expectedEntries = Object.entries(expected[key] ?? {}).sort(([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0,
    );
    if (JSON.stringify(actualEntries) !== JSON.stringify(expectedEntries)) {
      const expectedValue = JSON.stringify(Object.fromEntries(expectedEntries));
      const actualValue = JSON.stringify(Object.fromEntries(actualEntries));
      differences.push(`${key}: expected ${expectedValue}, got ${actualValue}`);
    }
  }
  if (differences.length > 0) throw new Error(`replay count mismatch:\n${differences.join("\n")}`);
  if (expected.requireFullCoverage) {
    const requiredTypes = Array.isArray(expected.requireFullCoverage)
      ? expected.requireFullCoverage
      : FORMAL_TRANSACTION_TYPES;
    const missing = requiredTypes.filter((type) => !(summary.acceptedByType?.[type] > 0)).sort();
    if (missing.length > 0) throw new Error(`replay formal transaction coverage missing: ${missing.join(", ")}`);
  }
}

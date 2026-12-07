export function assertDistinctNullifiers(type, nullifiers) {
  const normalized = nullifiers.map(String);
  if (new Set(normalized).size !== normalized.length) {
    throw new Error(`${type} proof contains duplicate nullifiers`);
  }
}

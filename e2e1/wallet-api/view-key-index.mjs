/** Return the first unused operational viewing-key index in ascending numeric order. */
export function nextViewKeyIndex(usedIndexes = []) {
  if (!Array.isArray(usedIndexes)) throw new TypeError("usedIndexes must be an array");
  const used = [];
  for (const index of usedIndexes) {
    if (!Number.isSafeInteger(index) || index < 1 || index > 0xffffffff) {
      throw new RangeError("used viewing-key indexes must be u32 values starting at 1");
    }
    used.push(index);
  }
  used.sort((left, right) => left - right);
  let nextIndex = 1;
  for (const index of used) {
    if (index === nextIndex) nextIndex += 1;
    if (index > nextIndex) break;
  }
  if (nextIndex > 0xffffffff) throw new RangeError("no operational viewing-key indexes remain");
  return nextIndex;
}

/**
 * View key indexes for one transaction's notes, by purpose (for example ["change", "refund"]). Explicit indexes are
 * reserved first; the rest take the lowest free indexes. Without the wallet's used indexes the next free index is
 * unknown, and guessing would reuse one key across transactions and link them, so that case is refused.
 */
export function allocateViewKeyIndexes(purposes, { requested = {}, usedViewKeyIndexes } = {}) {
  const missing = purposes.filter((purpose) => requested[purpose] === undefined);
  if (missing.length > 0 && !Array.isArray(usedViewKeyIndexes)) {
    throw new RangeError(`pass usedViewKeyIndexes or explicit view key indexes for: ${missing.join(", ")}`);
  }
  const used = [...(usedViewKeyIndexes ?? [])];
  nextViewKeyIndex(used);
  const allocated = {};
  for (const purpose of purposes) {
    const index = requested[purpose];
    if (index === undefined) continue;
    if (!Number.isSafeInteger(index) || index < 1 || index > 0xffffffff) {
      throw new RangeError(`${purpose} view key index must be a u32 starting at 1`);
    }
    if (used.includes(index)) throw new RangeError(`${purpose} view key index ${index} is already used`);
    used.push(index);
    allocated[purpose] = index;
  }
  for (const purpose of missing) {
    allocated[purpose] = nextViewKeyIndex(used);
    used.push(allocated[purpose]);
  }
  return allocated;
}

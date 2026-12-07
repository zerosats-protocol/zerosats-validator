/** The lowest operational view key index (from 1) not in usedIndexes; index 0 is the wallet identity's. */
export function nextViewKeyIndex(usedIndexes?: readonly number[]): number;
/** View key indexes for one transaction's notes by purpose; explicit indexes are reserved first. Throws when an
 * index must be allocated but usedViewKeyIndexes is missing, because guessing would reuse a key. */
export function allocateViewKeyIndexes<Purpose extends string>(
  purposes: readonly Purpose[],
  options?: { readonly requested?: Partial<Record<Purpose, number>>; readonly usedViewKeyIndexes?: readonly number[] },
): Record<Purpose, number>;

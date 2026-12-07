export async function mineBlocks(rpc, count, address) {
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new RangeError("block count must be a nonnegative safe integer");
  }
  const blockHashes = [];
  let remaining = count;
  while (remaining > 0) {
    const batchCount = remaining < 1_000 ? remaining : 1_000;
    blockHashes.push(...(await rpc("generatetoaddress", [batchCount, address])));
    remaining -= batchCount;
  }
  return blockHashes;
}

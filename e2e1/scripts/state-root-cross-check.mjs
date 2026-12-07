import { createHash } from "node:crypto";

export function summarizeLegacyStateRoots(stateRoots, label) {
  const perHeightRoots = [];
  let finalRoot = null;
  for (const row of stateRoots) {
    const legacyRoot = row.legacyStateRoot;
    if (!/^[0-9a-f]{64}$/.test(legacyRoot) || legacyRoot === row.stateRoot) {
      throw new Error(`${label} cross-root check failed at height ${row.height}`);
    }
    finalRoot = legacyRoot;
    perHeightRoots.push([row.height, legacyRoot]);
  }
  return {
    finalRoot,
    perHeightRootsHash: createHash("sha256").update(JSON.stringify(perHeightRoots)).digest("hex"),
  };
}

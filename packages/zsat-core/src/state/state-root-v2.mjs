import { Bytes } from "../encoding/bytes.mjs";
import { createHash } from "../encoding/hash.mjs";
import { serializeState } from "./state-root.mjs";
import { stateRootV2LookupFor } from "./state-root-v2-cache.mjs";
import {
  decodeLotsSparseKey,
  listingSparseKey,
  lotSparseKey,
  projectListingFieldsForStateRoot,
  projectLotForStateRoot,
  projectReferrerForStateRoot,
  projectStakeForStateRoot,
} from "./state-root-projection.mjs";

const VERSION = Bytes.from("ZSAT-STATE-v2/root\0", "utf8");
const sparseZeroHashCache = new Map();
const mmrFrontiersByArray = new WeakMap();
const GROUPS = [
  { name: "lots", sparse: true },
  { name: "entitlements", sparse: true },
  { name: "price", sparse: false },
  { name: "notes", sparse: false },
  { name: "note-roots", sparse: true },
  { name: "referral-bindings", sparse: true },
  { name: "referrers", sparse: true },
  { name: "refunds", sparse: false },
  { name: "invalid-sales", sparse: false },
  { name: "nullifiers", sparse: true },
  { name: "stakes", sparse: true },
  { name: "digests", sparse: false },
  { name: "digest-consensus", sparse: true },
  { name: "deviant-stakes", sparse: true },
  { name: "upgrade", sparse: false },
  { name: "upgrade-voting", sparse: true },
  { name: "scalars", sparse: false },
  // M5 sealed voucher settlement periods, keyed by period k (ENCODING.md "M5 voucher settlement sealing").
  { name: "voucher-settlements", sparse: true },
];
export function getStateRootV2GroupNames() {
  return GROUPS.map(({ name }) => name);
}
const SPARSE_GROUPS = new Set(GROUPS.filter(({ sparse }) => sparse).map(({ name }) => name));
const hash = (bytes) => createHash("sha256").update(bytes).digest();
const u32 = (value) => {
  const encoded = Bytes.alloc(4);
  encoded.writeUInt32LE(value);
  return encoded;
};
const tagged = (label, bytes) => {
  const labelBytes = Bytes.from(`ZSAT-STATE-v2/${label}\0`, "utf8");
  return Bytes.concat([labelBytes, bytes]);
};

function canonical(value) {
  return Bytes.from(serializeState(value));
}

function appendMmrLeaf(name, peaks, index, value) {
  const frozenValue = freezeConsensusValue(value);
  let height = 0;
  let peak = hash(tagged(`${name}/leaf`, Bytes.concat([u32(index), canonical(value)])));
  while (peaks.length && peaks.at(-1).height === height) {
    const left = peaks.pop().hash;
    peak = hash(tagged(`${name}/node`, Bytes.concat([u32(height), left, peak])));
    height += 1;
  }
  peaks.push({ height, hash: peak });
  return frozenValue;
}

function freezeConsensusValue(value) {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) freezeConsensusValue(child);
  return Object.freeze(value);
}

function foldMmrPeaks(name, peaks) {
  if (!peaks.length) return hash(tagged(`${name}/empty`, Bytes.alloc(0)));
  let bag = hash(tagged(`${name}/empty`, Bytes.alloc(0)));
  for (const peak of peaks) {
    bag = hash(tagged(`${name}/bag`, Bytes.concat([u32(peak.height), bag, peak.hash])));
  }
  return bag;
}

function buildMmrFrontier(name, values) {
  const peaks = [];
  for (let index = 0; index < values.length; index += 1) {
    appendMmrLeaf(name, peaks, index, values[index]);
  }
  return {
    count: values.length,
    lastItem: values.at(-1),
    peaks,
  };
}

function protectMmrArrayRange(values, startIndex) {
  for (let index = startIndex; index < values.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(values, String(index));
    if (descriptor && descriptor.writable === false && descriptor.configurable === false) continue;
    Object.defineProperty(values, String(index), {
      value: values[index],
      enumerable: true,
      writable: false,
      configurable: false,
    });
  }
}

export function appendStateMmrValue(name, values, value) {
  const frontier = mmrFrontiersByArray.get(values);
  let current = frontier;
  if (
    !current ||
    current.count !== values.length ||
    (current.count > 0 && current.lastItem !== values[current.count - 1])
  ) {
    current = buildMmrFrontier(name, values);
  }
  const frozenValue = appendMmrLeaf(name, current.peaks, current.count, value);
  values.push(frozenValue);
  protectMmrArrayRange(values, current.count);
  const next = {
    count: values.length,
    lastItem: frozenValue,
    peaks: current.peaks,
  };
  mmrFrontiersByArray.set(values, next);
  return frozenValue;
}

function mmrRoot(name, values, cache) {
  const cached = cache?.mmr?.[name];
  const frontier = mmrFrontiersByArray.get(values);
  let peaks;
  let count;
  if (
    frontier &&
    frontier.count === values.length &&
    (frontier.count === 0 || frontier.lastItem === values[frontier.count - 1])
  ) {
    peaks = frontier.peaks;
    count = frontier.count;
  } else if (
    cached &&
    cached.array === values &&
    cached.count <= values.length &&
    (cached.count === 0 || cached.lastItem === values[cached.count - 1])
  ) {
    peaks = cached.peaks;
    count = cached.count;
  } else if (cached && cached.array === values) {
    // A truncated or replaced tail is outside append-only operation; rebuild to avoid a stale root.
    peaks = [];
    count = 0;
  } else {
    peaks = [];
    count = 0;
  }
  for (let index = count; index < values.length; index += 1) {
    appendMmrLeaf(name, peaks, index, values[index]);
  }
  protectMmrArrayRange(values, count);
  if (cache) {
    cache.mmr ??= Object.create(null);
    const next = {
      array: values,
      count: values.length,
      lastItem: values.at(-1),
      peaks,
    };
    cache.mmr[name] = next;
    mmrFrontiersByArray.set(values, next);
  }
  return foldMmrPeaks(name, peaks);
}

function createSparseCache(name) {
  let zero = sparseZeroHashCache.get(name);
  if (!zero) {
    zero = [hash(tagged(`${name}/empty`, Bytes.alloc(0)))];
    for (let depth = 1; depth <= 256; depth += 1) {
      zero.push(hash(tagged(`${name}/node`, Bytes.concat([zero[depth - 1], zero[depth - 1]]))));
    }
    sparseZeroHashCache.set(name, zero);
  }
  return { entries: new Map(), nodes: new Map(), zero, root: zero[256] };
}

function foldSparseBranch(name, zero, path, childHash, childDepth, minimumDepth) {
  let currentHash = childHash;
  for (let parentDepth = childDepth - 1; parentDepth >= minimumDepth; parentDepth -= 1) {
    const bitPosition = BigInt(255 - parentDepth);
    const zeroHash = zero[255 - parentDepth];
    const isRight = ((path >> bitPosition) & 1n) === 1n;
    const leftHash = isRight ? zeroHash : currentHash;
    const rightHash = isRight ? currentHash : zeroHash;
    currentHash = hash(tagged(`${name}/node`, Bytes.concat([leftHash, rightHash])));
  }
  return currentHash;
}

function sparseBit(path, depth) {
  return Number((path >> BigInt(255 - depth)) & 1n);
}

function firstDifferingDepth(leftPath, rightPath) {
  let depth = 0;
  while (depth < 256 && sparseBit(leftPath, depth) === sparseBit(rightPath, depth)) depth += 1;
  return depth;
}

function representativePath(node) {
  let current = node;
  while (current.type === "branch") current = current.left;
  return current.path;
}

function sparseBranchKey(depth, path) {
  const prefix = path >> BigInt(256 - depth);
  return `${depth}:${prefix.toString(16)}`;
}

function sparseNodeHash(name, tree, node, depth) {
  if (node.type === "leaf") {
    return foldSparseBranch(name, tree.zero, node.path, node.hash, 256, depth);
  }
  if (depth > node.depth) throw new Error("compressed sparse node depth is inconsistent");
  if (depth === node.depth) return node.hash;
  return foldSparseBranch(name, tree.zero, representativePath(node), node.hash, node.depth, depth);
}

function refreshSparseBranch(name, tree, branch) {
  const leftHash = sparseNodeHash(name, tree, branch.left, branch.depth + 1);
  const rightHash = sparseNodeHash(name, tree, branch.right, branch.depth + 1);
  branch.hash = hash(tagged(`${name}/node`, Bytes.concat([leftHash, rightHash])));
  tree.nodes.set(sparseBranchKey(branch.depth, representativePath(branch)), branch.hash);
}

function createSparseBranch(name, tree, depth, left, right) {
  const branch = {
    type: "branch",
    depth,
    left,
    right,
    hash: null,
  };
  refreshSparseBranch(name, tree, branch);
  return branch;
}

function insertCompressedLeaf(name, tree, node, leaf) {
  if (!node) return leaf;
  if (node.type === "leaf") {
    if (node.path === leaf.path) return leaf;
    const depth = firstDifferingDepth(node.path, leaf.path);
    if (depth === 256) throw new Error(`sparse state tree path collision in ${name}`);
    return sparseBit(leaf.path, depth) === 0
      ? createSparseBranch(name, tree, depth, leaf, node)
      : createSparseBranch(name, tree, depth, node, leaf);
  }
  const depth = firstDifferingDepth(leaf.path, representativePath(node));
  if (depth < node.depth) {
    return sparseBit(leaf.path, depth) === 0
      ? createSparseBranch(name, tree, depth, leaf, node)
      : createSparseBranch(name, tree, depth, node, leaf);
  }
  if (sparseBit(leaf.path, node.depth) === 0) node.left = insertCompressedLeaf(name, tree, node.left, leaf);
  else node.right = insertCompressedLeaf(name, tree, node.right, leaf);
  refreshSparseBranch(name, tree, node);
  return node;
}

function removeCompressedLeaf(name, tree, node, path) {
  if (node.type === "leaf") return node.path === path ? null : node;
  const branchKey = sparseBranchKey(node.depth, representativePath(node));
  const childName = sparseBit(path, node.depth) === 0 ? "left" : "right";
  node[childName] = removeCompressedLeaf(name, tree, node[childName], path);
  if (!node[childName]) {
    tree.nodes.delete(branchKey);
    return childName === "left" ? node.right : node.left;
  }
  refreshSparseBranch(name, tree, node);
  return node;
}

function setCompressedLeaf(name, tree, pathKey, keyBytes, valueBytes) {
  const path = BigInt(`0x${pathKey}`);
  const leaf = {
    type: "leaf",
    path,
    hash: hash(tagged(`${name}/leaf`, Bytes.concat([keyBytes, valueBytes]))),
  };
  tree.rootNode = insertCompressedLeaf(name, tree, tree.rootNode, leaf);
  tree.entries.set(pathKey, { key: keyBytes, value: valueBytes });
  tree.root = tree.rootNode ? sparseNodeHash(name, tree, tree.rootNode, 0) : tree.zero[256];
}

function deleteCompressedLeaf(name, tree, pathKey) {
  const path = BigInt(`0x${pathKey}`);
  tree.rootNode = tree.rootNode ? removeCompressedLeaf(name, tree, tree.rootNode, path) : null;
  tree.entries.delete(pathKey);
  tree.root = tree.rootNode ? sparseNodeHash(name, tree, tree.rootNode, 0) : tree.zero[256];
}

function sparseMapRoot(name, entries, cache) {
  cache.sparse ??= Object.create(null);
  const tree = (cache.sparse[name] ??= createSparseCache(name));
  const seen = new Set();
  for (const [key, value] of entries) {
    const keyBytes = canonical(key);
    const pathBytes = hash(tagged(`${name}/path`, keyBytes));
    const path = BigInt(`0x${pathBytes.toString("hex")}`);
    const pathKey = path.toString(16);
    if (seen.has(pathKey)) throw new Error(`duplicate sparse state tree key in ${name}`);
    const valueBytes = canonical(value);
    const current = tree.entries.get(pathKey);
    if (current && !current.key.equals(keyBytes)) {
      throw new Error(`sparse state tree path collision in ${name}`);
    }
    seen.add(pathKey);
    if (!current || !current.value.equals(valueBytes)) {
      setCompressedLeaf(name, tree, pathKey, keyBytes, valueBytes);
    }
  }
  for (const pathKey of tree.entries.keys()) {
    if (seen.has(pathKey)) continue;
    deleteCompressedLeaf(name, tree, pathKey);
  }
  return tree.root;
}

function sparseMapRootFromDirty(name, state, cache) {
  const tree = cache.sparse?.[name];
  const wasInitialized = Boolean(tree);
  if (!wasInitialized) return sparseMapRoot(name, entriesFor(name, state), cache);
  const dirtyByGroup = cache.dirtySparseKeys?.[name];
  if (!dirtyByGroup?.size) return tree.root;
  for (const [keyHex, key] of dirtyByGroup) {
    const keyBytes = canonical(key);
    if (keyBytes.toString("hex") !== keyHex) {
      throw new Error(`dirty sparse state key changed after marking in ${name}`);
    }
    const hasRegisteredLookup = stateRootV2LookupFor(state) || stateRootV2LookupFor(state.nodes);
    const value = hasRegisteredLookup
      ? sparseValueFor(name, key, state, state.nodes)
      : sparseValueForProjection(name, key, state, state.nodes);
    const pathBytes = hash(tagged(`${name}/path`, keyBytes));
    const pathKey = BigInt(`0x${pathBytes.toString("hex")}`).toString(16);
    const current = tree.entries.get(pathKey);
    if (value === undefined) {
      if (current) deleteCompressedLeaf(name, tree, pathKey);
      continue;
    }
    const valueBytes = canonical(value);
    if (current && !current.key.equals(keyBytes)) {
      throw new Error(`sparse state tree path collision in ${name}`);
    }
    if (!current || !current.value.equals(valueBytes)) {
      setCompressedLeaf(name, tree, pathKey, keyBytes, valueBytes);
    }
  }
  dirtyByGroup.clear();
  return tree.root;
}

export function hashSparseMapV2(name, entries, cache = {}) {
  if (!SPARSE_GROUPS.has(name)) throw new TypeError(`unknown sparse state commitment group: ${name}`);
  return sparseMapRoot(name, entries, cache);
}

export function markStateKeyDirty(cache, group, key) {
  if (!SPARSE_GROUPS.has(group)) {
    throw new TypeError(`unknown sparse state commitment group: ${group}`);
  }
  if (!cache || typeof cache !== "object") {
    throw new TypeError("state-root cache must be an object");
  }
  cache.dirtySparseKeys ??= Object.create(null);
  const dirtyKeys = (cache.dirtySparseKeys[group] ??= new Map());
  dirtyKeys.set(canonical(key).toString("hex"), key);
}

export function enableIncrementalSparseGroups(cache) {
  if (!cache || typeof cache !== "object") throw new TypeError("state-root cache must be an object");
  cache.incrementalSparseGroups ??= new Set();
  for (const group of SPARSE_GROUPS) cache.incrementalSparseGroups.add(group);
}

function entriesFor(name, state) {
  switch (name) {
    case "lots": {
      const entries = [];
      for (const listing of state.listings) {
        const { lots, ...listingFields } = listing;
        entries.push([listingSparseKey(listing.id), listingFields]);
        for (const lot of lots) {
          entries.push([lotSparseKey(listing.id, lot.lotIndex), lot]);
        }
      }
      return entries;
    }
    case "entitlements":
      return state.pendingEntitlements;
    case "referral-bindings":
      return state.referralBindings;
    case "referrers":
      return state.referrers;
    case "stakes":
      return state.nodes.stakes.map((stake) => [stake.stakeTxid, projectStakeForStateRoot(stake)]);
    case "nullifiers":
      return state.spentNullifiers.map((nullifier) => [nullifier, true]);
    case "note-roots":
      return (state.knownNoteRootHistory ?? []).map(({ root, height }) => [root, height]);
    case "digest-consensus":
      return (state.nodes.digestConsensusByHeight ?? []).map((record) => [record.height, record]);
    case "deviant-stakes":
      return (state.nodes.deviantStakeTxids ?? []).map((stakeTxid) => [stakeTxid, true]);
    case "upgrade-voting":
      return [
        ...(state.nodes.upgradeVoting?.proposals ?? []).map((proposal) => [proposal.id, proposal]),
        ["latestSignals", state.nodes.upgradeVoting?.latestSignals ?? []],
        ["failureCooldowns", state.nodes.upgradeVoting?.failureCooldowns ?? []],
      ];
    case "voucher-settlements":
      return (state.nodes.voucherSettlements ?? []).map((record) => [record.period, record]);
    default:
      throw new Error(`unknown state commitment group: ${name}`);
  }
}

export function sparseValueFor(group, key, ledger, nodeLedger) {
  if (!SPARSE_GROUPS.has(group)) {
    throw new TypeError(`unknown sparse state commitment group: ${group}`);
  }
  const source = stateRootV2LookupFor(ledger);
  if (
    source &&
    ["lots", "entitlements", "referral-bindings", "referrers", "nullifiers", "note-roots"].includes(group)
  ) {
    return sparseValueFromLedger(group, key, source);
  }
  const nodeSource = stateRootV2LookupFor(nodeLedger);
  if (nodeSource) return sparseValueFromNodeLedger(group, key, nodeSource);
  throw new TypeError("sparse value lookup requires a registered ledger lookup");
}

function sparseValueForProjection(group, key, ledger, nodeLedger) {
  const state = { ...ledger, nodes: nodeLedger };
  const keyBytes = canonical(key);
  for (const [entryKey, value] of entriesFor(group, state)) {
    if (canonical(entryKey).equals(keyBytes)) return value;
  }
  return undefined;
}

function sparseValueFromLedger(group, key, ledger) {
  switch (group) {
    case "lots": {
      const decoded = decodeLotsSparseKey(key);
      if (!decoded) return undefined;
      const listing = ledger.listings.get(decoded.listingId);
      if (!listing) return undefined;
      if (decoded.kind === "listing") return projectListingFieldsForStateRoot(listing);
      const lot = listing.lots[decoded.lotIndex];
      if (!lot || lot.lotIndex !== decoded.lotIndex) return undefined;
      return projectLotForStateRoot(lot);
    }
    case "entitlements":
      return ledger.pendingEntitlements.get(key);
    case "referral-bindings":
      return ledger.referralBindings.get(key);
    case "referrers": {
      const value = ledger.referrers.get(key);
      return value === undefined ? undefined : projectReferrerForStateRoot(value);
    }
    case "nullifiers":
      return ledger.spentNullifiers.has(key) ? true : undefined;
    case "note-roots":
      return ledger.knownNoteRootHeights?.get(key);
    default:
      throw new TypeError(`unknown market sparse state group: ${group}`);
  }
}

function sparseValueFromNodeLedger(group, key, nodeLedger) {
  switch (group) {
    case "stakes": {
      const stake = nodeLedger.stakes.get(key);
      return stake === undefined ? undefined : projectStakeForStateRoot(stake);
    }
    case "digest-consensus":
      return nodeLedger.digestConsensusByHeightIndex?.get(key);
    case "deviant-stakes":
      return nodeLedger.deviantStakeTxidSet?.has(key) ? true : undefined;
    case "upgrade-voting":
      if (key === "latestSignals") return nodeLedger.upgradeVoting?.latestSignals ?? [];
      if (key === "failureCooldowns") return nodeLedger.upgradeVoting?.failureCooldowns ?? [];
      return nodeLedger.upgradeProposalIndex?.get(key);
    case "voucher-settlements":
      return nodeLedger.voucherSettlements?.get(key);
    default:
      throw new TypeError(`unknown node sparse state group: ${group}`);
  }
}

function groupRoot(name, state, cache) {
  if (SPARSE_GROUPS.has(name)) {
    if (cache?.incrementalSparseGroups?.has(name)) {
      return sparseMapRootFromDirty(name, state, cache);
    }
    return sparseMapRoot(name, entriesFor(name, state), cache ?? {});
  }
  if (name === "notes") {
    return hash(tagged("notes/root", canonical(state.noteTreeRoot ?? null)));
  }
  if (name === "price") {
    const roundSales = mmrRoot("price/round-sales", state.marketPrice.roundSales, cache);
    const priceHistory = mmrRoot("price/history", state.marketPrice.priceHistory, cache);
    const priceEvents = mmrRoot("price/events", state.marketPrice.priceEvents, cache);
    const priceParts = [roundSales, priceHistory, priceEvents];
    // Keep pre-08f empty-history roots stable; commit the limiter history once a downshift is recorded.
    if ((state.marketPrice.priceDownshifts?.length ?? 0) > 0) {
      priceParts.push(mmrRoot("price/downshifts", state.marketPrice.priceDownshifts, cache));
    }
    return hash(tagged(name, Bytes.concat(priceParts)));
  }
  if (name === "refunds") return mmrRoot(name, state.refundLedger ?? [], cache);
  if (name === "invalid-sales") return mmrRoot(name, state.invalidSaleLedger ?? [], cache);
  if (name === "digests") return mmrRoot(name, state.nodes.digests ?? [], cache);
  if (name === "upgrade") return contentGroupRootBytes(name, canonical(upgradeGroupContent(state)));
  return contentGroupRootBytes(name, canonical(scalarsGroupContent(state)));
}

/** The whole content the "upgrade" group root commits to; a state proof returns it in place of sparse leaves. */
export function upgradeGroupContent(state) {
  return {
    upgradeRequired: state.nodes.upgradeRequired ?? false,
    upgradeStatus: state.nodes.upgradeStatus ?? null,
  };
}

/** The whole content the "scalars" group root commits to. */
export function scalarsGroupContent(state) {
  const {
    mintedShares,
    mintSoldAtomic,
    pendingClaimAtomic,
    mintedAtomic,
    burnedAtomic,
    circulatingAtomic,
    lockedAtomic,
    shieldedPoolAtomic,
    mintStartHeight,
    mintCloseHeight,
    marketPrice,
    nodes,
  } = state;
  return {
    mintedShares,
    mintSoldAtomic: String(mintSoldAtomic ?? "0"),
    pendingClaimAtomic,
    mintedAtomic,
    burnedAtomic,
    circulatingAtomic,
    lockedAtomic,
    shieldedPoolAtomic: String(shieldedPoolAtomic ?? "0"),
    mintStartHeight,
    mintCloseHeight,
    currentPrice: marketPrice.currentPrice,
    resetHeight: marketPrice.resetHeight,
    firstDigestDivergence: nodes.firstDigestDivergence,
    marketOpenedAtHeight: nodes.marketOpenedAtHeight,
    marketCandidateSinceHeight: nodes.marketCandidateSinceHeight,
    stakeRecordCount: scalarStakeRecordCount(nodes),
  };
}

function contentGroupRootBytes(name, contentBytes) {
  return hash(tagged(name, contentBytes));
}

// ENCODING.md "stakeRecordCount": an exact non-negative integer, so a wallet can compare it with a proof count.
function scalarStakeRecordCount(nodes) {
  const count = nodes.stakeRecordCount;
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new TypeError("state root scalars stakeRecordCount must be a non-negative safe integer");
  }
  return count;
}

export function stateRootV2FromGroupRoots(groupRoots) {
  const fields = [VERSION];
  for (const { name } of GROUPS) {
    const groupHashHex = groupRoots[name];
    if (typeof groupHashHex !== "string" || !/^[0-9a-f]{64}$/.test(groupHashHex)) {
      throw new TypeError(`state root group hash ${name} is malformed`);
    }
    const nameBytes = Bytes.from(name, "utf8");
    fields.push(u32(nameBytes.length), nameBytes, Bytes.from(groupHashHex, "hex"));
  }
  return hash(Bytes.concat(fields)).toString("hex");
}

// ---- State proofs (ENCODING.md "State proofs"). Levels count up from the leaf: the sibling at level 0 is the other
// leaf under the same depth-255 node, the sibling at level 255 is the other child of the root.
export const STATE_PROOF_CONTENT_GROUPS = Object.freeze(["upgrade", "scalars"]);

export function isSparseStateGroup(name) {
  return SPARSE_GROUPS.has(name);
}

function sparseZeroHashes(name) {
  return createSparseCache(name).zero;
}

function sparsePathOf(name, keyBytes) {
  return BigInt(`0x${hash(tagged(`${name}/path`, keyBytes)).toString("hex")}`);
}

/**
 * Proof material for one key of a sparse group, read from the node's live root cache: whether the key is present,
 * its canonical key and value bytes, and the non-empty siblings as [{ level, hash }] in leaf-to-root order.
 */
export function proveSparseStateKey(cache, name, key) {
  if (!SPARSE_GROUPS.has(name)) throw new TypeError(`unknown sparse state commitment group: ${name}`);
  const tree = cache?.sparse?.[name] ?? createSparseCache(name);
  const keyBytes = canonical(key);
  const path = sparsePathOf(name, keyBytes);
  const siblingsByDepth = [];
  let node = tree.rootNode ?? null;
  let present = false;
  while (node) {
    if (node.type === "leaf") {
      if (node.path === path) {
        present = true;
      } else {
        const depth = firstDifferingDepth(node.path, path);
        siblingsByDepth.push({ depth: depth + 1, hash: sparseNodeHash(name, tree, node, depth + 1) });
      }
      break;
    }
    const depth = firstDifferingDepth(path, representativePath(node));
    if (depth < node.depth) {
      siblingsByDepth.push({ depth: depth + 1, hash: sparseNodeHash(name, tree, node, depth + 1) });
      break;
    }
    const goRight = sparseBit(path, node.depth) === 1;
    const sibling = goRight ? node.left : node.right;
    siblingsByDepth.push({ depth: node.depth + 1, hash: sparseNodeHash(name, tree, sibling, node.depth + 1) });
    node = goRight ? node.right : node.left;
  }
  let valueBytes = null;
  if (present) {
    const entry = tree.entries.get(path.toString(16));
    if (!entry || !entry.key.equals(keyBytes)) throw new Error(`sparse state tree entry is missing in ${name}`);
    valueBytes = entry.value;
  }
  const siblings = siblingsByDepth
    .map(({ depth, hash: siblingHash }) => ({ level: 256 - depth, hash: siblingHash }))
    .sort((left, right) => left.level - right.level);
  return { present, keyBytes, valueBytes, siblings };
}

/**
 * Recomputes a sparse group root from a key, its value bytes (null proves absence) and the non-empty siblings as
 * [{ level, hash }] in strictly increasing level order. Throws a RangeError for a malformed or non-canonical proof.
 */
export function sparseGroupRootFromProof(name, keyBytes, valueBytes, siblings) {
  if (!SPARSE_GROUPS.has(name)) throw new TypeError(`unknown sparse state commitment group: ${name}`);
  const zero = sparseZeroHashes(name);
  const path = sparsePathOf(name, keyBytes);
  let current = valueBytes === null ? zero[0] : hash(tagged(`${name}/leaf`, Bytes.concat([keyBytes, valueBytes])));
  let siblingIndex = 0;
  for (let level = 0; level < 256; level += 1) {
    let siblingHash = zero[level];
    const next = siblings[siblingIndex];
    if (next && next.level === level) {
      if (next.hash.length !== 32 || next.hash.equals(zero[level])) {
        throw new RangeError(`state proof sibling at level ${level} is malformed or empty`);
      }
      siblingHash = next.hash;
      siblingIndex += 1;
    }
    const childIsRight = sparseBit(path, 255 - level) === 1;
    const left = childIsRight ? siblingHash : current;
    const right = childIsRight ? current : siblingHash;
    current = hash(tagged(`${name}/node`, Bytes.concat([left, right])));
  }
  if (siblingIndex !== siblings.length) throw new RangeError("state proof siblings are out of order");
  return current;
}

/** The group root of a content group ("upgrade" or "scalars") from its canonical content bytes. */
export function contentGroupRootFromBytes(name, contentBytes) {
  if (!STATE_PROOF_CONTENT_GROUPS.includes(name)) throw new TypeError(`state proof content group ${name} is unknown`);
  return contentGroupRootBytes(name, contentBytes);
}

/** The "notes" group root a v2 state root commits for a note tree root (decimal string), as 64 lowercase hex. */
export function notesGroupRootV2(noteRoot) {
  if (typeof noteRoot !== "string" || !/^(0|[1-9][0-9]*)$/.test(noteRoot)) {
    throw new TypeError("note root must be a decimal string");
  }
  return groupRoot("notes", { noteTreeRoot: noteRoot }, null).toString("hex");
}

/** Verifies that a note root is the notes group committed by a v2 state root and its sibling group hashes. */
export function verifyStateRootV2NoteRoot(stateRoot, noteRoot, groupRoots) {
  if (
    typeof stateRoot !== "string" ||
    !/^[0-9a-f]{64}$/.test(stateRoot) ||
    typeof noteRoot !== "string" ||
    !/^(0|[1-9][0-9]*)$/.test(noteRoot) ||
    groupRoots === null ||
    typeof groupRoots !== "object" ||
    Array.isArray(groupRoots)
  ) {
    return false;
  }
  const verifiedGroupRoots = Object.create(null);
  for (const { name } of GROUPS) {
    verifiedGroupRoots[name] =
      name === "notes" ? groupRoot(name, { noteTreeRoot: noteRoot }, null).toString("hex") : groupRoots[name];
  }
  try {
    return stateRootV2FromGroupRoots(verifiedGroupRoots) === stateRoot;
  } catch (error) {
    if (error instanceof TypeError) return false;
    throw error;
  }
}

export function hashStateV2(state, cache = null) {
  if (cache && !(cache.incrementalSparseGroups instanceof Set)) {
    cache.incrementalSparseGroups = new Set();
  }
  const groupRoots = Object.create(null);
  for (const { name } of GROUPS) {
    const groupHash = groupRoot(name, state, cache);
    groupRoots[name] = groupHash.toString("hex");
  }
  if (cache) cache.groupRoots = groupRoots;
  return stateRootV2FromGroupRoots(groupRoots);
}

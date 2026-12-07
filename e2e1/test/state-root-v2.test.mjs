import test from "node:test";
import assert from "node:assert/strict";
import { hashState } from "../../packages/zsat-core/src/state/state-root.mjs";
import {
  appendStateMmrValue,
  hashSparseMapV2,
  hashStateV2,
  verifyStateRootV2NoteRoot,
  enableIncrementalSparseGroups,
  markStateKeyDirty,
  sparseValueFor,
} from "../../packages/zsat-core/src/state/state-root-v2.mjs";
import { replayMarketBlocksForTesting } from "./helpers/market-replay-testing.mjs";
import { replayMarketBlocks as formalReplayMarketBlocks } from "../src/market-chain-replay.mjs";
import { replayMarketBlocksWithTestConfiguration } from "../../packages/zsat-core/src/testing/market-replay.mjs";
import { createValidatedTestConfiguration } from "../../packages/zsat-core/src/testing/test-configuration.mjs";
import { applyMarketBlock } from "../../packages/zsat-core/src/state/market-blocks.mjs";
import { serializeState } from "../../packages/zsat-core/src/state/state-root.mjs";
import { createStateRootV2FixtureState } from "./helpers/state-root-v2-state.mjs";
import {
  associateNodeLedgerRootCache,
  registerStateRootV2Lookup,
} from "../../packages/zsat-core/src/state/state-root-v2-cache.mjs";
import { createHash } from "node:crypto";
import { initializeMarketLedger } from "../../packages/zsat-core/src/state/market-state.mjs";
import config from "../config.json" with { type: "json" };
const fixtureState = createStateRootV2FixtureState;

test("continuation replay requires an explicit shielded pool value", () => {
  assert.throws(() => initializeMarketLedger({ circulatingAtomic: 10n }, 0), /missing shieldedPoolAtomic/);
  assert.equal(initializeMarketLedger({ circulatingAtomic: 10n, shieldedPoolAtomic: 0n }, 0).shieldedPoolAtomic, 0n);
});

test("incremental stake root ignores legacy digest payload fields", () => {
  const state = fixtureState();
  const stake = { stakeTxid: "aa", stakeAtomic: "10", digests: [{ height: 1 }] };
  state.nodes.stakes = [stake];
  const cached = {};
  hashStateV2(state, cached);
  const ledger = { stakes: new Map([["aa", stake]]) };
  const nodeLedger = { stakes: ledger.stakes };
  associateNodeLedgerRootCache(ledger, nodeLedger);
  registerStateRootV2Lookup(nodeLedger, ledger);
  enableIncrementalSparseGroups(cached);
  markStateKeyDirty(cached, "stakes", "aa");
  assert.equal(hashStateV2(state, cached), hashStateV2(structuredClone(state)));
});

test("v2 empty state root is pinned and separated from the v1 snapshot root", () => {
  const state = fixtureState();
  assert.equal(hashStateV2(state), "bd76c748cfb3aaf10d51ec0982193615118f64e58d8bd3c359177443294d56af");
  assert.equal(hashState(state), "15259ea1b5dee4975cf98ca498adc2f57042cbeb1cfc8d2413f03d10afeb2053");
  assert.notEqual(hashStateV2(state), hashState(state));
});

test("the state root proof binds the note root through the existing notes group", () => {
  const state = fixtureState();
  state.noteTreeRoot = "123";
  const cache = {};
  const stateRoot = hashStateV2(state, cache);
  assert.equal(stateRoot, "1215f85d35a2de22525885cc820bab076531a391733c17aacdc3df74d834b7ed");
  assert.equal(verifyStateRootV2NoteRoot(stateRoot, "123", cache.groupRoots), true);
  assert.equal(verifyStateRootV2NoteRoot(stateRoot, "124", cache.groupRoots), false);
});

test("v2 sparse map roots do not depend on insertion order", () => {
  const first = fixtureState();
  first.pendingEntitlements = [
    ["b", "20"],
    ["a", "10"],
  ];
  first.referralBindings = [
    ["payer-b", "ref-b"],
    ["payer-a", "ref-a"],
  ];
  const second = fixtureState();
  second.pendingEntitlements = [...first.pendingEntitlements].reverse();
  second.referralBindings = [...first.referralBindings].reverse();
  assert.equal(hashStateV2(first), "3b7cda8ea6edbfa4770779d9d102be25eb0ca5105463180b87f53565774ae952");
  assert.equal(hashStateV2(second), "3b7cda8ea6edbfa4770779d9d102be25eb0ca5105463180b87f53565774ae952");
});

test("v2 SMT golden vectors cover one and two entries", () => {
  const oneEntry = fixtureState();
  oneEntry.pendingEntitlements = [["a", "10"]];
  assert.equal(hashStateV2(oneEntry), "88a51fd88b224fdde6047eb26c5da6fd5247a48750adf6cea383d9a4ba13bf6d");

  const twoEntries = fixtureState();
  twoEntries.pendingEntitlements = [
    ["a", "10"],
    ["b", "20"],
  ];
  assert.equal(hashStateV2(twoEntries), "2dd0d0a2021b8141681def6eb0919949bf64deb6f04d04f3f106947b45046e08");
});

test("SMT deletion restores the pinned entitlements empty root", () => {
  const cache = {};
  const emptyRoot = hashSparseMapV2("entitlements", [], cache).toString("hex");
  assert.equal(emptyRoot, "39652b7318791e6c37f6bdcd06a11c5e701128dbbbf1b77dec4921a5ccfa1380");
  const insertedRoot = hashSparseMapV2("entitlements", [["owner-a", "10"]], cache).toString("hex");
  assert.equal(insertedRoot, "26e77783b03b014d703092129f2b3a9cfaaa3adb019e4351c8de6f061605b847");
  const deletedRoot = hashSparseMapV2("entitlements", [], cache).toString("hex");
  assert.equal(deletedRoot, emptyRoot);
});

test("v2 MMR golden vectors cover one, two, and three leaves", () => {
  const expectedRoots = [
    "bd76c748cfb3aaf10d51ec0982193615118f64e58d8bd3c359177443294d56af",
    "8049421ab88e429fa35fd08ac6bc755e32a275767fc40bca18f0286fc4457b27",
    "cb58a12aa81617fbb8bba1e709ce235bc17c3eedd31e146b3200e671890fa0cc",
    "0bc01c5b7c7bc7f7c85a389cdab2aa060dad9f4dda47152a14b19bd66e13d6a7",
  ];
  for (let leafCount = 0; leafCount <= 3; leafCount += 1) {
    const state = fixtureState();
    state.refundLedger = Array.from({ length: leafCount }, (_, index) => ({
      listingId: String(index + 1).padStart(64, "0"),
      lotIndex: index,
      valueAtomic: String(index + 1),
    }));
    assert.equal(hashStateV2(state), expectedRoots[leafCount]);
  }
});

test("incremental SMT agrees with an independent naive 256-level implementation", () => {
  const group = "entitlements";
  const label = (suffix) => Buffer.from(`ZSAT-STATE-v2/${group}/${suffix}\0`);
  const sha256 = (bytes) => createHash("sha256").update(bytes).digest();
  const zeros = [sha256(label("empty"))];
  for (let depth = 1; depth <= 256; depth += 1) {
    zeros.push(sha256(Buffer.concat([label("node"), zeros[depth - 1], zeros[depth - 1]])));
  }
  const naiveRoot = (entries) => {
    const leaves = entries.map(([key, value]) => {
      const keyBytes = Buffer.from(serializeState(key));
      const valueBytes = Buffer.from(serializeState(value));
      const path = BigInt(`0x${sha256(Buffer.concat([label("path"), keyBytes])).toString("hex")}`);
      const leafHash = sha256(Buffer.concat([label("leaf"), keyBytes, valueBytes]));
      return { keyBytes, path, leafHash };
    });
    const walk = (rows, depth) => {
      if (!rows.length) return zeros[256 - depth];
      if (depth === 256) {
        assert.equal(rows.length, 1, "distinct keys must not collide on a 256-bit path");
        return rows[0].leafHash;
      }
      const bitPosition = BigInt(255 - depth);
      const left = [];
      const right = [];
      for (const row of rows) {
        if (((row.path >> bitPosition) & 1n) === 0n) left.push(row);
        else right.push(row);
      }
      return sha256(Buffer.concat([label("node"), walk(left, depth + 1), walk(right, depth + 1)]));
    };
    return walk(leaves, 0).toString("hex");
  };
  const entries = new Map();
  const cache = {};
  const compareRoots = () => {
    const rows = [...entries.entries()];
    const productionRoot = hashSparseMapV2(group, rows, cache).toString("hex");
    assert.equal(productionRoot, naiveRoot(rows));
  };
  compareRoots();
  for (let index = 0; index < 16; index += 1) {
    const randomKey = createHash("sha256").update(`deterministic-random-key-${index}`).digest("hex");
    entries.set(randomKey, String(index * 13 + 7));
    compareRoots();
  }
  for (let index = 0; index < 8; index += 1) {
    const randomKey = createHash("sha256").update(`deterministic-random-key-${index}`).digest("hex");
    entries.set(randomKey, `updated-${index}`);
    compareRoots();
  }
  for (let index = 4; index < 12; index += 1) {
    const randomKey = createHash("sha256").update(`deterministic-random-key-${index}`).digest("hex");
    entries.delete(randomKey);
    compareRoots();
  }
  assert.throws(() => hashSparseMapV2("unknown", [], cache), /unknown sparse state commitment group/);
});

test("SMT cache stores only compressed branch points", () => {
  const cache = {};
  hashSparseMapV2(
    "entitlements",
    [
      ["owner-a", "10"],
      ["owner-b", "20"],
    ],
    cache,
  );
  assert.equal(cache.sparse.entitlements.nodes.size, 1);
});

test("v2 root changes when an ordered historical list appends", () => {
  const before = fixtureState();
  const after = fixtureState();
  after.refundLedger = [{ listingId: "11".repeat(32), lotIndex: 0, valueAtomic: "1" }];
  assert.equal(hashStateV2(before), "bd76c748cfb3aaf10d51ec0982193615118f64e58d8bd3c359177443294d56af");
  assert.equal(hashStateV2(after), "ae8a2e8448d3534e49996a7971419e21169c5f02fe30eaa850f11d19b660d367");
  assert.notEqual(hashStateV2(before), hashStateV2(after));
});

test("incremental MMR frontier matches a fresh rebuild after append and rollback", () => {
  const state = fixtureState();
  const cache = {};
  const emptyRoot = hashStateV2(state, cache);
  state.refundLedger.push({
    listingId: "11".repeat(32),
    lotIndex: 0,
    valueAtomic: "1",
  });
  const appendedRoot = hashStateV2(state, cache);
  assert.equal(appendedRoot, hashStateV2({ ...state, refundLedger: [...state.refundLedger] }));
  state.refundLedger = [];
  assert.equal(hashStateV2(state, cache), emptyRoot);
});

test("MMR cache rejects same-length replacement and freezes committed leaves", () => {
  const state = fixtureState();
  const cache = {};
  state.refundLedger.push({ txid: "first", amount: "1" });
  hashStateV2(state, cache);
  const committedLeaf = state.refundLedger[0];
  assert.throws(() => state.refundLedger.pop(), TypeError);
  state.refundLedger = [{ txid: "replacement", amount: "1" }];
  assert.equal(hashStateV2(state, cache), hashStateV2(structuredClone(state)));
  assert.throws(() => {
    committedLeaf.amount = "2";
  }, TypeError);
});

test("MMR append entry freezes the leaf and advances the frontier before root calculation", () => {
  const state = fixtureState();
  const cache = {};
  const appended = appendStateMmrValue("refunds", state.refundLedger, {
    listingId: "11".repeat(32),
    lotIndex: 0,
    valueAtomic: "1",
  });
  assert.equal(Object.isFrozen(appended), true);
  const actualRoot = hashStateV2(state, cache);
  assert.equal(actualRoot, hashStateV2(structuredClone(state)));
  assert.equal(cache.mmr.refunds.count, 1);
  assert.equal(cache.mmr.refunds.lastItem, appended);
});

test("MMR cache detects same-length replacement and freezes appended leaves", () => {
  const state = fixtureState();
  const cache = {};
  state.refundLedger.push({
    listingId: "11".repeat(32),
    lotIndex: 0,
    valueAtomic: "1",
  });
  const cachedRoot = hashStateV2(state, cache);
  state.refundLedger = [
    {
      listingId: "22".repeat(32),
      lotIndex: 0,
      valueAtomic: "2",
    },
  ];
  assert.equal(hashStateV2(state, cache), hashStateV2(structuredClone(state)));
  assert.notEqual(hashStateV2(state, cache), cachedRoot);
  assert.throws(() => {
    state.refundLedger[0].valueAtomic = "3";
  }, TypeError);
});

test("listing metadata is committed even when it has no lots", () => {
  const empty = fixtureState();
  const listed = fixtureState();
  listed.listings = [{ id: "listing-a", refundPubkey: "02aa", lots: [] }];
  assert.notEqual(hashStateV2(empty), hashStateV2(listed));
});

test("duplicate sparse keys fail instead of overwriting a commitment", () => {
  const duplicateLot = fixtureState();
  duplicateLot.listings = [{ id: "listing-a", lots: [{ lotIndex: 0 }, { lotIndex: 0 }] }];
  assert.throws(() => hashStateV2(duplicateLot), /duplicate sparse state tree key in lots/);

  const duplicateDigestHeight = fixtureState();
  duplicateDigestHeight.nodes.digestConsensusByHeight = [
    { height: 7, root: "aa" },
    { height: 7, root: "bb" },
  ];
  assert.throws(() => hashStateV2(duplicateDigestHeight), /duplicate sparse state tree key in digest-consensus/);
});

test("incremental SMT root matches fresh insert, update, and delete rebuilds", () => {
  const state = fixtureState();
  const cache = {};
  const compareFresh = () => {
    assert.equal(hashStateV2(state, cache), hashStateV2(structuredClone(state)));
  };
  compareFresh();
  state.pendingEntitlements.push(["owner-a", "5"]);
  compareFresh();
  state.pendingEntitlements[0][1] = "8";
  compareFresh();
  state.pendingEntitlements.pop();
  compareFresh();
  assert.equal(hashStateV2(state), "bd76c748cfb3aaf10d51ec0982193615118f64e58d8bd3c359177443294d56af");
});

test("dirty sparse keys project exact current values and update only marked keys", () => {
  const state = fixtureState();
  const cache = {};
  const key = "owner-a";
  assert.throws(() => sparseValueFor("entitlements", key, state, state.nodes), /registered ledger lookup/);
  assert.throws(() => markStateKeyDirty(cache, "unknown", key), /unknown sparse/);
  cache.incrementalSparseGroups = new Set(["entitlements"]);
  hashStateV2(state, cache);
  state.pendingEntitlements.push([key, "10"]);
  markStateKeyDirty(cache, "entitlements", key);
  assert.equal(hashStateV2(state, cache), hashStateV2(structuredClone(state)));
  state.pendingEntitlements[0][1] = "11";
  markStateKeyDirty(cache, "entitlements", key);
  assert.equal(hashStateV2(state, cache), hashStateV2(structuredClone(state)));
  state.pendingEntitlements.length = 0;
  markStateKeyDirty(cache, "entitlements", key);
  assert.equal(hashStateV2(state, cache), hashStateV2(structuredClone(state)));
  assert.equal(cache.dirtySparseKeys.entitlements.size, 0);
});

test("each replay height matches a fresh v2 rebuild and chunked continuation", async () => {
  const blocks = Array.from({ length: 6 }, (_, height) => ({
    height,
    transactions: [],
  }));
  const full = await formalReplayMarketBlocks({ blocks, config });
  const fullRoots = full.stateRoots.map((row) => row.stateRoot);
  const fullInspection = await replayMarketBlocksWithTestConfiguration(
    { blocks, config },
    createValidatedTestConfiguration(config),
  );
  assert.equal(full.stateRoot, fullInspection.stateRoot);
  const appliedRoots = [];
  let initialLedger;
  let initialNodeLedger;
  for (const block of blocks) {
    const applied = await applyMarketBlock({
      block,
      config,
      initialLedger,
      initialNodeLedger,
    });
    appliedRoots.push(applied.stateRoot);
    initialLedger = applied.ledger;
    initialNodeLedger = applied.nodeLedger;
  }
  assert.deepEqual(appliedRoots, fullRoots);
  assert.deepEqual(
    fullInspection.stateRoots.map((row) => row.stateRoot),
    fullRoots,
  );
  const v1Roots = fullInspection.stateRoots.map((row) => hashState(row.state));
  assert.deepEqual(v1Roots, Array(6).fill("532ebd0ca67588cc6a7f50cebe3c2cfa10476025d86885c26a1bfb9c883a3106"));
  assert.deepEqual(fullRoots, Array(6).fill("7e91d9533a6d2bd54328ce4d8c4c0817e485a03041426fdf2a193f39e8bdd1a1"));
  for (const row of fullInspection.stateRoots) {
    assert.equal(hashStateV2(row.state), row.stateRoot);
  }

  for (const chunkSize of [1, 7, 200, blocks.length]) {
    let replayedLedger = null;
    let replayedNodeLedger = null;
    const replayedRoots = [];
    for (let startIndex = 0; startIndex < blocks.length; startIndex += chunkSize) {
      const chunkResult = await formalReplayMarketBlocks({
        blocks: blocks.slice(startIndex, startIndex + chunkSize),
        config,
        ...(replayedLedger ? { initialLedger: replayedLedger, initialNodeLedger: replayedNodeLedger } : {}),
      });
      replayedLedger = chunkResult.ledger;
      replayedNodeLedger = chunkResult.nodeLedger;
      replayedRoots.push(...chunkResult.stateRoots.map((row) => row.stateRoot));
    }
    assert.deepEqual(replayedRoots, fullRoots, `chunk size ${chunkSize} changed per-block roots`);
  }
});

test("formal replay has no historical replay entry point", async () => {
  const replay = await formalReplayMarketBlocks({ blocks: [], config });
  assert.deepEqual(replay.events, []);
});

test("test-only v1 benchmark replay roots each block with the legacy serializer", async () => {
  const blocks = Array.from({ length: 3 }, (_, height) => ({
    height,
    transactions: [],
  }));
  const replay = await replayMarketBlocksWithTestConfiguration(
    { blocks, config },
    createValidatedTestConfiguration(config),
    false,
    "v1-benchmark",
  );
  assert.deepEqual(
    replay.stateRoots.map((row) => row.stateRoot),
    replay.stateRoots.map((row) => hashState(row.state)),
  );
  assert.deepEqual(
    replay.stateRoots.map((row) => row.stateRoot),
    Array(3).fill("532ebd0ca67588cc6a7f50cebe3c2cfa10476025d86885c26a1bfb9c883a3106"),
  );
});

test("formal replay keeps per-block rows compact and projects full state only for the final result", async () => {
  const blocks = [0, 1, 2].map((height) => ({ height, transactions: [] }));
  const replay = await formalReplayMarketBlocks({ blocks, config });
  assert.deepEqual(
    replay.stateRoots.map((row) => Object.hasOwn(row, "state")),
    [false, false, false],
  );
  assert.equal(replay.state.mintedShares, 0);
  assert.equal(replay.stateRoot, replay.stateRoots.at(-1).stateRoot);
});

test("a resumed ledger must carry a canonical shieldedPoolAtomic within circulating supply", async () => {
  const config = { mint: {}, market: { opening_price_fallback_unit_price: 10 } };
  const base = (await replayMarketBlocksForTesting({ blocks: [{ height: 0, transactions: [] }], config })).ledger;
  for (const [value, pattern] of [
    ["1e3", /nonnegative decimal integer/],
    ["-5", /nonnegative decimal integer/],
    [String(BigInt(base.circulatingAtomic ?? 0n) + 1n), /exceeds circulatingAtomic/],
  ]) {
    await assert.rejects(
      replayMarketBlocksForTesting({ blocks: [], config, initialLedger: { ...base, shieldedPoolAtomic: value } }),
      pattern,
    );
  }
});

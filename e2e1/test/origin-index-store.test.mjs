// P2: the on-disk origin index gives the same replay as the in-memory Maps, through reorgs, a failed block, a crash in
// the middle of a block, and a backup restore; its row count and set hash match the Maps' rows.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { extractMarketBlocks } from "../src/market-chain-replay.mjs";
import { claimOwnerProofVerifierFor } from "../src/claim-owner-proof.mjs";
import { validateListingTerms, validateMultiListingBuyPayment } from "../src/market-listing-verifier.mjs";
import { verifyMintTransactionForTesting } from "../scripts/helpers/mint-verifier-testing.mjs";
import {
  verifyFixtureListingProof,
  verifyFixtureStakeProof,
  verifyFixtureTransferProof,
} from "../scripts/helpers/fixture-proof-verifiers.mjs";
import { M4_V28_STATE_ROOTS } from "../scripts/replay-root-vectors.mjs";
import { createMarketChainStateForTesting } from "../../packages/zsat-core/src/testing/market-chain-state.mjs";
import { createValidatedTestConfiguration } from "../../packages/zsat-core/src/testing/test-configuration.mjs";
import { createOriginIndexStore, originIndexCountersOf } from "../node-api/origin-index-store.mjs";

const FIXTURE = resolve(import.meta.dirname, "../fixtures/m4-one-fifth-v28");
const ROLLBACK_DEPTH = 50;

function attachPriorOutputPrevouts(blocks) {
  const unspent = new Map();
  for (const block of blocks) {
    for (const transaction of block.transactions) {
      for (const input of transaction.inputs ?? []) {
        if (input.coinbase === true || String(input.txid).toLowerCase() === "00".repeat(32)) continue;
        const outpoint = `${String(input.txid).toLowerCase()}:${input.vout}`;
        const output = unspent.get(outpoint);
        input.prevout = { sats: BigInt(output.sats), scriptHex: output.scriptHex };
        unspent.delete(outpoint);
      }
      for (const [vout, output] of (transaction.outputs ?? []).entries()) {
        unspent.set(`${String(transaction.txid).toLowerCase()}:${vout}`, output);
      }
    }
  }
}

async function loadFixture() {
  const config = JSON.parse(await readFile(resolve(FIXTURE, "config-mini.json"), "utf8"));
  const names = (await readdir(FIXTURE)).filter((file) => /^chain-\d{6}\.bin$/.test(file)).sort();
  const files = names.map((file) => ({ height: Number(file.slice(6, 12)), path: resolve(FIXTURE, file) }));
  const blocks = extractMarketBlocks(files, config.protocol.bitcoin_regtest_genesis_hash);
  attachPriorOutputPrevouts(blocks);
  return { config, blocks };
}

function chainOptions(config, testConfiguration, originIndexStore = null) {
  return {
    config,
    claimAware: true,
    prevoutSource: "block",
    ...(originIndexStore ? { originIndexStore } : {}),
    verifyClaimOwnerProof: claimOwnerProofVerifierFor("regtest"),
    verifyMint: async (context) =>
      verifyMintTransactionForTesting(
        {
          payload: Buffer.from(context.tx.zsat_payload_hex ?? context.tx.marketPayloadHex, "hex"),
          decodedPayload: context.payload,
          outputs: context.tx.outputs,
          config,
          mintedShares: context.mintedShares,
          mintSoldAtomic: context.mintSoldAtomic,
          txid: context.tx.txid,
          referralRewardOwnerPk: context.referralRewardOwnerPk,
        },
        testConfiguration,
      ),
    verifyStake: async (context) => verifyFixtureStakeProof({ payload: context.payload }),
    verifyTransfer: async (context) => verifyFixtureTransferProof({ payload: context.payload }),
    verifyListing: async (context) => {
      const terms = validateListingTerms({
        payload: context.payload,
        outputs: context.tx.outputs,
        config,
        listingHeight: context.block.height,
        allowedRefHeights: context.allowedRefHeights,
        priceAtRefHeight: context.priceAtRefHeight,
        ruleVersion: context.ruleVersion,
      });
      return terms.valid ? verifyFixtureListingProof({ payload: context.payload, config }) : terms;
    },
    verifyMultiBuy: async (context) =>
      validateMultiListingBuyPayment({
        payload: context.payload,
        tx: context.tx,
        listings: context.listings,
        config,
        referralContext: context.referralContext,
        grossSats: context.grossSats,
      }),
  };
}

// The in-memory index as store rows, and the checks that the store holds exactly those rows.
function memoryRows(ledger) {
  return [...ledger.originOutpoints].map(([outpoint, txid]) => ({
    outpoint,
    txid,
    originScriptHex: ledger.originsByTxid.get(txid).originScriptHex,
  }));
}

function assertSameIndex(store, ledger, label) {
  const meta = store.meta();
  const expected = originIndexCountersOf(ledger.originOutpoints, ledger.originsByTxid);
  assert.equal(meta.rowCount, expected.rowCount, `${label}: row count`);
  assert.equal(meta.setHash, expected.setHash, `${label}: set hash`);
  for (const [outpoint, txid] of ledger.originOutpoints) {
    assert.equal(store.originScriptOf(outpoint), ledger.originsByTxid.get(txid).originScriptHex, `${label}: row`);
  }
  assert.deepEqual(store.recomputeCounters(), { rowCount: meta.rowCount, setHash: meta.setHash }, `${label}: rows`);
}

test("the on-disk origin index replays M4 v28 like the Maps, through rollback and a failed block", async () => {
  const { config, blocks } = await loadFixture();
  const testConfiguration = createValidatedTestConfiguration(config);
  const directory = await mkdtemp(join(tmpdir(), "zsat-origin-store-"));
  const store = await createOriginIndexStore({ path: join(directory, "origin.sqlite"), fresh: true });
  try {
    const memory = await createMarketChainStateForTesting(chainOptions(config, testConfiguration), testConfiguration);
    const disk = await createMarketChainStateForTesting(
      chainOptions(config, testConfiguration, store),
      testConfiguration,
    );
    for (const block of blocks) {
      const [memoryRoot, diskRoot] = [await memory.apply(block), await disk.apply(block)];
      assert.equal(diskRoot.stateRoot, memoryRoot.stateRoot, `root at ${block.height}`);
    }
    assert.equal(disk.stateRoot, M4_V28_STATE_ROOTS.v2);
    assert.equal(Object.hasOwn(disk.ledger, "originOutpoints"), false);
    assert.equal(store.meta().height, blocks.at(-1).height);
    assertSameIndex(store, memory.ledger, "after replay");
    const fullMeta = store.meta();
    assert.ok(fullMeta.rowCount > 0);

    // A reorg: roll both back, compare, then reapply and reach the same rows and set hash as before.
    const target = blocks.at(-1).height - ROLLBACK_DEPTH;
    await memory.rollbackTo(target);
    await disk.rollbackTo(target);
    assert.equal(disk.stateRoot, memory.stateRoot);
    assert.equal(store.meta().height, target);
    assertSameIndex(store, memory.ledger, "after rollback");
    for (const block of blocks.slice(-ROLLBACK_DEPTH)) {
      await memory.apply(block);
      await disk.apply(block);
    }
    assert.deepEqual(store.meta(), fullMeta);

    // A failed block: its earlier transactions already touched the index when a later input has no prevout.
    const tip = blocks.at(-1);
    const failing = structuredClone({ ...blocks[blocks.length - ROLLBACK_DEPTH] });
    await memory.rollbackTo(failing.height - 1);
    await disk.rollbackTo(failing.height - 1);
    const metaBefore = store.meta();
    const broken = structuredClone(failing);
    broken.transactions.push({
      txid: "ee".repeat(32),
      inputs: [{ txid: "ef".repeat(32), vout: 0 }],
      outputs: [{ sats: 1, scriptHex: `5120${"11".repeat(32)}` }],
    });
    await assert.rejects(disk.apply(broken), /prevout .* is unavailable/);
    assert.deepEqual(store.meta(), metaBefore);
    assertSameIndex(store, memory.ledger, "after failed block");
    for (const block of blocks.slice(blocks.length - ROLLBACK_DEPTH)) {
      await memory.apply(block);
      await disk.apply(block);
    }
    assert.equal(disk.stateRoot, M4_V28_STATE_ROOTS.v2);
    assert.equal(tip.height, store.meta().height);
    assert.deepEqual(store.meta(), fullMeta);

    // A backup taken between blocks restores to the same meta, and verifyIndexMeta names each mismatch.
    const copyPath = join(directory, "copy.sqlite");
    await store.backupTo(copyPath);
    const copy = await createOriginIndexStore({ path: copyPath });
    assert.deepEqual(copy.meta(), fullMeta);
    assert.deepEqual(copy.verifyIndexMeta(fullMeta), { ok: true });
    assert.deepEqual(copy.verifyIndexMeta({ ...fullMeta, height: fullMeta.height - 1 }), {
      ok: false,
      reason: "HEIGHT_MISMATCH",
    });
    assert.deepEqual(copy.verifyIndexMeta({ ...fullMeta, rowCount: fullMeta.rowCount + 1 }), {
      ok: false,
      reason: "ROW_COUNT_MISMATCH",
    });
    assert.deepEqual(copy.verifyIndexMeta({ ...fullMeta, setHash: "00".repeat(32) }), {
      ok: false,
      reason: "SET_HASH_MISMATCH",
    });
    copy.close();

    // A row changed behind the store's back fails the open-time self-check.
    const raw = new DatabaseSync(copyPath);
    raw.exec("DELETE FROM origin_outputs WHERE outpoint = (SELECT outpoint FROM origin_outputs LIMIT 1)");
    raw.close();
    await assert.rejects(createOriginIndexStore({ path: copyPath }), /do not match their recorded row count/);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a process killed in the middle of a block leaves the last committed block on disk", async () => {
  const directory = await mkdtemp(join(tmpdir(), "zsat-origin-crash-"));
  const path = join(directory, "origin.sqlite");
  const storeUrl = new URL("../node-api/origin-index-store.mjs", import.meta.url).href;
  const script = `
    const { createOriginIndexStore } = await import(${JSON.stringify(storeUrl)});
    const store = await createOriginIndexStore({ path: ${JSON.stringify(path)}, fresh: true, baseHeight: 9 });
    store.beginBlock(10);
    store.track("${"aa".repeat(32)}:0", "${"aa".repeat(32)}", "0014${"11".repeat(20)}");
    store.commitBlock(10, "${"bb".repeat(32)}");
    store.beginBlock(11);
    for (let vout = 0; vout < 500; vout += 1) store.track("${"cc".repeat(32)}:" + vout, "${"cc".repeat(32)}", null);
    store.spend("${"aa".repeat(32)}:0");
    process.kill(process.pid, "SIGKILL");
  `;
  try {
    const killed = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
    assert.equal(killed.signal, "SIGKILL");
    const store = await createOriginIndexStore({ path });
    const meta = store.meta();
    assert.deepEqual([meta.height, meta.blockHash, meta.rowCount], [10, "bb".repeat(32), 1]);
    assert.equal(store.originScriptOf(`${"aa".repeat(32)}:0`), `0014${"11".repeat(20)}`);
    assert.equal(store.originScriptOf(`${"cc".repeat(32)}:0`), undefined);
    assert.equal(
      meta.setHash,
      originIndexCountersOf(
        new Map([[`${"aa".repeat(32)}:0`, "aa".repeat(32)]]),
        new Map([["aa".repeat(32), { originScriptHex: `0014${"11".repeat(20)}`, unspentOutputs: 1 }]]),
      ).setHash,
    );
    // The store continues from the committed block.
    store.beginBlock(11);
    store.commitBlock(11, "dd".repeat(32));
    assert.equal(store.meta().height, 11);
    store.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

// D1: drive the in-memory Maps and the store through the same core functions in the same block.
async function pairedIndexes(directory) {
  const { lookupOriginScript, registerOriginIndexStore, spendOriginOutput, trackOriginOutput } = await import(
    "../../packages/zsat-core/src/state/origin-index.mjs"
  );
  const store = await createOriginIndexStore({ path: join(directory, "paired.sqlite"), fresh: true });
  const memory = { originOutpoints: new Map(), originsByTxid: new Map() };
  const disk = {};
  registerOriginIndexStore(disk, store);
  const both = (operation) => {
    operation(memory);
    operation(disk);
  };
  return {
    store,
    memory,
    track: (outpoint, txid, script) =>
      both((ledger) => trackOriginOutput(ledger, outpoint, txid, { scriptHex: `5120${"77".repeat(32)}` }, script)),
    spend: (outpoint) => both((ledger) => spendOriginOutput(ledger, outpoint)),
    lookups: (outpoint) => [lookupOriginScript(memory, outpoint), lookupOriginScript(disk, outpoint)],
  };
}

test("D1: the store accepts every origin script the Maps accept and answers the same for each", async () => {
  const directory = await mkdtemp(join(tmpdir(), "zsat-origin-d1-"));
  const index = await pairedIndexes(directory);
  try {
    const scripts = [
      "",
      null,
      `0014${"11".repeat(20)}`,
      `5120${"22".repeat(32)}`,
      `76a914${"33".repeat(20)}88ac`,
      "6a",
      "ABCDEF",
      "not-hex",
    ];
    index.store.beginBlock(0);
    scripts.forEach((script, number) => {
      const txid = String(number).padStart(64, "a");
      index.track(`${txid}:0`, txid, script);
      index.track(`${txid}:1`, txid, script);
    });
    index.spend(`${String(1).padStart(64, "a")}:0`);
    index.spend("never-tracked:0");
    index.store.commitBlock(0, "bb".repeat(32));
    scripts.forEach((script, number) => {
      const txid = String(number).padStart(64, "a");
      assert.deepEqual(index.lookups(`${txid}:1`), [script, script], `script ${JSON.stringify(script)}`);
    });
    assert.deepEqual(index.lookups(`${String(1).padStart(64, "a")}:0`), [undefined, undefined]);
    assert.deepEqual(index.lookups("not an outpoint"), [undefined, undefined]);
    // "" and null are different rows, so they hash differently.
    const counters = originIndexCountersOf(index.memory.originOutpoints, index.memory.originsByTxid);
    assert.deepEqual({ rowCount: index.store.meta().rowCount, setHash: index.store.meta().setHash }, counters);
    assert.equal(counters.rowCount, scripts.length * 2 - 1);
    const swapped = new Map(index.memory.originsByTxid);
    const [emptyTxid, nullTxid] = [String(0).padStart(64, "a"), String(1).padStart(64, "a")];
    swapped.set(emptyTxid, { ...swapped.get(emptyTxid), originScriptHex: null });
    swapped.set(nullTxid, { ...swapped.get(nullTxid), originScriptHex: "" });
    assert.notEqual(originIndexCountersOf(index.memory.originOutpoints, swapped).setHash, counters.setHash);
  } finally {
    index.store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("D2: pruning runs inside the block and a block below the undo window cannot be undone", async () => {
  const directory = await mkdtemp(join(tmpdir(), "zsat-origin-d2-"));
  const store = await createOriginIndexStore({ path: join(directory, "d2.sqlite"), fresh: true });
  try {
    assert.throws(() => store.pruneUndoBelow(0), /outside a block/);
    for (let height = 0; height <= 4; height += 1) {
      store.beginBlock(height);
      // A two-block undo window, as the market undo window prunes it.
      store.pruneUndoBelow(height - 2 + 1);
      store.track(`${String(height).padStart(64, "c")}:0`, String(height).padStart(64, "c"), "0014");
      store.commitBlock(height, String(height).padStart(64, "d"));
    }
    store.undoBlock(4);
    store.undoBlock(3);
    assert.equal(store.meta().height, 2);
    assert.equal(store.meta().blockHash, String(2).padStart(64, "d"));
    assert.throws(() => store.undoBlock(2), /outside the undo window/);
    assert.equal(store.meta().rowCount, 3);
    // A pruning block that is discarded leaves the window as it was.
    store.beginBlock(3);
    store.pruneUndoBelow(5);
    store.discardOpenBlock();
    store.beginBlock(3);
    store.commitBlock(3, "ee".repeat(32));
    store.undoBlock(3);
    assert.equal(store.meta().height, 2);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("D3: fresh replaces only an origin index database, and the set hash covers unspent counts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "zsat-origin-d3-"));
  try {
    const other = join(directory, "not-an-index.sqlite");
    const foreign = new DatabaseSync(other);
    foreign.exec("CREATE TABLE important (value TEXT)");
    foreign.close();
    await assert.rejects(createOriginIndexStore({ path: other, fresh: true }), /not an origin index database/);
    const stillThere = new DatabaseSync(other);
    assert.ok(stillThere.prepare("SELECT name FROM sqlite_master WHERE name = 'important'").get());
    stillThere.close();

    const path = join(directory, "index.sqlite");
    const store = await createOriginIndexStore({ path, fresh: true });
    store.beginBlock(0);
    store.track(`${"ab".repeat(32)}:0`, "ab".repeat(32), "0014");
    store.track(`${"ab".repeat(32)}:1`, "ab".repeat(32), "0014");
    store.commitBlock(0, "cd".repeat(32));
    store.close();
    const reopened = await createOriginIndexStore({ path, fresh: true });
    assert.equal(reopened.meta().rowCount, 0);
    reopened.beginBlock(0);
    reopened.track(`${"ab".repeat(32)}:0`, "ab".repeat(32), "0014");
    reopened.commitBlock(0, "cd".repeat(32));
    reopened.close();
    const raw = new DatabaseSync(path);
    raw.exec("UPDATE origin_txs SET unspent = unspent + 1");
    raw.close();
    await assert.rejects(createOriginIndexStore({ path }), /do not match their recorded row count and set hash/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("D4: fresh recovers an empty file or a half-built index left by a crash", async () => {
  const directory = await mkdtemp(join(tmpdir(), "zsat-origin-d4-"));
  try {
    const empty = join(directory, "empty.sqlite");
    await writeFile(empty, "");
    const fromEmpty = await createOriginIndexStore({ path: empty, fresh: true, baseHeight: 4 });
    assert.equal(fromEmpty.meta().height, 4);
    fromEmpty.close();
    const halfBuilt = join(directory, "half.sqlite");
    const partial = new DatabaseSync(halfBuilt);
    partial.exec("CREATE TABLE origin_outputs (outpoint TEXT PRIMARY KEY, txid TEXT NOT NULL) WITHOUT ROWID");
    partial.close();
    const fromPartial = await createOriginIndexStore({ path: halfBuilt, fresh: true });
    assert.deepEqual([fromPartial.meta().height, fromPartial.meta().rowCount], [-1, 0]);
    fromPartial.close();
    // A database with any other table is still refused.
    const mixed = join(directory, "mixed.sqlite");
    const other = new DatabaseSync(mixed);
    other.exec("CREATE TABLE origin_outputs (outpoint TEXT); CREATE TABLE wallet (key TEXT)");
    other.close();
    await assert.rejects(createOriginIndexStore({ path: mixed, fresh: true }), /not an origin index database/);
    const notSqlite = join(directory, "notes.txt");
    await writeFile(notSqlite, "keep me");
    await assert.rejects(createOriginIndexStore({ path: notSqlite, fresh: true }), /not an origin index database/);
    assert.equal(await readFile(notSqlite, "utf8"), "keep me");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

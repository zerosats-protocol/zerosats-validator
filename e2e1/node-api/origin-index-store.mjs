// P2: the carrier origin index on disk (node:sqlite), so a mainnet node does not hold every Taproot output created
// since its start height in memory. Not part of the state root. The replay reaches it through the origin index store
// interface in packages/zsat-core/src/state/origin-index.mjs.
//
// Principle (Fable D1): this store must never reject an input the in-memory Maps accept, or every node using it would
// stop at a block the others pass. So it stores the Maps' own keys and values as exact text: the outpoint string, the
// creating txid string and the origin script string ("" and null kept apart), with no parsing beyond type checks.
//
// One SQLite transaction per block: beginBlock opens it (and prunes the undo window inside it), commitBlock writes the
// block's tip into the meta table and commits. Every change records its before and after rows in origin_undo at that
// height, so undoBlock reverts a committed block exactly; the undo window lives on disk.
//
// meta holds rowCount (rows in origin_outputs) and setHash: the sum modulo 2^256 of SHA-256 over every output row and
// every transaction row (including its unspent count). The sum depends only on the current rows, so a reorg, a full
// replay and a restored backup reach the same value. It detects local corruption and implementation drift in this
// node's own files; it cannot vouch for a snapshot from someone else, and it is not designed to resist an adversary
// choosing rows.
import { DatabaseSync, backup } from "node:sqlite";
import { createHash } from "node:crypto";
import { rm, stat } from "node:fs/promises";

export const ORIGIN_INDEX_FORMAT_VERSION = 2;
const OUTPUT_ROW_DOMAIN = Buffer.from("ZSAT-ORIGIN-INDEX-OUTPUT-v2\0", "utf8");
const TX_ROW_DOMAIN = Buffer.from("ZSAT-ORIGIN-INDEX-TX-v2\0", "utf8");
const SET_HASH_MODULUS = 1n << 256n;
// Undo record kinds.
const UNDO_OUTPUT = 1;
const UNDO_TX = 2;

function requireText(value, label) {
  if (typeof value !== "string") throw new TypeError(`origin index ${label} must be a string`);
  return value;
}

// The origin script the Maps hold: a string (possibly "") or null.
function requireScript(value) {
  if (value !== null && typeof value !== "string") throw new TypeError("origin script must be a string or null");
  return value;
}

function lengthPrefixed(text) {
  const bytes = Buffer.from(text, "utf8");
  const length = Buffer.alloc(4);
  length.writeUInt32LE(bytes.length);
  return [length, bytes];
}

function digestNumber(parts) {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part);
  return BigInt(`0x${hash.digest("hex")}`);
}

function outputRowHash(outpoint, txid) {
  return digestNumber([OUTPUT_ROW_DOMAIN, ...lengthPrefixed(outpoint), ...lengthPrefixed(txid)]);
}

// A presence byte keeps a null script apart from "".
function txRowHash(txid, script, unspent) {
  const count = Buffer.alloc(4);
  count.writeUInt32LE(unspent);
  const scriptParts = script === null ? [Buffer.from([0])] : [Buffer.from([1]), ...lengthPrefixed(script)];
  return digestNumber([TX_ROW_DOMAIN, ...lengthPrefixed(txid), ...scriptParts, count]);
}

function addHash(sum, value) {
  return (sum + value) % SET_HASH_MODULUS;
}

function subtractHash(sum, value) {
  return (sum - value + SET_HASH_MODULUS) % SET_HASH_MODULUS;
}

function hashHex(sum) {
  return sum.toString(16).padStart(64, "0");
}

/**
 * setHash and rowCount of an in-memory index (the ledger's originOutpoints and originsByTxid Maps), to compare with
 * this store.
 */
export function originIndexCountersOf(originOutpoints, originsByTxid) {
  let sum = 0n;
  for (const [outpoint, txid] of originOutpoints) sum = addHash(sum, outputRowHash(outpoint, txid));
  for (const [txid, entry] of originsByTxid) {
    sum = addHash(sum, txRowHash(txid, entry.originScriptHex ?? null, entry.unspentOutputs));
  }
  return { rowCount: originOutpoints.size, setHash: hashHex(sum) };
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS origin_outputs (outpoint TEXT PRIMARY KEY, txid TEXT NOT NULL) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS origin_txs (txid TEXT PRIMARY KEY, origin_script TEXT, unspent INTEGER NOT NULL)
    WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS origin_undo (
    height INTEGER NOT NULL, seq INTEGER NOT NULL, kind INTEGER NOT NULL, key TEXT NOT NULL,
    before_txid TEXT, before_script TEXT, before_unspent INTEGER,
    after_txid TEXT, after_script TEXT, after_unspent INTEGER,
    PRIMARY KEY (height, seq)) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS origin_heights (height INTEGER PRIMARY KEY, block_hash TEXT);
  CREATE TABLE IF NOT EXISTS origin_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

// Fable D3/D4: a fresh store deletes the file only when it is missing, empty, or a database whose tables all belong
// to the origin index (a database a crash left half-built has some origin_ tables and no origin_meta yet).
async function assertReplaceable(path) {
  let size;
  try {
    size = (await stat(path)).size;
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  if (size === 0) return;
  let tables = null;
  try {
    const existing = new DatabaseSync(path, { readOnly: true });
    try {
      tables = existing
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((row) => row.name);
    } finally {
      existing.close();
    }
  } catch {
    tables = null;
  }
  if (tables === null || !tables.every((name) => name.startsWith("origin_"))) {
    throw new Error(`refusing to replace ${path}: it is not an origin index database`);
  }
}

/**
 * Opens (fresh: recreates) the origin index database at an absolute path. A fresh store starts empty at baseHeight,
 * the height just below the first block it will receive; an existing one must have this format version and rows that
 * match its recorded rowCount and setHash (checked at open).
 */
export async function createOriginIndexStore({ path, fresh = false, baseHeight = -1 }) {
  if (typeof path !== "string" || !path.startsWith("/")) throw new TypeError("origin index path must be absolute");
  if (!Number.isSafeInteger(baseHeight) || baseHeight < -1) throw new TypeError("baseHeight must be -1 or more");
  if (fresh) {
    await assertReplaceable(path);
    for (const suffix of ["", "-journal", "-wal", "-shm"]) await rm(`${path}${suffix}`, { force: true });
  }
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL;");
  db.exec(SCHEMA);
  const statements = {
    getOutput: db.prepare("SELECT txid FROM origin_outputs WHERE outpoint = ?"),
    putOutput: db.prepare("INSERT OR REPLACE INTO origin_outputs (outpoint, txid) VALUES (?, ?)"),
    deleteOutput: db.prepare("DELETE FROM origin_outputs WHERE outpoint = ?"),
    getTx: db.prepare("SELECT origin_script, unspent FROM origin_txs WHERE txid = ?"),
    putTx: db.prepare("INSERT OR REPLACE INTO origin_txs (txid, origin_script, unspent) VALUES (?, ?, ?)"),
    deleteTx: db.prepare("DELETE FROM origin_txs WHERE txid = ?"),
    originOf: db.prepare(
      "SELECT t.origin_script AS script FROM origin_outputs o JOIN origin_txs t ON t.txid = o.txid WHERE o.outpoint = ?",
    ),
    addUndo: db.prepare(
      `INSERT INTO origin_undo (height, seq, kind, key, before_txid, before_script, before_unspent,
         after_txid, after_script, after_unspent) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ),
    undoRows: db.prepare("SELECT * FROM origin_undo WHERE height = ? ORDER BY seq DESC"),
    deleteUndo: db.prepare("DELETE FROM origin_undo WHERE height = ?"),
    pruneUndo: db.prepare("DELETE FROM origin_undo WHERE height < ?"),
    putHeight: db.prepare("INSERT OR REPLACE INTO origin_heights (height, block_hash) VALUES (?, ?)"),
    getHeight: db.prepare("SELECT height, block_hash FROM origin_heights WHERE height = ?"),
    deleteHeight: db.prepare("DELETE FROM origin_heights WHERE height = ?"),
    pruneHeights: db.prepare("DELETE FROM origin_heights WHERE height < ?"),
    getMeta: db.prepare("SELECT value FROM origin_meta WHERE key = ?"),
    putMeta: db.prepare("INSERT OR REPLACE INTO origin_meta (key, value) VALUES (?, ?)"),
    allOutputs: db.prepare("SELECT outpoint, txid FROM origin_outputs"),
    allTxs: db.prepare("SELECT txid, origin_script, unspent FROM origin_txs"),
  };

  function writeMeta(state) {
    statements.putMeta.run("format_version", String(ORIGIN_INDEX_FORMAT_VERSION));
    statements.putMeta.run("height", String(state.height));
    statements.putMeta.run("block_hash", state.blockHash ?? "");
    statements.putMeta.run("row_count", String(state.rowCount));
    statements.putMeta.run("set_hash", hashHex(state.setHash));
  }

  if (statements.getMeta.get("format_version") === undefined) {
    writeMeta({ height: baseHeight, blockHash: null, rowCount: 0, setHash: 0n });
  }
  const metaValue = (key) => statements.getMeta.get(key)?.value;
  if (Number(metaValue("format_version")) !== ORIGIN_INDEX_FORMAT_VERSION) {
    db.close();
    throw new Error(`origin index format ${metaValue("format_version")} is not ${ORIGIN_INDEX_FORMAT_VERSION}`);
  }
  let committed = {
    height: Number(metaValue("height")),
    blockHash: metaValue("block_hash") === "" ? null : metaValue("block_hash"),
    rowCount: Number(metaValue("row_count")),
    setHash: BigInt(`0x${metaValue("set_hash")}`),
  };
  // The block being written: its height, the next undo sequence number and the running rowCount and setHash.
  let open = null;

  function requireOpen() {
    if (!open) throw new Error("origin index change outside a block");
    return open;
  }

  // The lowest height whose undo rows are still kept; blocks below it cannot be undone.
  function undoFloor() {
    const value = statements.getMeta.get("undo_floor")?.value;
    return value === undefined ? -Infinity : Number(value);
  }

  function readTx(txid) {
    const row = statements.getTx.get(txid);
    return row ? { script: row.origin_script, unspent: Number(row.unspent) } : null;
  }

  function adjustTx(state, txid, before, after) {
    if (before) state.setHash = subtractHash(state.setHash, txRowHash(txid, before.script, before.unspent));
    if (after) state.setHash = addHash(state.setHash, txRowHash(txid, after.script, after.unspent));
  }

  function adjustOutput(state, outpoint, beforeTxid, afterTxid) {
    if (beforeTxid !== null) {
      state.rowCount -= 1;
      state.setHash = subtractHash(state.setHash, outputRowHash(outpoint, beforeTxid));
    }
    if (afterTxid !== null) {
      state.rowCount += 1;
      state.setHash = addHash(state.setHash, outputRowHash(outpoint, afterTxid));
    }
  }

  function writeOutput(outpoint, beforeTxid, afterTxid) {
    if (afterTxid !== null) statements.putOutput.run(outpoint, afterTxid);
    else statements.deleteOutput.run(outpoint);
    adjustOutput(open, outpoint, beforeTxid, afterTxid);
    statements.addUndo.run(
      open.height,
      open.seq++,
      UNDO_OUTPUT,
      outpoint,
      beforeTxid,
      null,
      null,
      afterTxid,
      null,
      null,
    );
  }

  function writeTx(txid, before, after) {
    if (after) statements.putTx.run(txid, after.script, after.unspent);
    else statements.deleteTx.run(txid);
    adjustTx(open, txid, before, after);
    statements.addUndo.run(
      open.height,
      open.seq++,
      UNDO_TX,
      txid,
      null,
      before?.script ?? null,
      before ? before.unspent : null,
      null,
      after?.script ?? null,
      after ? after.unspent : null,
    );
  }

  const store = {
    originScriptOf(outpoint) {
      const row = statements.originOf.get(requireText(outpoint, "outpoint"));
      return row ? row.script : undefined;
    },
    track(outpoint, txid, originScriptHex) {
      requireOpen();
      requireText(outpoint, "outpoint");
      requireText(txid, "txid");
      const script = requireScript(originScriptHex);
      const beforeTxid = statements.getOutput.get(outpoint)?.txid ?? null;
      writeOutput(outpoint, beforeTxid, txid);
      const beforeTx = readTx(txid);
      writeTx(txid, beforeTx, { script, unspent: (beforeTx?.unspent ?? 0) + 1 });
    },
    spend(outpoint) {
      requireOpen();
      const txid = statements.getOutput.get(requireText(outpoint, "outpoint"))?.txid;
      if (txid === undefined) return;
      const beforeTx = readTx(txid);
      if (!beforeTx || beforeTx.unspent < 1) throw new Error("CHAIN_SYNC_ERROR: origin index is inconsistent");
      writeOutput(outpoint, txid, null);
      writeTx(txid, beforeTx, beforeTx.unspent === 1 ? null : { ...beforeTx, unspent: beforeTx.unspent - 1 });
    },
    beginBlock(height) {
      if (open) throw new Error(`origin index block ${open.height} is still open`);
      if (height !== committed.height + 1) {
        throw new Error(`origin index is at height ${committed.height}; it cannot begin block ${height}`);
      }
      db.exec("BEGIN");
      open = { height, seq: 0, rowCount: committed.rowCount, setHash: committed.setHash };
    },
    commitBlock(height, blockHash) {
      const state = requireOpen();
      if (state.height !== height) throw new Error(`origin index block ${state.height} cannot commit ${height}`);
      const next = { height, blockHash: blockHash ?? null, rowCount: state.rowCount, setHash: state.setHash };
      statements.putHeight.run(height, next.blockHash);
      writeMeta(next);
      db.exec("COMMIT");
      committed = next;
      open = null;
    },
    discardOpenBlock() {
      if (!open) return;
      db.exec("ROLLBACK");
      open = null;
    },
    // Undoes the newest committed block (or discards the open one at that height).
    undoBlock(height) {
      if (open?.height === height) {
        store.discardOpenBlock();
        return;
      }
      if (open) throw new Error(`origin index block ${open.height} is open; cannot undo ${height}`);
      if (height !== committed.height) {
        throw new Error(`origin index is at height ${committed.height}; it cannot undo block ${height}`);
      }
      // Fable D2: a block below the retained undo window has no undo rows left; refuse instead of reverting nothing.
      if (height < undoFloor()) {
        throw new Error(`origin index keeps no undo for block ${height}; it is outside the undo window`);
      }
      db.exec("BEGIN");
      try {
        const state = { rowCount: committed.rowCount, setHash: committed.setHash };
        for (const row of statements.undoRows.all(height)) {
          if (Number(row.kind) === UNDO_OUTPUT) {
            if (row.before_txid !== null) statements.putOutput.run(row.key, row.before_txid);
            else statements.deleteOutput.run(row.key);
            adjustOutput(state, row.key, row.after_txid, row.before_txid);
            continue;
          }
          const before =
            row.before_unspent === null ? null : { script: row.before_script, unspent: Number(row.before_unspent) };
          const after =
            row.after_unspent === null ? null : { script: row.after_script, unspent: Number(row.after_unspent) };
          if (before) statements.putTx.run(row.key, before.script, before.unspent);
          else statements.deleteTx.run(row.key);
          adjustTx(state, row.key, after, before);
        }
        statements.deleteUndo.run(height);
        statements.deleteHeight.run(height);
        const previous = {
          height: height - 1,
          blockHash: statements.getHeight.get(height - 1)?.block_hash ?? null,
          rowCount: state.rowCount,
          setHash: state.setHash,
        };
        writeMeta(previous);
        db.exec("COMMIT");
        committed = previous;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    // Fable D2: runs inside the block's transaction, so a crash cannot leave the window pruned without the block.
    pruneUndoBelow(height) {
      requireOpen();
      if (height <= undoFloor()) return;
      statements.pruneUndo.run(height);
      statements.putMeta.run("undo_floor", String(height));
      // The block hash just below the window stays, so undoing the oldest retained block restores the tip hash.
      statements.pruneHeights.run(height - 1);
    },
    meta() {
      return {
        formatVersion: ORIGIN_INDEX_FORMAT_VERSION,
        height: committed.height,
        blockHash: committed.blockHash,
        rowCount: committed.rowCount,
        setHash: hashHex(committed.setHash),
      };
    },
    /** Compares a snapshot header with this store's committed meta; { ok: false, reason } names the first mismatch. */
    verifyIndexMeta({ formatVersion = ORIGIN_INDEX_FORMAT_VERSION, height, blockHash, rowCount, setHash }) {
      const current = store.meta();
      if (formatVersion !== current.formatVersion) return { ok: false, reason: "FORMAT_MISMATCH" };
      if (height !== current.height) return { ok: false, reason: "HEIGHT_MISMATCH" };
      if ((blockHash ?? null) !== current.blockHash) return { ok: false, reason: "HASH_MISMATCH" };
      if (rowCount !== current.rowCount) return { ok: false, reason: "ROW_COUNT_MISMATCH" };
      if (setHash !== current.setHash) return { ok: false, reason: "SET_HASH_MISMATCH" };
      return { ok: true };
    },
    /** Recomputes rowCount and setHash from every row; the open-time self-check compares them with the meta. */
    recomputeCounters() {
      const state = { rowCount: 0, setHash: 0n };
      for (const row of statements.allOutputs.iterate()) adjustOutput(state, row.outpoint, null, row.txid);
      for (const row of statements.allTxs.iterate()) {
        adjustTx(state, row.txid, null, { script: row.origin_script, unspent: Number(row.unspent) });
      }
      return { rowCount: state.rowCount, setHash: hashHex(state.setHash) };
    },
    assertIntegrity() {
      const recomputed = store.recomputeCounters();
      const current = store.meta();
      if (recomputed.rowCount !== current.rowCount || recomputed.setHash !== current.setHash) {
        throw new Error("origin index rows do not match their recorded row count and set hash");
      }
    },
    /** A consistent copy for a snapshot; only between blocks (the follower's mutation boundary). */
    async backupTo(destination) {
      if (open) throw new Error("origin index backup must run between blocks");
      await backup(db, destination);
    },
    close() {
      store.discardOpenBlock();
      db.close();
    },
  };
  store.assertIntegrity();
  return store;
}

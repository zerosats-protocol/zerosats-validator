import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRelayQuoteJournal } from "../node-api/relay-journal.mjs";

const snapshot = {
  quotes: [{ quote: { quoteId: "q-1" }, status: "cancelling" }],
  pendingNullifiers: [],
  advanceLedger: [],
};

test("a journal save is synced to disk before the rename and the directory after it", async () => {
  const calls = [];
  const fsOperations = {
    async open(path, flags, mode) {
      calls.push(flags === "wx" ? `open:temporary-file:${mode.toString(8)}` : `open:directory:${path}`);
      return {
        async writeFile(contents) {
          calls.push(`write:${contents}`);
        },
        async sync() {
          calls.push("fsync");
        },
        async close() {
          calls.push("close");
        },
      };
    },
    async rename(from, to) {
      calls.push(`rename:${to}`);
    },
  };
  const journal = createRelayQuoteJournal("/srv/zsat/relay-quotes.json", { fsOperations });
  await journal.save(snapshot);
  assert.deepEqual(calls, [
    "open:temporary-file:600",
    `write:${JSON.stringify({ version: 1, ...snapshot })}\n`,
    "fsync",
    "close",
    "rename:/srv/zsat/relay-quotes.json",
    "open:directory:/srv/zsat",
    "fsync",
    "close",
  ]);
});

test("a failed journal sync leaves the previous journal in place and no temporary file", async () => {
  const renamed = [];
  const removed = [];
  const fsOperations = {
    async open() {
      return {
        async writeFile() {},
        async sync() {
          throw new Error("EIO: i/o error, fsync");
        },
        async close() {},
      };
    },
    async rename(from, to) {
      renamed.push(to);
    },
    async unlink(path) {
      removed.push(path);
    },
  };
  const journal = createRelayQuoteJournal("/srv/zsat/relay-quotes.json", { fsOperations });
  await assert.rejects(journal.save(snapshot), /EIO: i\/o error, fsync/);
  assert.deepEqual(renamed, []);
  // The temporary file (it holds carrier keys) is removed, not left behind.
  assert.equal(removed.length, 1);
  assert.match(removed[0], /^\/srv\/zsat\/\.relay-quotes\.json\.[0-9a-f-]{36}\.tmp$/);
});

test("a saved journal file is private, round-trips and leaves no temporary file", async () => {
  const directory = await mkdtemp(join(tmpdir(), "relay-journal-file-"));
  try {
    const filePath = join(directory, "relay-quotes.json");
    const journal = createRelayQuoteJournal(filePath);
    await journal.save(snapshot);
    assert.equal((await stat(filePath)).mode & 0o777, 0o600);
    assert.equal(await readFile(filePath, "utf8"), `${JSON.stringify({ version: 1, ...snapshot })}\n`);
    assert.deepEqual(await journal.load(), { version: 1, ...snapshot });
    assert.deepEqual(await readdir(directory), ["relay-quotes.json"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

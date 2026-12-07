import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const execFile = promisify(execFileCallback);
const testDir = dirname(fileURLToPath(import.meta.url));
const e2eRoot = resolve(testDir, "..");
const diagnosticPath = join(e2eRoot, "scripts/diagnose-m3-replay-memory.mjs");
const fixturePath = join(e2eRoot, "fixtures/m3-strict-mini-final-v21");

test("completed M3 replays release full undo snapshots when callers retain results", { timeout: 600_000 }, async () => {
  const temporaryPath = join("/private/tmp", `zsv-m3-replay-memory-${process.pid}`);
  const { stdout } = await execFile(process.execPath, ["--expose-gc", diagnosticPath], {
    cwd: e2eRoot,
    env: {
      ...process.env,
      M3_DATADIR: join(temporaryPath, "data"),
      M3_DIAG_RETAIN_RESULTS: "1",
      M3_EVIDENCE_DIR: fixturePath,
      M3_REPLAY_WORK_DIR: join(temporaryPath, "work"),
      M3_SKIP_BITCOIND: "1",
    },
    maxBuffer: 8 * 1024 * 1024,
  });
  const heapDeltaMatch = stdout.match(/post-GC heap delta bytes: (-?\d+)/);
  assert.ok(heapDeltaMatch, "diagnostic reports the post-GC heap delta");
  const heapDeltaBytes = BigInt(heapDeltaMatch[1]);
  assert.ok(heapDeltaBytes < 30n * 1024n * 1024n, `post-GC heap delta was ${heapDeltaBytes} bytes`);

  const completedReplayLines = stdout.match(/undoRecords=0/g) ?? [];
  assert.equal(completedReplayLines.length, 5, "all five retained replay results omit rollback-only history");
  const compactRootLines = stdout.match(/projectedStateRoots=0 finalRootMatchesLastRoot=true/g) ?? [];
  assert.equal(compactRootLines.length, 5, "each compact replay keeps its final consensus root");
});

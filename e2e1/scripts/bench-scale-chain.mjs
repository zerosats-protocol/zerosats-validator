import { readdir } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";

const e2eRoot = resolve(import.meta.dirname, "..");
const fixture = resolve(e2eRoot, "fixtures/m4-one-fifth-v28");
const totalBlocks = (await readdir(fixture)).filter((name) => /^chain-\d{6}\.bin$/.test(name)).length;
const blockCounts = [Math.ceil(totalBlocks / 4), Math.ceil(totalBlocks / 2), totalBlocks];
const measurements = [];

function median(values) {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)];
}

function replay(blockCount, chunkSize) {
  const startedAt = performance.now();
  const replay = spawnSync(
    process.execPath,
    [
      resolve(e2eRoot, "scripts/replay_mini_market.mjs"),
      fixture,
      `--block-count=${blockCount}`,
      `--chunk-size=${chunkSize}`,
      "--v2-only-benchmark",
    ],
    {
      cwd: e2eRoot,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      env: { ...process.env, REPLAY_MEMORY_SAMPLING: "1" },
    },
  );
  if (replay.error) throw replay.error;
  if (replay.status !== 0) throw new Error(`replay failed at ${blockCount} blocks: ${replay.stderr}`);
  const summary = JSON.parse(replay.stdout.trim());
  return {
    elapsedMs: summary.replayElapsedMs,
    elapsedMsPerBlock: Number((summary.replayElapsedMs / blockCount).toFixed(4)),
    peakRssBytes: summary.peakMemoryBytes.rss,
    peakHeapUsedBytes: summary.peakMemoryBytes.heapUsed,
    stateRoot: summary.stateRoot,
    wallElapsedMs: Number((performance.now() - startedAt).toFixed(2)),
  };
}

for (const [mode, chunkSelector] of [
  ["one-shot", (blockCount) => blockCount],
  ["default-chunked", () => 200],
]) {
  for (const [index, blockCount] of blockCounts.entries()) {
    const chunkSize = chunkSelector(blockCount);
    replay(blockCount, chunkSize);
    const runs = [replay(blockCount, chunkSize), replay(blockCount, chunkSize), replay(blockCount, chunkSize)];
    const medianElapsedMs = median(runs.map((run) => run.elapsedMs));
    measurements.push({
      mode,
      scale: 2 ** index,
      blocks: blockCount,
      chunkSize,
      warmupExcluded: true,
      runs,
      medianElapsedMs,
      medianElapsedMsPerBlock: Number((medianElapsedMs / blockCount).toFixed(4)),
      peakRssBytes: Math.max(...runs.map((run) => run.peakRssBytes)),
      peakHeapUsedBytes: Math.max(...runs.map((run) => run.peakHeapUsedBytes)),
    });
  }
  const baseline = measurements.find((measurement) => measurement.mode === mode && measurement.scale === 1);
  for (const measurement of measurements.filter((entry) => entry.mode === mode)) {
    measurement.timeRatioVs1x = Number((measurement.medianElapsedMs / baseline.medianElapsedMs).toFixed(3));
  }
}
process.stdout.write(
  `${JSON.stringify({ fixture: "fixtures/m4-one-fifth-v28", warmupRunsPerLength: 1, measurements })}\n`,
);

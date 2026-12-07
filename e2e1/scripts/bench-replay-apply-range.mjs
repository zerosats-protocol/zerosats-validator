import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const e2eRoot = resolve(import.meta.dirname, "..");
const replayScript = resolve(e2eRoot, "scripts/replay_mini_market.mjs");
const fixture = resolve(e2eRoot, "fixtures/m4-one-fifth-v28");
const ranges = [
  { name: "1,500 prefix", start: 1500, count: 50 },
  { name: "3,300 prefix", start: 3300, count: 50 },
];

function median(values) {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)];
}

function measure(range) {
  const child = spawnSync(
    process.execPath,
    [
      replayScript,
      fixture,
      `--owned-apply-range-start=${range.start}`,
      `--owned-apply-range-count=${range.count}`,
      "--owned-apply-range-runs=4",
      "--chunk-size=200",
      "--v2-only-benchmark",
    ],
    {
      cwd: e2eRoot,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    },
  );
  if (child.error) throw child.error;
  if (child.status !== 0) throw new Error(`replay failed at ${range.name}: ${child.stderr}`);
  const output = JSON.parse(child.stdout.trim());
  if (!output.rootMatchesReplay || output.singleBlockApplyElapsedMs.length !== 3) {
    throw new Error(`owned apply verification failed at ${range.name}`);
  }
  return output.singleBlockApplyElapsedMs;
}

const measurements = [];
for (const range of ranges) {
  const runs = measure(range);
  const blockTimes = Array.from({ length: range.count }, (_, index) => median(runs.map((run) => run[index])));
  measurements.push({
    ...range,
    warmupExcluded: true,
    runs,
    medianPerBlockMs: median(blockTimes),
  });
}

const chainStart = measurements[0].medianPerBlockMs;
const chainTail = measurements[1].medianPerBlockMs;
process.stdout.write(
  `${JSON.stringify({
    fixture: "fixtures/m4-one-fifth-v28",
    measurements,
    tailToStartRatio: Number((chainTail / chainStart).toFixed(3)),
  })}\n`,
);

import { readdir } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const e2eRoot = resolve(scriptDirectory, "..");
const fixtureDirectory = resolve(e2eRoot, process.argv[2] ?? "fixtures/m3-strict-mini-final-v21");
const chainLength = (await readdir(fixtureDirectory)).filter((name) => /^chain-\d{6}\.bin$/.test(name)).length;
const blockCounts = [...new Set([Math.ceil(chainLength / 4), Math.ceil(chainLength / 2), chainLength])];
const measurements = [];

async function measure(blockCount, rootMode) {
  const rootModeArgument = rootMode === "v1" ? "--v1-only-benchmark" : "--v2-only-benchmark";
  const replay = spawnSync(
    process.execPath,
    [
      resolve(scriptDirectory, "replay_mini_market.mjs"),
      fixtureDirectory,
      `--block-count=${blockCount}`,
      rootModeArgument,
    ],
    { cwd: e2eRoot, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
  );
  if (replay.error) throw replay.error;
  if (replay.status !== 0) throw new Error(`${rootMode} replay failed at ${blockCount} blocks: ${replay.stderr}`);
  return JSON.parse(replay.stdout.trim());
}

for (const blockCount of blockCounts) {
  const v1Summary = await measure(blockCount, "v1");
  const v2Summary = await measure(blockCount, "v2");
  measurements.push({
    blocks: blockCount,
    v1ElapsedMs: v1Summary.replayElapsedMs,
    v1Root: v1Summary.stateRoot,
    v2ElapsedMs: v2Summary.replayElapsedMs,
    v2Root: v2Summary.stateRoot,
    v2OverV1Ratio: Number((v2Summary.replayElapsedMs / v1Summary.replayElapsedMs).toFixed(3)),
  });
}

const scaledMeasurements = measurements.map((measurement, index) => ({
  ...measurement,
  v1DurationRatioVsPrevious:
    index === 0 ? null : Number((measurement.v1ElapsedMs / measurements[index - 1].v1ElapsedMs).toFixed(3)),
  v2DurationRatioVsPrevious:
    index === 0 ? null : Number((measurement.v2ElapsedMs / measurements[index - 1].v2ElapsedMs).toFixed(3)),
}));
process.stdout.write(`${JSON.stringify({ fixture: fixtureDirectory, measurements: scaledMeasurements })}\n`);

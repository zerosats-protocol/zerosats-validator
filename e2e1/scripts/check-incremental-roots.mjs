import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { M3_V21_STATE_ROOTS, M4_V28_STATE_ROOTS } from "./replay-root-vectors.mjs";

const e2eRoot = resolve(import.meta.dirname, "..");
const replays = [
  {
    label: "M3 v21 regenerated chain",
    script: "scripts/replay_mini_market.mjs",
    args: ["fixtures/m3-strict-mini-final-v21"],
    expectedRoot: M3_V21_STATE_ROOTS.v2,
    expectedBlockCount: 6141,
  },
  {
    label: "M4 v28 regenerated chain",
    script: "scripts/replay_mini_market.mjs",
    args: ["fixtures/m4-one-fifth-v28"],
    expectedRoot: M4_V28_STATE_ROOTS.v2,
    expectedBlockCount: 3412,
  },
];

for (const replay of replays) {
  process.stdout.write(`Checking incremental roots: ${replay.label}\n`);
  const result = spawnSync(
    process.execPath,
    [resolve(e2eRoot, replay.script), ...replay.args, "--verify-incremental-roots"],
    {
      cwd: e2eRoot,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    process.stderr.write(result.stderr);
    throw new Error(`${replay.label} incremental-root check failed with exit status ${result.status}`);
  }
  const summary = JSON.parse(result.stdout.trim());
  if (summary.stateRoot !== replay.expectedRoot) {
    throw new Error(`${replay.label} final root changed: ${summary.stateRoot}`);
  }
  if (summary.blockCount !== replay.expectedBlockCount) {
    throw new Error(`${replay.label} checked ${summary.blockCount} blocks, expected ${replay.expectedBlockCount}`);
  }
  if (
    !Number.isSafeInteger(summary.incrementalRootsChecked) ||
    summary.incrementalRootsChecked < 1 ||
    summary.incrementalRootsChecked !== summary.blockCount
  ) {
    throw new Error(
      `${replay.label} incrementally checked ${summary.incrementalRootsChecked ?? 0} of ${summary.blockCount} blocks`,
    );
  }
  process.stdout.write(
    `${replay.label}: ${summary.incrementalRootsChecked}/${summary.blockCount} incremental roots, root ` +
      `${summary.stateRoot}\n`,
  );
}

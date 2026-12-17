import test from "node:test";
import assert from "node:assert/strict";
import { skipWhileRunning } from "../node-api/skip-while-running.mjs";

test("a call during a running task does nothing, and later calls run again, also after a failure", async () => {
  let runs = 0;
  let finish;
  const run = skipWhileRunning(async () => {
    runs += 1;
    await new Promise((resolve, reject) => {
      finish = { resolve, reject };
    });
  });
  const first = run();
  await run();
  assert.equal(runs, 1);
  finish.resolve();
  await first;
  const second = run();
  assert.equal(runs, 2);
  finish.reject(new Error("failed"));
  await assert.rejects(second, /failed/);
  const third = run();
  assert.equal(runs, 3);
  finish.resolve();
  await third;
});

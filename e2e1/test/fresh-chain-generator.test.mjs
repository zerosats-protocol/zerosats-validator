import test from "node:test";
import assert from "node:assert/strict";
import { generateFreshChainSchedule } from "../scripts/fresh-chain-schedule.mjs";

test("fresh-chain schedule is deterministic, complete, and seed-sensitive", () => {
  const a = generateFreshChainSchedule({ seed: "mini-001" }),
    b = generateFreshChainSchedule({ seed: "mini-001" });
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  assert.notEqual(JSON.stringify(a), JSON.stringify(generateFreshChainSchedule({ seed: "mini-002" })));
  assert.deepEqual(a.scale, { minters: 5, nodes: 3, operations: 50 });
  assert.equal(a.operationCount, 50);
  assert.equal(a.actions.filter((row) => row.type === "MINT").length, 5);
  assert.equal(a.actions.filter((row) => row.type === "STAKE").length, 3);
  assert.equal(a.actions.filter((row) => row.type === "CLAIM" && row.records === 50).length, 1);
  assert.ok(a.actions.filter((row) => row.type === "REORG").length >= 2);
  for (const row of a.actions) {
    if (row.minter) assert.ok(Number(row.minter.slice(7)) < 5);
    if (row.actor) assert.ok(Number(row.actor.slice(7)) < 5);
    if (row.recipient) assert.ok(Number(row.recipient.slice(7)) < 5);
  }
  assert.throws(() => generateFreshChainSchedule({ minters: 0 }), /positive/);
});

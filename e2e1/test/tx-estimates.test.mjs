import test from "node:test";
import assert from "node:assert/strict";
import { estimateTxFeeSats, estimateTxVsize, getConsensusParameters } from "../src/consensus.mjs";

const size = (type, params) => estimateTxVsize(type, params);

test("transaction vsize estimates match canonical carrier size calibrations", () => {
  assert.deepEqual(size("MINT", {}), { commitVsize: 153, revealVsize: 347, totalVsize: 500 });
  assert.deepEqual(size("CLAIM", { recordCount: 1 }), { commitVsize: 153, revealVsize: 494, totalVsize: 647 });
  assert.deepEqual(size("CLAIM", { recordCount: 5 }), { commitVsize: 153, revealVsize: 775, totalVsize: 928 });
  assert.deepEqual(size("CLAIM", { recordCount: 20 }), { commitVsize: 153, revealVsize: 1419, totalVsize: 1572 });
  assert.deepEqual(size("CLAIM", { recordCount: 50 }), { commitVsize: 153, revealVsize: 1902, totalVsize: 2055 });
  assert.deepEqual(size("LIST", { lotCount: 1 }), { commitVsize: 153, revealVsize: 528, totalVsize: 681 });
  assert.deepEqual(size("BUY", { lotCount: 1 }), { commitVsize: 153, revealVsize: 492, totalVsize: 645 });
  assert.deepEqual(size("BUY", { lotCount: 20 }), { commitVsize: 153, revealVsize: 865, totalVsize: 1018 });
  assert.deepEqual(size("BUY", { lotCount: 3, sellerCount: 2 }), {
    commitVsize: 153,
    revealVsize: 663,
    totalVsize: 816,
  });
  assert.deepEqual(size("CANCEL", {}), { commitVsize: 153, revealVsize: 267, totalVsize: 420 });
  assert.throws(() => size("BUY", { lotCount: 21 }), /integer in \[1, 20\]/);
});

test("estimates are not below actual vsize at every measured point (surplus at most 8 vB)", () => {
  const measuredCases = [
    ["MINT", {}, 347],
    ["CLAIM", { recordCount: 1 }, 494],
    ["CLAIM", { recordCount: 5 }, 775],
    ["CLAIM", { recordCount: 20 }, 1419],
    ["CLAIM", { recordCount: 50 }, 1902],
    ["LIST", { lotCount: 1 }, 528],
    ["LIST", { lotCount: 8 }, 955],
    ["BUY", { lotCount: 1 }, 492],
    ["BUY", { lotCount: 5 }, 571],
    ["BUY", { lotCount: 20 }, 865],
    ["BUY", { lotCount: 3, sellerCount: 2 }, 663],
    ["CANCEL", {}, 267],
  ];
  for (const [type, params, measuredVsize] of measuredCases) {
    const estimated = estimateTxVsize(type, params).revealVsize;
    assert.ok(estimated >= measuredVsize, `${type} estimate ${estimated} < measured ${measuredVsize}`);
    assert.ok(estimated - measuredVsize <= 8, `${type} estimate exceeds measured size by more than 8 vB`);
  }
  assert.equal(estimateTxVsize("LIST", { lotCount: 2 }).revealVsize, 590);
  assert.equal(estimateTxVsize("BUY", { lotCount: 2 }).revealVsize, 512);
});

test("fee estimates use integer arithmetic and ceil fractional satoshis", () => {
  assert.deepEqual(estimateTxFeeSats("CANCEL", {}, "1.1"), {
    commitFeeSats: 169n,
    revealFeeSats: 294n,
    totalFeeSats: 463n,
  });
  assert.equal(estimateTxFeeSats("MINT", {}, 2n).totalFeeSats, 1_000n);
  assert.throws(() => estimateTxFeeSats("MINT", {}, 0), /positive/);
});

test("price policy parameters are exposed through the consensus view", () => {
  const params = getConsensusParameters("regtest");
  assert.equal(params.PRICE_EVAL_INTERVAL_BLOCKS, 6);
  assert.equal(params.PRICE_NO_BUYER_TIMEOUT_BLOCKS, 36);
  assert.deepEqual(params.PRICE_TICK_FIXED_INTERVALS[0], { start: 1, end: 20, step: 1 });
  assert.equal(Object.isFrozen(params), true);
});

import test from "node:test";
import assert from "node:assert/strict";
import {
  decadeScale,
  isTick,
  nextTick,
  prevTick,
  tickDistance,
  tickOrdinal,
  lotAmountSats,
} from "../src/price-ticks.mjs";
import { priceFromBigInt, priceToBigInt } from "../../packages/zsat-core/src/rules/price-int.mjs";

test("consensus price boundaries keep Number APIs over exact BigInt tick arithmetic", () => {
  const cases = [
    { price: 10, ordinal: 9n, next: 11 },
    { price: 20, ordinal: 19n, next: 22 },
    { price: 22, ordinal: 20n, next: 24 },
    { price: 40, ordinal: 29n, next: 42 },
  ];
  for (const { price, ordinal, next } of cases) {
    assert.equal(priceToBigInt(price), BigInt(price));
    assert.equal(BigInt(tickOrdinal(price)), ordinal);
    assert.equal(nextTick(price), next);
    assert.equal(priceFromBigInt(BigInt(next)), next);
  }
  assert.throws(() => priceToBigInt(Number.MAX_SAFE_INTEGER + 1), /safe integer/);
  assert.throws(() => priceFromBigInt(BigInt(Number.MAX_SAFE_INTEGER) + 1n), /safe integer/);
});

test("large price decade and tick boundaries use deterministic integer scaling", () => {
  const cases = [
    { price: 1_000, scale: 1_000, probe: 1_000, ordinal: 76, next: 1_100, prev: 950 },
    { price: 9_999, scale: 1_000, probe: 9_500, ordinal: 107, next: 10_000, prev: 9_000 },
    { price: 10_000, scale: 10_000, probe: 10_000, ordinal: 108, next: 11_000, prev: 9_500 },
    { price: 999_999, scale: 100_000, probe: 950_000, ordinal: 171, next: 1_000_000, prev: 900_000 },
    { price: 1e15, scale: 1e15, probe: 1e15, ordinal: 460, next: 1.1e15, prev: 950_000_000_000_000 },
  ];
  for (const item of cases) {
    assert.equal(decadeScale(item.price), item.scale);
    assert.equal(tickOrdinal(item.probe), item.ordinal);
    assert.equal(nextTick(item.price), item.next);
    assert.equal(prevTick(item.probe), item.prev);
  }
});

test("tick intervals cross all specified boundaries in both directions", () => {
  for (const [left, right] of [
    [19, 20],
    [49, 50],
    [99, 100],
    [199, 200],
    [499, 500],
    [999, 1000],
    [1999, 2000],
  ]) {
    assert.equal(nextTick(left), right);
    assert.equal(isTick(right), true);
  }
  assert.equal(nextTick(200), 225);
  assert.equal(prevTick(200), 190);
  assert.deepEqual(
    [prevTick(20), prevTick(50), prevTick(100), prevTick(500), prevTick(1000), prevTick(2000)],
    [19, 48, 95, 475, 950, 1900],
  );
});

test("tick validity and distance count actual adjacent prices", () => {
  assert.equal(isTick(22), true);
  assert.equal(isTick(21), false);
  assert.equal(isTick(0), false);
  assert.equal(tickDistance(190, 225), 2);
  assert.equal(tickDistance(2000, 5000), 12);
  assert.equal(tickDistance(1100, 950), 2);
  assert.equal(nextTick(201), 225);
  assert.throws(() => prevTick(201), /tick/);
  assert.throws(() => tickDistance(201, 225), /tick/);
});

test("lot gross sats round fractional sats upward using integer arithmetic", () => {
  assert.equal(lotAmountSats(24, "90000000000000"), 21_600_000n);
  assert.equal(lotAmountSats(125, "100000001"), 126n);
  assert.equal(lotAmountSats(1, "1"), 1n);
  assert.throws(() => lotAmountSats(120, "-1"), /amount/);
});

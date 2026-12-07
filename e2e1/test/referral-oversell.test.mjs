import test from "node:test";
import assert from "node:assert/strict";
import { replayMintEvents } from "../src/referral-oversell.mjs";
import {
  MINT_BASE_SATS_PER_SHARE,
  REFERRAL_REWARD_ATOMIC_PER_SHARE,
} from "../../packages/zsat-core/src/params/consensus.mjs";

const event = (height, txIndex, txid, overrides = {}) => ({
  height,
  txIndex,
  txid,
  payer: "btc-A",
  referrer: null,
  requestedShares: 1,
  paidShares: 1,
  treasurySats: 90_000,
  paymentSats: 90_000,
  ...overrides,
});

test("default sats per share matches the core mint base price", () => {
  const result = replayMintEvents(
    [
      event(1, 0, "default-price", {
        treasurySats: 90_000,
        paymentSats: 90_000,
      }),
    ],
    { maxShares: 1 },
  );

  assert.equal(MINT_BASE_SATS_PER_SHARE, 90_000n);
  assert.equal(result.events[0].accepted, true);
});

test("first non-null referral binds payer for lifetime; earlier unbound mints stay unreferrered", () => {
  const r = replayMintEvents(
    [event(10, 0, "a"), event(11, 0, "b", { referrer: "ref-X" }), event(12, 0, "c", { referrer: "ref-X" })],
    { maxShares: 10 },
  );
  assert.deepEqual(
    r.events.map((x) => [x.accepted, x.referrerCreditShares]),
    [
      [true, 0],
      [true, 1],
      [true, 1],
    ],
  );
  assert.equal(r.bindings["btc-A"], "ref-X");
});

test("omitted or conflicting referral after binding still credits the bound referrer", () => {
  const r = replayMintEvents(
    [
      event(1, 0, "a", { referrer: "ref-X" }),
      event(2, 0, "b"),
      event(3, 0, "c", { referrer: "ref-Y" }),
      event(4, 0, "d", { referrer: "ref-X" }),
    ],
    { maxShares: 10 },
  );
  assert.deepEqual(
    r.events.map((x) => [x.accepted, x.referrer, x.referrerCreditAtomic]),
    [
      [true, "ref-X", REFERRAL_REWARD_ATOMIC_PER_SHARE.toString()],
      [true, "ref-X", REFERRAL_REWARD_ATOMIC_PER_SHARE.toString()],
      [true, "ref-X", REFERRAL_REWARD_ATOMIC_PER_SHARE.toString()],
      [true, "ref-X", REFERRAL_REWARD_ATOMIC_PER_SHARE.toString()],
    ],
  );
});

test("first input payer controls binding for multi-input event", () => {
  const r = replayMintEvents(
    [
      event(1, 0, "a", {
        inputAddresses: ["first", "second"],
        referrer: "ref-X",
      }),
    ],
    {
      maxShares: 10,
    },
  );
  assert.equal(r.bindings.first, "ref-X");
  assert.equal(r.bindings.second, undefined);
});

test("oversell assignment is deterministic by height then transaction index and partially fills the last mint", () => {
  const events = [
    event(3, 1, "late", {
      requestedShares: 2,
      paidShares: 2,
      treasurySats: 180_000,
      paymentSats: 180_000,
      referrer: "ref-R",
    }),
    event(3, 0, "early", {
      requestedShares: 2,
      paidShares: 2,
      treasurySats: 180_000,
      paymentSats: 180_000,
    }),
  ];
  const a = replayMintEvents(events, {
    maxShares: 3,
    oversellPolicy: "partial_fill_no_refund_record_overpayment",
  });
  assert.deepEqual(
    a.events.map((x) => [x.txid, x.accepted, x.acceptedShares]),
    [
      ["early", true, 2],
      ["late", true, 1],
    ],
  );
  assert.equal(a.oversellSats, 90_000);
  assert.equal(a.events[1].referrerCreditAtomic, REFERRAL_REWARD_ATOMIC_PER_SHARE.toString());
  assert.equal(a.events[1].buyerCredits, 5);
  assert.throws(
    () =>
      replayMintEvents(events, {
        maxShares: 3,
        oversellPolicy: "whole_transaction_invalid_no_refund_record_overpayment",
      }),
    /unsupported for v1/,
  );
});

test("3x4 same-block allocation at cap 10 is 4/4/2 and next-block mint is fully overpaid", () => {
  const r = replayMintEvents(
    [
      event(1, 3, "c", {
        requestedShares: 4,
        paidShares: 4,
        paymentSats: 360_000,
        referrer: "R",
      }),
      event(1, 1, "a", {
        requestedShares: 4,
        paidShares: 4,
        paymentSats: 360_000,
        referrer: "R",
      }),
      event(1, 2, "b", {
        requestedShares: 4,
        paidShares: 4,
        paymentSats: 360_000,
        referrer: "R",
      }),
      event(2, 1, "d", {
        requestedShares: 1,
        paidShares: 1,
        paymentSats: 90_000,
        referrer: "R",
      }),
    ],
    { maxShares: 10 },
  );
  assert.deepEqual(
    r.events.map((x) => [x.txid, x.acceptedShares, x.overpaymentSats]),
    [
      ["a", 4, 0],
      ["b", 4, 0],
      ["c", 2, 180_000],
      ["d", 0, 115_000],
    ],
  );
  assert.equal(r.mintedShares, 10);
  assert.equal(r.oversellSats, 295_000);
  assert.equal(r.events[2].referrerCreditAtomic, (2n * REFERRAL_REWARD_ATOMIC_PER_SHARE).toString());
});

test("cutoff freezes minting at cutoff height and later payments are tracked as unpaid", () => {
  const r = replayMintEvents([event(10, 0, "a"), event(11, 0, "b")], {
    maxShares: 10,
    cutoffHeight: 10,
  });
  assert.equal(r.events[1].accepted, false);
  assert.equal(r.events[1].reason, "mint cutoff reached");
  assert.equal(r.unpaidSats, 90_000);
});

import test from "node:test";
import assert from "node:assert/strict";
import { selectNotes } from "../wallet-api/select-notes.mjs";

const ZSAT = 100_000_000n;
const note = (zsat, commitment, spent = false) => ({
  valueAtomic: (BigInt(zsat) * ZSAT).toString(),
  commitment,
  spent,
});

test("one note that covers the amount is the smallest such note", () => {
  const notes = [note(80_000, "1"), note(30_000, "2"), note(50_000, "3")];
  assert.deepEqual(selectNotes({ notes, amountAtomic: 40_000n * ZSAT }), {
    step: "SPEND",
    inputs: [notes[2]],
    stepsAfterThis: 0,
  });
});

test("two notes are used together when no single note covers the amount", () => {
  const notes = [note(60_000, "1"), note(50_000, "2"), note(10_000, "3")];
  const plan = selectNotes({ notes, amountAtomic: 100_000n * ZSAT });
  assert.equal(plan.step, "SPEND");
  assert.deepEqual(plan.inputs, [notes[0], notes[1]]);
});

test("five 20,000 ZSAT notes reach a 100,000 ZSAT STAKE in three merges, planned one step at a time", () => {
  let notes = ["a", "b", "c", "d", "e"].map((commitment) => note(20_000, commitment));
  const steps = [];
  for (;;) {
    const plan = selectNotes({ notes, amountAtomic: 100_000n * ZSAT });
    steps.push([plan.step, plan.stepsAfterThis]);
    if (plan.step === "SPEND") break;
    // The self-transfer spends both inputs and creates their sum as one new note.
    const merged = note(
      plan.inputs.reduce((sum, input) => sum + BigInt(input.valueAtomic), 0n) / ZSAT,
      `m${steps.length}`,
    );
    notes = [...notes.map((row) => (plan.inputs.includes(row) ? { ...row, spent: true } : row)), merged];
  }
  assert.deepEqual(steps, [
    ["MERGE", 3],
    ["MERGE", 2],
    ["MERGE", 1],
    ["SPEND", 0],
  ]);
});

test("spent notes and notes of unknown state are never selected; too little is INSUFFICIENT_ZSAT", () => {
  const notes = [note(90_000, "1", true), { ...note(90_000, "2"), spent: "unknown" }, note(10_000, "3")];
  assert.throws(() => selectNotes({ notes, amountAtomic: 20_000n * ZSAT }), {
    code: "INSUFFICIENT_ZSAT",
    availableAtomic: (10_000n * ZSAT).toString(),
  });
});

test("credits the spend pays are covered by the chosen notes too, merging when the values alone would do", () => {
  const notes = [
    { ...note(80_000, "1"), credits: "0" },
    { ...note(10_000, "2"), credits: "1" },
    { ...note(10_000, "3"), credits: "1" },
  ];
  // 80,000 ZSAT covers the value but holds no credits: the 80,000 note and one credit note are taken together.
  const plan = selectNotes({ notes, amountAtomic: 50_000n * ZSAT, creditsNeeded: 1 });
  assert.equal(plan.step, "SPEND");
  assert.deepEqual(plan.inputs, [notes[0], notes[1]]);
  assert.throws(() => selectNotes({ notes, amountAtomic: 1n, creditsNeeded: 3 }), {
    code: "INSUFFICIENT_CREDITS",
    availableCredits: "2",
  });
  // Numeric values are accepted as safe integers.
  assert.equal(
    selectNotes({ notes: [{ valueAtomic: 500, credits: 0, spent: false }], amountAtomic: 400n }).step,
    "SPEND",
  );
});

test("credits held in a note without ZSAT pay for a spend, next to the note that carries the amount", () => {
  // Signet 2026-11-20: a wallet with ZSAT in one note and its three vouchers in a voucher-only note could not make a
  // full-privacy transfer (INSUFFICIENT_CREDITS).
  const zsatNote = { ...note(50_000, "1"), credits: "0" };
  const voucherNote = { valueAtomic: "0", commitment: "2", spent: false, credits: "3" };
  const plan = selectNotes({ notes: [zsatNote, voucherNote], amountAtomic: 1_000n * ZSAT, creditsNeeded: 1 });
  assert.equal(plan.step, "SPEND");
  assert.deepEqual(plan.inputs, [zsatNote, voucherNote]);
  // Exactly the credits the notes hold is enough; one more is not.
  assert.equal(selectNotes({ notes: [zsatNote, voucherNote], amountAtomic: ZSAT, creditsNeeded: 3 }).step, "SPEND");
  assert.throws(() => selectNotes({ notes: [zsatNote, voucherNote], amountAtomic: ZSAT, creditsNeeded: 4 }), {
    code: "INSUFFICIENT_CREDITS",
    availableCredits: "3",
  });
});

test("a note without ZSAT is left alone when the spend pays no credits", () => {
  const zsatNotes = [note(30_000, "1"), note(30_000, "2")];
  const voucherNote = { valueAtomic: "0", commitment: "3", spent: false, credits: "5" };
  const plan = selectNotes({ notes: [...zsatNotes, voucherNote], amountAtomic: 50_000n * ZSAT });
  assert.deepEqual(plan, { step: "SPEND", inputs: zsatNotes, stepsAfterThis: 0 });
  // It adds nothing to the spendable amount either.
  assert.throws(() => selectNotes({ notes: [voucherNote], amountAtomic: ZSAT }), {
    code: "INSUFFICIENT_ZSAT",
    availableAtomic: "0",
  });
});

test("when the two largest notes lack the credits, the covering pair with the least ZSAT is taken", () => {
  const notes = [
    { ...note(90_000, "1"), credits: "0" },
    { ...note(40_000, "2"), credits: "0" },
    { ...note(20_000, "3"), credits: "2" },
    { valueAtomic: "0", commitment: "4", spent: false, credits: "2" },
  ];
  // 40,000 + the voucher-only note covers 30,000 ZSAT and 2 credits with less ZSAT than any other pair.
  const plan = selectNotes({ notes, amountAtomic: 30_000n * ZSAT, creditsNeeded: 2 });
  assert.deepEqual(plan, { step: "SPEND", inputs: [notes[1], notes[3]], stepsAfterThis: 0 });
});

test("when no two notes are enough, the merge count allows for a second input that brings the credits", () => {
  const notes = [
    { ...note(40_000, "1"), credits: "0" },
    { ...note(40_000, "2"), credits: "0" },
    { ...note(40_000, "3"), credits: "0" },
    { valueAtomic: "0", commitment: "4", spent: false, credits: "1" },
  ];
  // 100,000 ZSAT needs all three ZSAT notes (two merges); the voucher note then joins the merged note in the spend.
  const plan = selectNotes({ notes, amountAtomic: 100_000n * ZSAT, creditsNeeded: 1 });
  assert.deepEqual(plan, { step: "MERGE", inputs: [notes[0], notes[1]], stepsAfterThis: 2 });
});

test("a note listed twice counts once and is never chosen as both inputs", () => {
  const first = note(60_000, "1");
  const notes = [first, { ...first }, note(10_000, "2")];
  assert.throws(() => selectNotes({ notes, amountAtomic: 100_000n * ZSAT }), {
    code: "INSUFFICIENT_ZSAT",
    availableAtomic: (70_000n * ZSAT).toString(),
  });
  const plan = selectNotes({ notes, amountAtomic: 65_000n * ZSAT });
  assert.equal(plan.step, "SPEND");
  assert.deepEqual(
    plan.inputs.map((input) => input.commitment),
    ["1", "2"],
  );
});

test("an amount given as an unsafe Number is refused", () => {
  assert.throws(
    () => selectNotes({ notes: [note(1, "1")], amountAtomic: 2 ** 60 }),
    /amountAtomic must be a non-negative integer/,
  );
});

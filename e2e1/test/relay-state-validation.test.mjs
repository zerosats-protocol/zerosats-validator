import test from "node:test";
import assert from "node:assert/strict";
import { createRelayCurrentStateValidator } from "../node-api/relay-state-validation.mjs";

const quote = {
  operation: "TRANSFER",
  commit: { inputs: [{ txid: "22".repeat(32), vout: 1 }] },
  reveal: { inputs: [{ txid: "33".repeat(32), vout: 2 }] },
};

function makeValidator({ noteRoots = ["7"], spent = [], unspent = [true, true] } = {}) {
  const calls = [];
  const follower = {
    read: async (reader) => reader({ ledger: { knownNoteRoots: new Set(noteRoots), spentNullifiers: new Set(spent) } }),
  };
  const rpc = {
    call: async (method, params) => {
      calls.push({ method, params });
      return unspent[calls.length - 1] ? { value: "0.001" } : null;
    },
  };
  return { validate: createRelayCurrentStateValidator({ follower, rpc }), calls };
}

test("relay current-state validation checks the note and every reserved funding input", async () => {
  const { validate, calls } = makeValidator();
  const result = await validate({ payload: { root: "7", nullifiers: ["8"] }, quote });

  assert.deepEqual(result, { valid: true });
  assert.deepEqual(calls, [
    { method: "gettxout", params: ["22".repeat(32), 1, true] },
    { method: "gettxout", params: ["33".repeat(32), 2, true] },
  ]);
});

test("relay current-state validation rejects a LIST note root or spent nullifier", async () => {
  const staleRoot = await makeValidator({ noteRoots: [] }).validate({
    payload: { root: "7", nullifiers: ["8"] },
    quote: { ...quote, operation: "LIST" },
  });
  assert.deepEqual(staleRoot, { valid: false, code: "UNKNOWN_NOTE_ROOT" });

  const spentNullifier = await makeValidator({ spent: ["8"] }).validate({
    payload: { root: "7", nullifiers: ["8"] },
    quote: { ...quote, operation: "LIST" },
  });
  assert.deepEqual(spentNullifier, { valid: false, code: "NULLIFIER_ALREADY_SPENT" });
});

test("relay current-state validation rejects a spent funding input before signing", async () => {
  const { validate, calls } = makeValidator({ unspent: [true, false] });
  const result = await validate({ payload: { root: "7", nullifiers: ["8"] }, quote });

  assert.deepEqual(result, { valid: false, code: "RELAY_FUNDING_INPUT_SPENT" });
  assert.equal(calls.length, 2);
});

test("relay current-state validation verifies LIST anchor indexes and exact anchor outputs", async () => {
  const listQuote = {
    ...quote,
    operation: "LIST",
    lotCount: 1,
    reveal: {
      ...quote.reveal,
      outputs: [
        { scriptHex: `5120${"44".repeat(32)}`, amountSats: "330" },
        { scriptHex: "51024e73", amountSats: "240" },
        { scriptHex: `5120${"55".repeat(32)}`, amountSats: "1000" },
      ],
    },
  };
  const { validate } = makeValidator();
  const valid = await validate({
    payload: { noteRoot: "7", nullifiers: ["8"], anchorOutputIndexes: [0] },
    quote: listQuote,
  });
  assert.deepEqual(valid, { valid: true });

  const invalid = await makeValidator().validate({
    payload: { noteRoot: "7", nullifiers: ["8"], anchorOutputIndexes: [2] },
    quote: listQuote,
  });
  assert.deepEqual(invalid, { valid: false, code: "LIST_ANCHORS_INVALID" });
});

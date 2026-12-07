import test from "node:test";
import assert from "node:assert/strict";
import {
  buildRelayedTransactionDraft,
  cancelRelayQuote,
  requestRelayQuote,
  submitRelayedTransaction,
} from "../wallet-api/index.mjs";
import { transferHbody } from "../wallet-api/shared.mjs";

const outputs = [
  { scriptHex: "51024e73", amountSats: "240" },
  { scriptHex: `0014${"22".repeat(20)}`, amountSats: "10000" },
];
const quote = {
  quoteId: "quote-1",
  operation: "TRANSFER",
  expiresAt: 5000,
  totalVsize: 300,
  feeRateSatPerVb: "2",
  requiredVouchers: "1",
  nodePayoutScriptHex: `0014${"33".repeat(20)}`,
  commit: { vsize: 100, feeSats: "200", inputs: [] },
  reveal: { vsize: 200, feeSats: "400", inputs: [], outputs },
};

test("requestRelayQuote posts the explicit funding request to the node quote endpoint", async () => {
  let request;
  const result = await requestRelayQuote({
    nodeUrl: "https://node.example/api",
    operation: "TRANSFER",
    outputs,
    nullifiers: ["123"],
    fetchImpl: async (url, options) => {
      request = { url, options };
      return { ok: true, json: async () => quote };
    },
  });
  assert.equal(request.url, "https://node.example/api/relay/quote");
  assert.deepEqual(JSON.parse(request.options.body), { operation: "TRANSFER", outputs, nullifiers: ["123"] });
  assert.equal(result.quoteId, "quote-1");
});

test("cancelRelayQuote sends only the quote ID to its node", async () => {
  let request;
  const result = await cancelRelayQuote({
    nodeUrl: "https://node.example/api",
    quoteId: "quote-1",
    fetchImpl: async (url, options) => {
      request = { url, options };
      return { ok: true, json: async () => ({ cancelled: true }) };
    },
  });
  assert.equal(request.url, "https://node.example/api/relay/cancel");
  assert.deepEqual(JSON.parse(request.options.body), { quoteId: "quote-1" });
  assert.deepEqual(result, { cancelled: true });
});

test("relay draft recomputes voucher count and binds the quote outputs", () => {
  // A TRANSFER statement whose hbody binds exactly the quoted outputs and the relay payout script.
  const envelopeHex = "00".repeat(40);
  const ciphertextsHex = ["11".repeat(176), "22".repeat(176)];
  const payload = {
    type: "TRANSFER",
    relayNodePayoutScriptHex: quote.nodePayoutScriptHex,
    creditsSpent: "1",
    envelopeHex,
    ciphertextsHex,
    hbody: transferHbody(outputs, envelopeHex, ciphertextsHex, quote.nodePayoutScriptHex),
  };
  const draft = buildRelayedTransactionDraft({
    quote,
    payload,
    payloadHex: "aabb",
    outputs,
    creditsSpent: 1n,
    commitVsize: 100,
    revealVsize: 200,
    nowMs: 1000,
  });
  assert.equal(draft.quoteId, "quote-1");
  assert.equal(draft.creditsSpent, "1");
  assert.deepEqual(draft.outputs, outputs);
  // A statement that does not bind the quoted outputs is refused.
  assert.throws(
    () =>
      buildRelayedTransactionDraft({
        quote,
        payload: { ...payload, hbody: "1" },
        payloadHex: "aabb",
        outputs,
        creditsSpent: 1n,
        commitVsize: 100,
        revealVsize: 200,
        nowMs: 1000,
      }),
    /hbody does not bind the quoted outputs/,
  );
  assert.throws(
    () =>
      buildRelayedTransactionDraft({
        quote,
        payload,
        payloadHex: "aabb",
        outputs,
        creditsSpent: 0,
        commitVsize: 100,
        revealVsize: 200,
        nowMs: 1000,
      }),
    { code: "VOUCHERS_INSUFFICIENT" },
  );
});

test("submitRelayedTransaction forwards the signed proof draft and surfaces node rejection", async () => {
  const draft = { quoteId: "quote-1", operation: "TRANSFER" };
  const result = await submitRelayedTransaction({
    nodeUrl: "https://node.example",
    draft,
    fetchImpl: async (url, options) => {
      assert.equal(url, "https://node.example/relay/submit");
      assert.deepEqual(JSON.parse(options.body), draft);
      return { ok: true, json: async () => ({ revealTxid: "ab".repeat(32) }) };
    },
  });
  assert.equal(result.revealTxid, "ab".repeat(32));
  await assert.rejects(
    submitRelayedTransaction({
      nodeUrl: "https://node.example",
      draft,
      fetchImpl: async () => ({
        ok: false,
        json: async () => ({ error: { code: "QUOTE_EXPIRED", message: "expired" } }),
      }),
    }),
    { code: "QUOTE_EXPIRED", message: "expired" },
  );
});

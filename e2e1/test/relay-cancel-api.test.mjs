import test from "node:test";
import assert from "node:assert/strict";
import { createNodeApiServer } from "../node-api/server.mjs";

test("relay cancel endpoint validates the ID and forwards the active quote cancellation", async () => {
  const cancelled = [];
  const server = createNodeApiServer({
    follower: { read: async () => ({}) },
    network: "regtest",
    relayTransaction: async () => "00".repeat(32),
    proofKeySha256: {},
    relayQuoteService: {
      enabled: true,
      cancelQuote: async (quoteId) => {
        cancelled.push(quoteId);
        return { cancelled: true };
      },
    },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}/relay/cancel`;
  try {
    const invalid = await fetch(url, { method: "POST", body: JSON.stringify({ quoteId: "" }) });
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).error.code, "INVALID_QUOTE");
    const valid = await fetch(url, { method: "POST", body: JSON.stringify({ quoteId: "quote-1" }) });
    assert.equal(valid.status, 200);
    assert.deepEqual(await valid.json(), { cancelled: true });
    assert.deepEqual(cancelled, ["quote-1"]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

async function withCancelServer(relayQuoteService, run) {
  const server = createNodeApiServer({
    follower: { read: async () => ({}) },
    network: "regtest",
    relayTransaction: async () => "00".repeat(32),
    proofKeySha256: {},
    relayQuoteService,
    logInternalError: () => {},
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await run(`http://127.0.0.1:${server.address().port}/relay/cancel`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function post(url, body) {
  const response = await fetch(url, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}

test("relay cancel endpoint accepts a 128-character ID and refuses longer or non-string ones", async () => {
  const cancelled = [];
  const service = { enabled: true, cancelQuote: async (quoteId) => (cancelled.push(quoteId), { cancelled: true }) };
  await withCancelServer(service, async (url) => {
    assert.equal((await post(url, { quoteId: "q".repeat(128) })).status, 200);
    for (const quoteId of ["q".repeat(129), 7, null, ["quote-1"]]) {
      const refused = await post(url, { quoteId });
      assert.equal(refused.status, 400);
      assert.equal(refused.body.error.code, "INVALID_QUOTE");
    }
    assert.deepEqual(cancelled, ["q".repeat(128)]);
  });
});

test("relay cancel endpoint refuses GET, an oversized body, and a node without the relay service", async () => {
  const service = { enabled: true, cancelQuote: async () => ({ cancelled: true }) };
  await withCancelServer(service, async (url) => {
    const get = await fetch(url);
    assert.equal(get.status, 405);
    const large = await post(url, JSON.stringify({ quoteId: "quote-1", padding: "x".repeat(1024) }));
    assert.equal(large.status, 413);
    assert.equal(large.body.error.code, "BODY_TOO_LARGE");
  });
  await withCancelServer({ enabled: false }, async (url) => {
    const disabled = await post(url, { quoteId: "quote-1" });
    assert.equal(disabled.status, 503);
    assert.equal(disabled.body.error.code, "RELAY_DISABLED");
  });
});

test("relay cancel endpoint passes the client on and reports the service's refusals by code", async () => {
  const clients = [];
  const service = {
    enabled: true,
    cancelQuote: async (quoteId, client) => {
      clients.push(client);
      const code = quoteId === "limited" ? "RATE_LIMITED" : "QUOTE_NOT_CANCELLABLE";
      throw Object.assign(new Error("refused"), { code });
    },
  };
  await withCancelServer(service, async (url) => {
    const gone = await post(url, { quoteId: "gone" });
    assert.equal(gone.body.error.code, "QUOTE_NOT_CANCELLABLE");
    assert.equal(gone.status, 422);
    const limited = await post(url, { quoteId: "limited" });
    assert.equal(limited.body.error.code, "RATE_LIMITED");
    assert.equal(limited.status, 429);
    assert.equal(clients.length, 2);
    assert.equal(typeof clients[0], "string");
  });
});

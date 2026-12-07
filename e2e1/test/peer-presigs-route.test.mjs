// M22: POST /peer/presigs, where nodes hand each other sellers' presignatures, and its budget.
import test from "node:test";
import assert from "node:assert/strict";
import { PEER_PRESIGN_BATCH, PEER_PRESIGN_ITEMS_PER_MINUTE, createPresignStore } from "../node-api/presig-store.mjs";
import { chainOf, startNode } from "./helpers/node-api-fixture.mjs";
import { LISTING, SigHash, addListing, presign } from "./helpers/presign-fixture.mjs";

const txid = (index) => index.toString(16).padStart(64, "0");

test("the peer budget on /peer/presigs is separate from the sellers' budget", () => {
  const store = createPresignStore({ now: () => 0 });
  const snapshot = { ledger: { listings: new Map() } };
  const items = Array.from({ length: PEER_PRESIGN_ITEMS_PER_MINUTE + 2 }, (unused, index) => ({
    revealTxid: txid(index + 1),
    lotIndex: 0,
    psbt: "cHNidP8=",
  }));
  const results = store.submitFromPeer(snapshot, items);
  assert.equal(results.filter(({ error }) => error === "RATE_LIMITED").length, 2);
  assert.equal(results[0].error, "LISTING_NOT_YET_CONFIRMED");
  // Sellers can still submit.
  assert.throws(() => store.submit(snapshot, { revealTxid: txid(1), lotIndex: 0, psbt: "cHNidP8=" }), {
    code: "LISTING_NOT_YET_CONFIRMED",
  });
});

test("/peer/presigs refuses a malformed batch and answers each item", async () => {
  const node = await startNode(chainOf(6), { serverOptions: { presignStore: createPresignStore() } });
  addListing(node, 3);
  try {
    const post = (body) => node.post("/peer/presigs", JSON.stringify(body), { "content-type": "application/json" });
    assert.equal((await post({ items: [] })).status, 400);
    assert.equal((await post({ items: Array.from({ length: PEER_PRESIGN_BATCH + 1 }, () => ({})) })).status, 400);
    assert.equal((await node.get("/peer/presigs")).status, 405);
    const answer = await post({
      items: [
        { revealTxid: LISTING, lotIndex: 0, psbt: presign(0) },
        { revealTxid: LISTING, lotIndex: 0, psbt: presign(0) },
        { revealTxid: LISTING, lotIndex: 1, psbt: presign(1, SigHash.ALL) },
        { revealTxid: "ab".repeat(32), lotIndex: 0, psbt: presign(0) },
      ],
    });
    assert.equal(answer.status, 200);
    assert.deepEqual(answer.body.results, [
      { stored: true },
      { stored: false, duplicate: true },
      { error: "ANCHOR_PRESIGN_INVALID" },
      { error: "LISTING_NOT_YET_CONFIRMED" },
    ]);
    assert.deepEqual(
      (await node.get(`/listings/${LISTING}/presigs`)).body.presigs.map(({ lotIndex }) => lotIndex),
      [0],
    );
    // A lot already held answers duplicate before its signature is checked: a repeat costs no verification.
    const repeat = await post({ items: [{ revealTxid: LISTING, lotIndex: 0, psbt: "not a psbt" }] });
    assert.deepEqual(repeat.body.results, [{ stored: false, duplicate: true }]);
  } finally {
    await node.close();
  }
});

// M22: nodes forward sellers' anchor presignatures to each other (presign-forwarding.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import { PEER_ADDRESS_PRIVATE, peerRequest, resolvePeerTarget } from "../node-api/peer-http.mjs";
import {
  LEGACY_REPROBE_MS,
  MAX_FORWARD_PEERS,
  MAX_PEER_QUEUE,
  NOT_CONFIRMED_RETRY_BLOCKS,
  PEER_BACKOFF_MS,
  PEER_BYTES_PER_MINUTE,
  PEER_PRESIGN_BATCH,
  PEER_REQUESTS_PER_MINUTE,
  INVALID_PEER_ANSWER,
  PULL_INTERVAL_BLOCKS,
  STATUS_LISTED_PEERS,
  createPresignForwarder,
} from "../node-api/presign-forwarding.mjs";
import { PULLED_ITEMS_PER_CALL, createPresignStore } from "../node-api/presig-store.mjs";
import { chainOf, startNode } from "./helpers/node-api-fixture.mjs";
import { LISTING, SigHash, addListing, presign } from "./helpers/presign-fixture.mjs";

const txid = (index) => index.toString(16).padStart(64, "0");
const peer = (index) => ({ stakeId: txid(index), apiUrl: `https://node${index}.example.org` });

// A store stand-in for the forwarder alone: every queued lot has a PSBT of `psbtChars` characters.
function fakeStore({ psbtChars = 200, held = () => true } = {}) {
  const pulled = [];
  return {
    pulled,
    presignFor: (listingTxid, lotIndex) => (held(listingTxid, lotIndex) ? "p".repeat(psbtChars) : null),
    hasPresign: () => false,
    storePulled: (snapshot, items) => {
      pulled.push(...items);
      return items.length;
    },
  };
}

// A forwarder with a settable clock, its peers set from `peers`, and requests answered by `answer`.
// Each test peer resolves to its own public address unless `resolve` says otherwise.
const ownAddress = async (apiUrl) => ({
  address: `8.8.${Number(apiUrl.match(/node(\d+)/)?.[1] ?? 0) % 256}.8`,
  family: 4,
});

function forwarderWith({
  peers = [peer(1)],
  answer,
  store = fakeStore(),
  allowPrivate = false,
  request,
  resolve = ownAddress,
  pullHostWaitMs,
} = {}) {
  const clock = { now: 1_000_000 };
  const calls = [];
  const forwarder = createPresignForwarder({
    presignStore: store,
    allowPrivate,
    listPeers: () => peers,
    resolve,
    ...(pullHostWaitMs === undefined ? {} : { pullHostWaitMs }),
    now: () => clock.now,
    request:
      request ??
      (async (call) => {
        calls.push(call);
        return answer(call);
      }),
  });
  forwarder.refresh({ height: 100 });
  return { forwarder, clock, calls, store };
}

const storedAll = ({ json }) => ({
  status: 200,
  json: { results: json.items.map(() => ({ stored: true })) },
  bytes: 10,
});

test("queued lots go out in batches and each answer settles its lot", async () => {
  const { forwarder, calls, clock } = forwarderWith({ answer: storedAll });
  for (let lotIndex = 0; lotIndex < 40; lotIndex += 1) forwarder.enqueue(txid(7), lotIndex);
  await forwarder.pump();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, "/peer/presigs");
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].json.items.length, PEER_PRESIGN_BATCH);
  await forwarder.pump();
  assert.equal(calls[1].json.items.length, 8);
  let status = forwarder.status.peers[0];
  assert.deepEqual([status.delivered, status.queued, status.rejected, status.lastError], [40, 0, 0, null]);

  // Mixed answers: duplicate counts as delivered, closed leaves, invalid is refused, not-yet-confirmed waits a block.
  const { forwarder: mixed, calls: mixedCalls } = forwarderWith({
    answer: () => ({
      status: 200,
      json: {
        results: [
          { stored: false, duplicate: true },
          { error: "LISTING_CLOSED" },
          { error: "ANCHOR_PRESIGN_INVALID" },
          { error: "LISTING_NOT_YET_CONFIRMED" },
        ],
      },
      bytes: 10,
    }),
  });
  for (let lotIndex = 0; lotIndex < 4; lotIndex += 1) mixed.enqueue(txid(8), lotIndex);
  await mixed.pump();
  status = mixed.status.peers[0];
  assert.deepEqual([status.delivered, status.queued, status.rejected], [1, 1, 1]);
  assert.equal(status.lastError.code, "ANCHOR_PRESIGN_INVALID");
  // The waiting lot is not due again in the same block.
  await mixed.pump();
  assert.equal(mixedCalls.length, 1);
  void clock;
});

test("a lot the peer has not confirmed is asked again each block, then dropped", async () => {
  let height = 100;
  const { forwarder, calls } = forwarderWith({
    answer: () => ({ status: 200, json: { results: [{ error: "LISTING_NOT_YET_CONFIRMED" }] }, bytes: 10 }),
  });
  forwarder.enqueue(txid(9), 0);
  for (let block = 0; block <= NOT_CONFIRMED_RETRY_BLOCKS; block += 1) {
    await forwarder.pump();
    assert.equal(calls.length, block + 1);
    await forwarder.pump();
    assert.equal(calls.length, block + 1, "not asked twice in one block");
    height += 1;
    forwarder.refresh({ height });
  }
  assert.equal(forwarder.status.peers[0].queued, 0);
  assert.equal(forwarder.status.dropped.notConfirmed, 1);
});

test("a failing peer backs off per peer: new lots do not restart the wait, success resets it", async () => {
  let failing = true;
  const { forwarder, calls, clock } = forwarderWith({
    answer: (call) => {
      if (failing) throw Object.assign(new Error("down"), { code: "PEER_NETWORK_ERROR" });
      return storedAll(call);
    },
  });
  forwarder.enqueue(txid(10), 0);
  const expectedWaits = [...PEER_BACKOFF_MS, PEER_BACKOFF_MS.at(-1)];
  for (const wait of expectedWaits) {
    const before = calls.length;
    await forwarder.pump();
    assert.equal(calls.length, before + 1);
    assert.equal(forwarder.status.peers[0].lastError.code, "PEER_NETWORK_ERROR");
    // A new lot during the wait sends nothing.
    forwarder.enqueue(txid(10), calls.length);
    clock.now += wait - 1;
    await forwarder.pump();
    assert.equal(calls.length, before + 1, `still waiting ${wait} ms`);
    clock.now += 1;
  }
  assert.equal(forwarder.status.peers[0].failures, expectedWaits.length);
  failing = false;
  await forwarder.pump();
  assert.equal(forwarder.status.peers[0].failures, 0);
  assert.equal(forwarder.status.peers[0].backoffUntil, null);
});

test("each peer gets at most its requests and bytes per minute", async () => {
  const { forwarder, calls, clock } = forwarderWith({ answer: storedAll });
  for (let lotIndex = 0; lotIndex < PEER_REQUESTS_PER_MINUTE + 5; lotIndex += 1) {
    forwarder.enqueue(txid(11), lotIndex);
    await forwarder.pump();
  }
  assert.equal(calls.length, PEER_REQUESTS_PER_MINUTE);
  clock.now += 60_000;
  await forwarder.pump();
  assert.equal(calls.length, PEER_REQUESTS_PER_MINUTE + 1);

  const big = forwarderWith({ answer: storedAll, store: fakeStore({ psbtChars: 4_000 }) });
  for (let lotIndex = 0; lotIndex < 40 * PEER_PRESIGN_BATCH; lotIndex += 1) big.forwarder.enqueue(txid(12), lotIndex);
  for (let round = 0; round < 40; round += 1) await big.forwarder.pump();
  const sentBytes = big.calls.reduce((sum, call) => sum + Buffer.byteLength(JSON.stringify(call.json)), 0);
  assert.ok(big.calls.length < 40, "the byte limit stopped some batches");
  assert.ok(sentBytes <= PEER_BYTES_PER_MINUTE, `${sentBytes} bytes in one minute`);
});

test("hard memory bounds: queue length per peer and number of peers", () => {
  const { forwarder } = forwarderWith({ answer: storedAll });
  for (let lotIndex = 0; lotIndex < MAX_PEER_QUEUE + 5; lotIndex += 1) forwarder.enqueue(txid(13), lotIndex);
  assert.equal(forwarder.status.peers[0].queued, MAX_PEER_QUEUE);
  assert.equal(forwarder.status.dropped.oldest, 5);
  const many = forwarderWith({
    answer: storedAll,
    peers: Array.from({ length: MAX_FORWARD_PEERS + 6 }, (unused, index) => peer(index + 1)),
  });
  assert.equal(many.forwarder.status.peerCount, MAX_FORWARD_PEERS);
});

test("a peer's error text never grows /status, and /status lists at most 16 peers", async () => {
  const long = "E".repeat(60_000);
  const answers = [
    () => ({ status: 200, json: { results: [{ error: long }] }, bytes: 10 }),
    () => ({ status: 200, json: { results: [{ error: "bad code <script>" }] }, bytes: 10 }),
    () => ({ status: 503, json: { error: { code: long } }, bytes: 10 }),
    () => ({ status: 503, json: { error: { code: { nested: long } } }, bytes: 10 }),
  ];
  for (const answer of answers) {
    const { forwarder } = forwarderWith({ answer });
    forwarder.enqueue(txid(16), 0);
    await forwarder.pump();
    const status = forwarder.status;
    assert.equal(status.peers[0].lastError.code, INVALID_PEER_ANSWER);
    assert.ok(JSON.stringify(status).length < 1_000, `${JSON.stringify(status).length} bytes`);
  }
  const { forwarder: legacy } = forwarderWith({
    answer: (call) =>
      call.path === "/peer/presigs"
        ? { status: 405, json: { error: { code: "METHOD_NOT_ALLOWED" } }, bytes: 10 }
        : { status: 422, json: { error: { code: long } }, bytes: 10 },
  });
  legacy.enqueue(txid(16), 0);
  await legacy.pump();
  await legacy.pump();
  assert.equal(legacy.status.peers[0].lastError.code, INVALID_PEER_ANSWER);
  assert.equal(legacy.status.peers[0].rejected, 1);

  const many = forwarderWith({
    answer: () => ({ status: 503, json: { error: { code: "BUSY" } }, bytes: 10 }),
    peers: Array.from({ length: 40 }, (unused, index) => peer(index + 1)),
  });
  many.forwarder.enqueue(txid(17), 0);
  await many.forwarder.pump();
  const status = many.forwarder.status;
  assert.equal(status.peers.length, STATUS_LISTED_PEERS);
  assert.equal(status.peerCount, 40);
  assert.deepEqual(status.unlistedPeers, { count: 24, delivered: 0, queued: 24, rejected: 0, failing: 24 });
});

test("stakes that resolve to one address share its budget and its one request in flight", async () => {
  const sameHost = async () => ({ address: "8.8.4.4", family: 4 });
  let inFlight = 0;
  let most = 0;
  const { forwarder, calls, clock } = forwarderWith({
    peers: [peer(1), peer(2), peer(3)],
    resolve: sameHost,
    answer: async (call) => {
      inFlight += 1;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return storedAll(call);
    },
  });
  for (let lotIndex = 0; lotIndex < PEER_REQUESTS_PER_MINUTE; lotIndex += 1) {
    forwarder.enqueue(txid(18), lotIndex);
    await forwarder.pump();
  }
  assert.equal(most, 1, "one request at a time to the shared address");
  assert.equal(calls.length, PEER_REQUESTS_PER_MINUTE, "one minute budget for the three stakes together");
  for (let round = 0; round < 5; round += 1) await forwarder.pump();
  assert.equal(calls.length, PEER_REQUESTS_PER_MINUTE);
  clock.now += 60_000;
  await forwarder.pump();
  assert.equal(calls.length, PEER_REQUESTS_PER_MINUTE + 1);
});

test("catch-up waits for a shared address: a failing stake on it never makes the honest one skip a round", async () => {
  const hostile = peer(1);
  const honest = peer(2);
  const store = fakeStore();
  const { forwarder, calls, clock } = forwarderWith({
    peers: [hostile, honest],
    store,
    resolve: async () => ({ address: "8.8.4.4", family: 4 }),
    answer: async (call) => {
      if (call.apiUrl === hostile.apiUrl) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        throw Object.assign(new Error("certificate does not match"), { code: "PEER_NETWORK_ERROR" });
      }
      const listingTxid = call.path.split("/")[2];
      return { status: 200, json: { presigs: [{ lotIndex: 0, psbt: "x" }], revealTxid: listingTxid }, bytes: 50 };
    },
  });
  const listings = new Map(
    [txid(41), txid(42), txid(43), txid(44)].map((id) => [id, { id, lots: [{ lotIndex: 0, status: "open" }] }]),
  );
  const read = async (reader) => reader({ ledger: { listings } });
  let height = 100;
  for (let round = 0; round < 4; round += 1) {
    const before = calls.filter((call) => call.apiUrl === honest.apiUrl).length;
    await forwarder.pull(read);
    const honestCalls = calls.filter((call) => call.apiUrl === honest.apiUrl).length - before;
    assert.ok(honestCalls >= 2, `round ${round}: the honest peer was asked ${honestCalls} times`);
    height += PULL_INTERVAL_BLOCKS;
    forwarder.refresh({ height });
    clock.now += 10 * 60_000;
  }
  // The hostile stake is asked only when it is not backing off.
  assert.ok(calls.filter((call) => call.apiUrl === hostile.apiUrl).length <= 4);
});

test("a catch-up that cannot get its address within the wait gives up for the round", async () => {
  const { forwarder, calls } = forwarderWith({
    peers: [peer(1), peer(2)],
    resolve: async () => ({ address: "8.8.4.4", family: 4 }),
    pullHostWaitMs: 50,
    answer: async (call) => {
      await new Promise((resolve) => setTimeout(resolve, 200));
      return { status: 200, json: { presigs: [] }, bytes: 10, path: call.path };
    },
  });
  const listings = new Map([txid(51), txid(52)].map((id) => [id, { id, lots: [{ lotIndex: 0, status: "open" }] }]));
  await forwarder.pull(async (reader) => reader({ ledger: { listings } }));
  assert.equal(calls.length, 1, "the second stake waited 50 ms, then left its listing for the next round");
});

test("after stop() (node shutdown) no request goes out and waiting catch-ups end at once", async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const { forwarder, calls } = forwarderWith({
    peers: [peer(1), peer(2), peer(3)],
    resolve: async () => ({ address: "8.8.4.4", family: 4 }),
    answer: async (call) => {
      await gate;
      return { status: 200, json: { presigs: [] }, bytes: 10, path: call.path };
    },
  });
  const listings = new Map(
    [txid(61), txid(62), txid(63), txid(64), txid(65), txid(66)].map((id) => [
      id,
      { id, lots: [{ lotIndex: 0, status: "open" }] },
    ]),
  );
  const round = forwarder.pull(async (reader) => reader({ ledger: { listings } }));
  // One catch-up request is in flight; the other two stakes on the address wait in line.
  for (let tick = 0; tick < 20 && calls.length === 0; tick += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 1);
  const started = Date.now();
  forwarder.stop();
  release();
  await round;
  assert.ok(Date.now() - started < 1_000, "the waiters did not sit out their 30 s");
  assert.equal(calls.length, 1, "no request after stop()");
  forwarder.enqueue(txid(67), 0);
  await forwarder.pump();
  await forwarder.pull(async (reader) => reader({ ledger: { listings } }));
  assert.equal(calls.length, 1);
  assert.deepEqual(
    forwarder.status.peers.map(({ queued }) => queued),
    [0, 0, 0],
  );
});

test("peers are the valid nodes that publish an apiUrl, minus this node", () => {
  const stake = (index, digestHeight, apiUrl = `https://node${index}.example.org`) => ({
    stakeTxid: txid(index),
    stakedAtHeight: 1,
    unstakeRequestedHeight: null,
    unstakeCompleted: false,
    apiUrl,
    apiUrlHeight: digestHeight,
    digestHeight,
  });
  const stakes = [
    stake(1, 290),
    stake(2, 100), // its newest DIGEST is outside the 144-block interval
    stake(3, 295), // this node
    stake(4, 296, "https://self.example.org"), // this node's apiUrl under another stake
    stake(5, 297, ""), // publishes no apiUrl
    stake(6, 298),
  ];
  const nodeLedger = {
    stakes: new Map(stakes.map((entry) => [entry.stakeTxid, entry])),
    digests: stakes.map(({ stakeTxid, digestHeight }) => ({ stakeTxid, height: digestHeight })),
    params: { digestIntervalBlocks: 144 },
    deviantStakeTxids: [],
  };
  const forwarder = createPresignForwarder({
    presignStore: fakeStore(),
    ownStakeTxid: () => txid(3),
    ownApiUrl: "https://self.example.org",
  });
  forwarder.refresh({ nodeLedger, height: 300 });
  assert.deepEqual(
    forwarder.status.peers.map(({ stakeId }) => stakeId),
    [txid(1), txid(6)],
  );
});

for (const [status, code] of [
  [405, "METHOD_NOT_ALLOWED"],
  [404, "NOT_FOUND"],
]) {
  test(`a peer on an older release (${status} on /peer/presigs) gets presignatures one by one`, async () => {
    await olderReleaseFallback(status, code);
  });
}

async function olderReleaseFallback(status, code) {
  const { forwarder, calls, clock } = forwarderWith({
    answer: (call) =>
      call.path === "/peer/presigs"
        ? { status, json: { error: { code } }, bytes: 10 }
        : { status: 200, json: { stored: true }, bytes: 10 },
  });
  forwarder.enqueue(txid(14), 0);
  forwarder.enqueue(txid(14), 1);
  await forwarder.pump();
  assert.equal(forwarder.status.peers[0].olderRelease, true);
  assert.equal(forwarder.status.peers[0].failures, 0);
  await forwarder.pump();
  await forwarder.pump();
  assert.deepEqual(
    calls.map((call) => call.path),
    ["/peer/presigs", "/listings/presigs", "/listings/presigs"],
  );
  assert.deepEqual(Object.keys(calls[1].json).sort(), ["lotIndex", "psbt", "revealTxid"]);
  assert.equal(forwarder.status.peers[0].delivered, 2);
  clock.now += LEGACY_REPROBE_MS;
  forwarder.enqueue(txid(14), 2);
  await forwarder.pump();
  assert.equal(calls.at(-1).path, "/peer/presigs", "asked again on the new route later");
}

test("a forwarder never contacts a peer whose apiUrl resolves to a private address", async () => {
  const transported = [];
  const lookup = async () => [{ address: "10.0.0.7", family: 4 }];
  const { forwarder } = forwarderWith({
    resolve: (apiUrl) => resolvePeerTarget({ apiUrl, allowPrivate: false, lookup }),
    request: (call) =>
      peerRequest({
        ...call,
        lookup,
        transport: async (sent) => {
          transported.push(sent);
          return { status: 200, text: "{}", bytes: 2 };
        },
      }),
  });
  forwarder.enqueue(txid(15), 0);
  await forwarder.pump();
  await forwarder.pull(async (reader) =>
    reader({ ledger: { listings: new Map([[txid(15), { lots: [{ lotIndex: 1, status: "open" }] }]]) } }),
  );
  assert.equal(transported.length, 0);
  assert.equal(forwarder.status.peers[0].lastError.code, PEER_ADDRESS_PRIVATE);
  assert.ok(forwarder.status.peers[0].backoffUntil);
});

test("catch-up asks peers round robin every few blocks and does not forward what it fetches", async () => {
  const store = fakeStore();
  const peers = [peer(1), peer(2)];
  const { forwarder, calls } = forwarderWith({
    peers,
    store,
    answer: (call) => {
      const listingTxid = call.path.split("/")[2];
      return { status: 200, json: { revealTxid: listingTxid, presigs: [{ lotIndex: 0, psbt: "x" }] }, bytes: 50 };
    },
  });
  const listings = new Map(
    [txid(21), txid(22), txid(23)].map((id) => [id, { id, lots: [{ lotIndex: 0, status: "open" }] }]),
  );
  listings.set(txid(24), { id: txid(24), lots: [{ lotIndex: 0, status: "sold" }] });
  const read = async (reader) => reader({ ledger: { listings } });
  await forwarder.pull(read);
  assert.deepEqual(calls.map((call) => [call.apiUrl, call.method, call.path]).sort(), [
    [peers[0].apiUrl, "GET", `/listings/${txid(21)}/presigs`],
    [peers[0].apiUrl, "GET", `/listings/${txid(23)}/presigs`],
    [peers[1].apiUrl, "GET", `/listings/${txid(22)}/presigs`],
  ]);
  assert.equal(store.pulled.length, 3);
  assert.equal(forwarder.status.pull.stored, 3);
  assert.deepEqual(
    forwarder.status.peers.map(({ queued }) => queued),
    [0, 0],
  );
  await forwarder.pull(read);
  assert.equal(calls.length, 3, "not again before the interval");
  forwarder.refresh({ height: 100 + PULL_INTERVAL_BLOCKS });
  await forwarder.pull(read);
  assert.equal(calls.length, 6);
});

test("catch-up takes only the lots this node lacks, once each, verified a few at a time", async () => {
  const store = fakeStore();
  const calls = [];
  store.storePulled = (snapshot, items) => {
    calls.push(items.map(({ lotIndex }) => lotIndex));
    return items.length;
  };
  const flood = [
    ...Array.from({ length: 5_000 }, () => ({ lotIndex: 0, psbt: "x" })),
    ...Array.from({ length: 50 }, (unused, index) => ({ lotIndex: 100 + index, psbt: "x" })),
    { lotIndex: "1", psbt: "x" },
    ...Array.from({ length: 20 }, (unused, index) => ({ lotIndex: index + 1, psbt: "x" })),
  ];
  const { forwarder } = forwarderWith({
    store,
    answer: () => ({ status: 200, json: { presigs: flood }, bytes: 50 }),
  });
  const lots = Array.from({ length: 12 }, (unused, lotIndex) => ({ lotIndex, status: "open" }));
  const listings = new Map([[txid(31), { id: txid(31), lots }]]);
  await forwarder.pull(async (reader) => reader({ ledger: { listings } }));
  assert.deepEqual(
    calls.flat(),
    Array.from({ length: 12 }, (unused, lotIndex) => lotIndex),
  );
  assert.ok(calls.every((chunk) => chunk.length <= PULLED_ITEMS_PER_CALL));
  assert.equal(calls.length, Math.ceil(12 / PULLED_ITEMS_PER_CALL));
});

// Nodes on one chain, each with the same listing; real HTTP between them.
async function forwardingNetwork(count) {
  const nodes = [];
  for (let index = 0; index < count; index += 1) {
    const presignStore = createPresignStore();
    const holder = {};
    const node = await startNode(chainOf(6), {
      serverOptions: {
        presignStore,
        onSellerPresignStored: (listingTxid, lotIndex) => holder.forwarder.enqueue(listingTxid, lotIndex),
        getPresignForwardingStatus: () => holder.forwarder.status,
      },
    });
    addListing(node, 3);
    nodes.push(Object.assign(node, { presignStore, holder, stakeId: txid(100 + index) }));
  }
  for (const node of nodes) {
    node.holder.forwarder = createPresignForwarder({
      presignStore: node.presignStore,
      allowPrivate: true,
      listPeers: () =>
        nodes.filter((other) => other !== node).map((other) => ({ stakeId: other.stakeId, apiUrl: other.base })),
    });
    await node.follower.read((snapshot) => node.holder.forwarder.refresh(snapshot));
  }
  return nodes;
}

// The three test nodes share one address (127.0.0.1), so they share one request in flight: pump until nothing waits.
async function pumpUntilIdle(forwarder) {
  for (let round = 0; round < 10 && forwarder.status.peers.some(({ queued }) => queued > 0); round += 1) {
    await forwarder.pump();
  }
}

const heldLots = async (node) => (await node.get(`/listings/${LISTING}/presigs`)).body.presigs.map((p) => p.lotIndex);

test("three nodes: one hop reaches the others; an invalid presignature goes nowhere", async () => {
  const nodes = await forwardingNetwork(3);
  const [first, second, third] = nodes;
  try {
    const stored = await first.post(
      "/listings/presigs",
      JSON.stringify({ revealTxid: LISTING, lotIndex: 0, psbt: presign(0) }),
      { "content-type": "application/json" },
    );
    assert.deepEqual(stored.body, { stored: true });
    const invalid = await first.post(
      "/listings/presigs",
      JSON.stringify({ revealTxid: LISTING, lotIndex: 1, psbt: presign(1, SigHash.ALL) }),
      { "content-type": "application/json" },
    );
    assert.equal(invalid.status, 422);
    assert.deepEqual(
      first.holder.forwarder.status.peers.map(({ queued }) => queued),
      [1, 1],
    );
    await pumpUntilIdle(first.holder.forwarder);
    assert.deepEqual(await heldLots(second), [0]);
    assert.deepEqual(await heldLots(third), [0]);
    assert.deepEqual(
      first.holder.forwarder.status.peers.map(({ delivered, queued }) => [delivered, queued]),
      [
        [1, 0],
        [1, 0],
      ],
    );
    // One hop: what the second and third nodes received is not queued again.
    for (const node of [second, third]) {
      assert.deepEqual(
        node.holder.forwarder.status.peers.map(({ queued }) => queued),
        [0, 0],
      );
    }
    // /status shows the forwarding state.
    const status = (await first.get("/status")).body.presignForwarding;
    assert.equal(status.state, "enabled");
    assert.equal(status.peers.length, 2);
    assert.equal(status.peers[0].delivered, 1);
  } finally {
    for (const node of nodes) await node.close();
  }
});

test("three nodes: a node that missed a presignature fetches it in catch-up", async () => {
  const nodes = await forwardingNetwork(3);
  const [first, second, third] = nodes;
  try {
    // The seller reached only the first node, and the first node could not forward (as if the others were down).
    first.presignStore.submit(await first.follower.read((snapshot) => snapshot), {
      revealTxid: LISTING,
      lotIndex: 2,
      psbt: presign(2),
    });
    assert.deepEqual(await heldLots(third), []);
    // The third node "restarts" and runs a catch-up round; whichever peer it asks, the presignature comes from the
    // first node (round robin: two rounds cover both peers).
    const read = (reader) => third.follower.read(reader);
    await third.holder.forwarder.pull(read);
    if ((await heldLots(third)).length === 0) {
      third.holder.forwarder.refresh({ height: (await third.follower.read((s) => s.height)) + PULL_INTERVAL_BLOCKS });
      await third.holder.forwarder.pull(read);
    }
    assert.deepEqual(await heldLots(third), [2]);
    assert.deepEqual(
      third.holder.forwarder.status.peers.map(({ queued }) => queued),
      [0, 0],
      "fetched presignatures are not forwarded",
    );
    void second;
  } finally {
    for (const node of nodes) await node.close();
  }
});

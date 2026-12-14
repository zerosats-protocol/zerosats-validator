import test from "node:test";
import assert from "node:assert/strict";
import { fieldBytes } from "../../packages/zsat-core/src/encoding/field-bytes.mjs";
import { decodeZsatPayload } from "../../packages/zsat-core/src/encoding/zsat-payload.mjs";
import { createRelaySpendGuard } from "../node-api/relay-spend-guard.mjs";
import { carrierTransaction, marketProofPayloadHex, transferPayloadHex } from "./helpers/relay-payload-fixture.mjs";

const NOTE = "21497658555572953579729084276395459655257229704308620620720445738873107758811";
const DUMMY = "359943919864696871304060738813736850316926795023470312034749718527458334227";
const OTHER = "9257180888420948353962240303261262776426522526417580210510778655778834484636";
const spend = carrierTransaction(transferPayloadHex({ nullifiers: [NOTE, DUMMY] }));

function fixture({ mempool = [], spent = [], verify = async () => ({ valid: true }), ...options } = {}) {
  const state = {
    mempool: new Map(mempool.map(({ txid, hex }) => [txid, hex])),
    spent: new Set(spent),
    bestHash: "tip",
    localHash: "tip",
    calls: [],
    verified: [],
    logs: [],
  };
  const rpc = {
    async call(method, params) {
      state.calls.push(method);
      await state.beforeCall?.(method);
      if (method === "getrawmempool") return [...state.mempool.keys()];
      if (method === "getbestblockhash") return state.bestHash;
      if (method !== "getrawtransaction") throw new Error(`unexpected ${method}`);
      const hex = state.mempool.get(params[0]);
      if (hex) return hex;
      throw Object.assign(new Error("No such mempool transaction"), { code: -5 });
    },
  };
  const follower = {
    read: async (reader) =>
      reader({
        height: 5,
        blockRecords: new Map([[5, { hash: state.localHash }]]),
        ledger: { spentNullifiers: state.spent },
      }),
  };
  const verifier = async (payload) => {
    state.verified.push(payload.type);
    return verify(payload);
  };
  const guard = createRelaySpendGuard({
    rpc,
    follower,
    verifiers: { TRANSFER: verifier, LIST: verifier, STAKE: verifier },
    log: (message) => state.logs.push(message),
    ...options,
  });
  return {
    state,
    guard,
    check: (extra = {}) => guard.findSpendConflict({ nullifiers: [NOTE], fresh: true, ...extra }),
  };
}

test("the canonical nullifier bytes are in every payload type that spends notes", () => {
  for (const payloadHex of [
    transferPayloadHex({ nullifiers: [NOTE, DUMMY] }),
    marketProofPayloadHex("LIST", [NOTE, DUMMY]),
    marketProofPayloadHex("STAKE", [NOTE, DUMMY]),
  ]) {
    const payload = Buffer.from(payloadHex, "hex");
    const decoded = decodeZsatPayload(payload);
    assert.deepEqual((decoded.listingProof ?? decoded.stakeProof ?? decoded).nullifiers, [NOTE, DUMMY]);
    assert.equal(payload.includes(Buffer.from(fieldBytes(NOTE))), true, decoded.type);
    assert.equal(payload.includes(Buffer.from(fieldBytes(DUMMY))), true, decoded.type);
  }
});

test("an unconfirmed transaction that spends the note is a conflict, another note's is not", async () => {
  const { state, check } = fixture({ mempool: [spend] });
  assert.deepEqual(await check(), {
    code: "NULLIFIER_ALREADY_SPENT",
    message: `a note of this transaction is already spent by unconfirmed transaction ${spend.txid}`,
  });
  assert.equal((await check({ nullifiers: [OTHER, DUMMY] })).code, "NULLIFIER_ALREADY_SPENT");
  assert.equal(await check({ nullifiers: [OTHER] }), null);
  // The node's own reveal is no conflict with itself.
  assert.equal(await check({ ownRevealTxid: spend.txid }), null);
  // One decode and one proof check per transaction, however often it is asked about.
  assert.deepEqual(state.verified, ["TRANSFER"]);
  assert.equal(state.calls.filter((method) => method === "getrawtransaction").length, 1);
});

test("a spend that chain replay already accepted is a conflict", async () => {
  const { check } = fixture({ spent: [NOTE] });
  assert.equal((await check()).code, "NULLIFIER_ALREADY_SPENT");
});

test("a payload that only names the note does not block its owner", async (t) => {
  await t.test("its proof does not verify", async () => {
    const { state, check } = fixture({ mempool: [spend], verify: async () => ({ valid: false }) });
    assert.equal(await check(), null);
    assert.deepEqual(state.verified, ["TRANSFER"]);
  });
  await t.test("it is copied into a transaction with other outputs", async () => {
    const copied = carrierTransaction(transferPayloadHex({ nullifiers: [NOTE, DUMMY] }), [
      { sats: 1000n, scriptHex: "51024e73" },
    ]);
    const { state, check } = fixture({ mempool: [copied] });
    assert.equal(await check(), null);
    assert.deepEqual(state.verified, []);
  });
});

test("the submission's scan sees a transaction that arrived after the last poll", async () => {
  const { state, guard, check } = fixture();
  await guard.refresh();
  assert.equal(await guard.findSpendConflict({ nullifiers: [NOTE], fresh: false }), null);
  state.mempool.set(spend.txid, spend.hex);
  assert.equal(await guard.findSpendConflict({ nullifiers: [NOTE], fresh: false }), null);
  assert.equal((await check()).code, "NULLIFIER_ALREADY_SPENT");
});

test("a check that arrives during a scan waits for a scan of its own", async () => {
  const { state, guard, check } = fixture();
  let finishListing;
  let listings = 0;
  state.beforeCall = (method) => {
    if (method !== "getrawmempool") return null;
    listings += 1;
    return listings === 1 ? new Promise((resolve) => (finishListing = resolve)) : null;
  };
  const polling = guard.refresh();
  const checking = [check(), check()];
  await new Promise((resolve) => setImmediate(resolve));
  state.beforeCall = (method) => {
    // The spend arrives after the first listing was answered.
    if (method === "getrawmempool") state.mempool.set(spend.txid, spend.hex);
  };
  finishListing();
  await polling;
  const answers = await Promise.all(checking);
  assert.deepEqual(
    answers.map((answer) => answer?.code),
    ["NULLIFIER_ALREADY_SPENT", "NULLIFIER_ALREADY_SPENT"],
  );
  // The two waiting checks shared one further scan.
  assert.equal(state.calls.filter((method) => method === "getrawmempool").length, 2);
});

test("a spend mined just before the scan is found once the node applies that block", async () => {
  const { state, check } = fixture();
  state.bestHash = "next";
  setTimeout(() => {
    state.spent.add(NOTE);
    state.localHash = "next";
  }, 50);
  assert.equal((await check()).code, "NULLIFIER_ALREADY_SPENT");
});

test("no answer means no payment: the check throws NODE_SYNCING", async (t) => {
  await t.test("the node stays behind bitcoind's tip", async () => {
    const { state, check } = fixture({ timeoutMilliseconds: 50 });
    state.bestHash = "next";
    await assert.rejects(check(), { code: "NODE_SYNCING" });
  });
  await t.test("a caller that runs inside the node's poll does not wait for it", async () => {
    const { state, check } = fixture();
    state.bestHash = "next";
    const started = Date.now();
    await assert.rejects(check({ waitForTip: false }), { code: "NODE_SYNCING" });
    assert.ok(Date.now() - started < 1_000);
  });
  await t.test("the mempool cannot be read", async () => {
    const { state, guard, check } = fixture();
    state.beforeCall = () => {
      throw new Error("connect ECONNREFUSED");
    };
    await guard.refresh();
    await guard.refresh();
    assert.equal(state.logs.length, 1);
    await assert.rejects(check(), { code: "NODE_SYNCING" });
    await assert.rejects(guard.findSpendConflict({ nullifiers: [NOTE], fresh: false }), { code: "NODE_SYNCING" });
  });
  await t.test("the scan takes too long", async () => {
    const { state, check } = fixture({ timeoutMilliseconds: 20 });
    state.beforeCall = () => new Promise((resolve) => setTimeout(resolve, 200));
    await assert.rejects(check(), { code: "NODE_SYNCING" });
  });
});

test("a transaction that leaves the mempool is forgotten", async () => {
  const { state, check } = fixture({ mempool: [spend] });
  assert.notEqual(await check(), null);
  state.mempool.clear();
  assert.equal(await check(), null);
});

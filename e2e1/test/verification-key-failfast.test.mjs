import test from "node:test";
import assert from "node:assert/strict";
import { loadVerificationKey } from "../src/verification-keys.mjs";
import * as formal from "../src/formal-replay-callbacks.mjs";
import { isRetryableFollowingError } from "../node-api/retryable-errors.mjs";
import { processTransferTransaction } from "../../packages/zsat-core/src/state/market-replay-transfer.mjs";
import { processClaimTransaction } from "../../packages/zsat-core/src/state/market-replay-claim.mjs";
import { processNodeTransaction } from "../../packages/zsat-core/src/state/market-replay-node.mjs";
import { createNodeLedger } from "../../packages/zsat-core/src/state/node-ledger.mjs";
import { computeMarketPayloadHbody } from "../../packages/zsat-core/src/encoding/market-payload.mjs";
import { computeHbody } from "../../packages/zsat-core/src/encoding/hbody.mjs";
import { createMarketLedger } from "../src/market-settlement.mjs";
import config from "../config.json" with { type: "json" };

const code = "ERR_VERIFICATION_KEY_UNREADABLE";
const missingPath = new URL("./fixtures/nonexistent-vk/verification_key.json", import.meta.url).pathname;
const keyError = Object.assign(new Error("verification key is unreadable"), { code });

test("missing VK preserves the filesystem failure as cause", async () => {
  await assert.rejects(loadVerificationKey("hold", missingPath, "regtest"), (error) => {
    assert.equal(error.code, code);
    assert.equal(error.cause.code, "ENOENT");
    return true;
  });
});

test("VK deployment errors override transient causes and never retry", () => {
  for (const suffix of ["UNREADABLE", "HASH_MISMATCH", "JSON_INVALID", "FUTURE_ERROR"]) {
    const error = Object.assign(
      new Error("key failure", {
        cause: Object.assign(new Error("read failure"), { code: "ETIMEDOUT" }),
      }),
      { code: `ERR_VERIFICATION_KEY_${suffix}` },
    );
    assert.equal(isRetryableFollowingError(error), false);
    const wrapped = Object.assign(new Error("sync failure", { cause: error }), { code: "CHAIN_SYNC_ERROR" });
    assert.equal(isRetryableFollowingError(wrapped), false);
  }
  assert.equal(isRetryableFollowingError(Object.assign(new Error("RPC"), { code: "ETIMEDOUT" })), true);
});

test("startup preload rejects when any of the three key files is missing", async () => {
  for (const circuit of ["claim-owner", "transfer2x2-referral", "hold"]) {
    await assert.rejects(formal.preloadVerificationKeys("regtest", { [circuit]: missingPath }), { code });
  }
  const keys = await formal.preloadVerificationKeys("regtest");
  assert.deepEqual(Object.keys(keys), ["claim-owner", "transfer2x2-referral", "hold"]);
});

test("TRANSFER propagates unreadable VK without rejection event or ledger mutation", async () => {
  const ledger = createMarketLedger();
  ledger.knownNoteRoots = new Set(["1"]);
  const payload = { type: "TRANSFER", root: "1" };
  payload.hbody = computeHbody({
    outputs: [],
    envelope: new Uint8Array(),
    noteCiphertext: new Uint8Array(),
  }).toString();
  const before = structuredClone(ledger);
  const events = [];
  await assert.rejects(
    processTransferTransaction({
      tx: { txid: "ab".repeat(32), outputs: [] },
      payload,
      config,
      ledger,
      events,
      block: { height: 1 },
      txIndex: 0,
      verifyTransfer: async () => {
        throw keyError;
      },
    }),
    (error) => error === keyError,
  );
  assert.deepEqual(events, []);
  assert.deepEqual(ledger, before);
});

test("CLAIM propagates unreadable VK without rejection event or ledger mutation", async () => {
  const ledger = createMarketLedger();
  ledger.mintCloseHeight = 20;
  ledger.pendingEntitlements = new Map([
    [
      "mint:buyer",
      {
        ownerId: "17",
        valueAtomic: "100",
        credits: 5,
        claimed: false,
      },
    ],
  ]);
  const before = structuredClone(ledger);
  const events = [];
  await assert.rejects(
    processClaimTransaction({
      tx: { txid: "ab".repeat(32), outputs: [{ sats: 0, scriptHex: "51" }] },
      payload: {
        type: "CLAIM",
        version: 3,
        records: [{ recordId: "mint:buyer" }],
        ticket: { ownerPk: "25", buyerKeyIndex: "4" },
        fees: { feeSats: 0, feeOutputIndex: 0 },
        proofs: [{ ownerId: "17", proof: { proof: "valid" } }],
      },
      block: { height: 20 },
      txIndex: 0,
      config,
      ledger,
      events,
      claimAware: true,
      actualFeeSats: 0n,
      verifyClaimOwnerProof: async () => {
        throw keyError;
      },
    }),
    (error) => error === keyError,
  );
  assert.deepEqual(events, []);
  assert.deepEqual(ledger, before);
});

test("STAKE propagates unreadable VK without rejection event or ledger mutation", async () => {
  const ledger = createMarketLedger();
  const nodeLedger = createNodeLedger(config);
  const payload = {
    type: "STAKE",
    stakeAtomic: "1",
    nodePayoutScriptHex: "51",
    nodeSignPk: "11".repeat(32),
    unstakeRefundPk: "1",
    unstakeRefundViewPkHex: "22".repeat(32),
    unstakeRecognitionCiphertextHex: "33".repeat(176),
    noteRoot: "1",
    changeCiphertextHex: "44".repeat(176),
  };
  payload.hbody = computeMarketPayloadHbody({ type: "STAKE", fields: payload, outputs: [] }).toString();
  const before = structuredClone({ ledger, nodeLedger });
  const events = [];
  await assert.rejects(
    processNodeTransaction({
      tx: { txid: "ab".repeat(32), outputs: [] },
      payload,
      config,
      ledger,
      nodeLedger,
      events,
      block: { height: 1 },
      txIndex: 0,
      verifyStake: async () => {
        throw keyError;
      },
    }),
    (error) => error === keyError,
  );
  assert.deepEqual(events, []);
  assert.deepEqual({ ledger, nodeLedger }, before);
});

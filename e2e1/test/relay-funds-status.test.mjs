import test from "node:test";
import assert from "node:assert/strict";
import { createRelayFundsStatus } from "../node-api/relay-funds-status.mjs";

test("a node without a relay wallet reports the relay as disabled", async () => {
  const status = createRelayFundsStatus();
  await status.refresh();
  assert.deepEqual(status.state, { state: "disabled" });
});

test("the relay state follows the wallet's spendable UTXOs and quote outcomes", async () => {
  let funding = { utxoCount: 4, totalSats: 400_000n };
  const status = createRelayFundsStatus({ readFunding: async () => funding });
  assert.deepEqual(status.state, { state: "unknown" });
  await status.refresh();
  assert.deepEqual(status.state, { state: "ready" });
  // A quote failed for funds: insufficient until the wallet's total grows.
  status.recordFundingFailure();
  assert.deepEqual(status.state, { state: "insufficient_funds" });
  funding = { utxoCount: 3, totalSats: 300_000n };
  await status.refresh();
  assert.deepEqual(status.state, { state: "insufficient_funds" });
  funding = { utxoCount: 5, totalSats: 900_000n };
  await status.refresh();
  assert.deepEqual(status.state, { state: "ready" });
  // Fewer than two UTXOs cannot fund the two phases of a quote.
  funding = { utxoCount: 1, totalSats: 5_000_000n };
  await status.refresh();
  assert.deepEqual(status.state, { state: "insufficient_funds" });
  funding = { utxoCount: 2, totalSats: 200_000n };
  await status.refresh();
  status.recordFundingFailure();
  status.recordFundingSuccess();
  assert.deepEqual(status.state, { state: "ready" });
});

test("a failed wallet query reports unknown and is logged once", async () => {
  const logs = [];
  const status = createRelayFundsStatus({
    readFunding: async () => {
      throw new Error("connect ECONNREFUSED");
    },
    log: (message) => logs.push(message),
  });
  await status.refresh();
  await status.refresh();
  assert.deepEqual(status.state, { state: "unknown" });
  assert.deepEqual(logs, ["zerosats relay: funding check failed: connect ECONNREFUSED"]);
});

test("the stop-loss is reported as paused, without its amounts", async () => {
  let paused = false;
  const status = createRelayFundsStatus({
    readFunding: async () => ({ utxoCount: 4, totalSats: 400_000n }),
    isPaused: () => paused,
  });
  await status.refresh();
  assert.deepEqual(status.state, { state: "ready" });
  paused = true;
  assert.deepEqual(status.state, { state: "paused" });
});

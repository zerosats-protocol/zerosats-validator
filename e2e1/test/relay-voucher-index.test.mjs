import test from "node:test";
import assert from "node:assert/strict";
import { createRelayVoucherIndex, creditedRelays } from "../node-api/relay-voucher-index.mjs";
import { createChainFollower } from "../node-api/chain-follower.mjs";
import { createMarketChainState } from "../../packages/zsat-core/src/state/market-chain-state.mjs";
import { blockSourceFor, chainOf, config, verifyMint } from "./helpers/node-api-fixture.mjs";
import { relayPayoutScriptHex, transferPayloadHex } from "./helpers/relay-payload-fixture.mjs";

const txid = (number) => number.toString(16).padStart(64, "0");
const transaction = (number, options) => ({
  txid: txid(number),
  marketPayloadHex: transferPayloadHex({ nullifiers: [String(100 + number), "7"], ...options }),
});
const event = (number, accepted = true) => ({
  type: "TRANSFER",
  txid: txid(number),
  accepted,
  reason: "already spent",
});
const ledgerOwing = (vouchersOwed, nodePayoutScriptHex = relayPayoutScriptHex) => ({
  stakes: new Map([["s", { nodePayoutScriptHex, vouchersOwed: String(vouchersOwed) }]]),
});

function indexed({ before = 10, after, events, transactions, log = () => {} }) {
  const index = createRelayVoucherIndex({ payoutScriptHex: relayPayoutScriptHex, log });
  index.beforeBlock(ledgerOwing(before));
  index.addBlock(20, { events, transactions, nodeLedger: ledgerOwing(after) });
  return index;
}

test("accepted relays are credited with the vouchers the stake gained", () => {
  const index = indexed({
    after: 15,
    events: [event(1), event(2), event(3, false)],
    transactions: [transaction(1, { creditsSpent: 2 }), transaction(2, { creditsSpent: 3 }), transaction(3)],
  });
  assert.deepEqual(index.outcome(txid(1)), { height: 20, accepted: true, creditedVouchers: "2" });
  assert.deepEqual(index.outcome(txid(2)), { height: 20, accepted: true, creditedVouchers: "3" });
  assert.deepEqual(index.outcome(txid(3)), {
    height: 20,
    accepted: false,
    creditedVouchers: "0",
    reason: "already spent",
  });
  assert.equal(index.outcome(txid(4)), null);
});

test("an accepted relay is not credited when the stake gained nothing", () => {
  const index = indexed({ after: 10, events: [event(1)], transactions: [transaction(1)] });
  assert.deepEqual(index.outcome(txid(1)), { height: 20, accepted: true, creditedVouchers: "0" });
});

test("a payload that spends no voucher does not hide which of a block's relays were credited", () => {
  const logs = [];
  for (const attackerFirst of [true, false]) {
    const [attacker, relayed] = attackerFirst ? [1, 2] : [2, 1];
    const index = indexed({
      after: 13,
      events: [event(1), event(2)],
      transactions: [1, 2].map((number) => transaction(number, { creditsSpent: number === relayed ? 3 : 0 })),
      log: (message) => logs.push(message),
    });
    assert.equal(index.outcome(txid(relayed)).creditedVouchers, "3");
    assert.equal(index.outcome(txid(attacker)).creditedVouchers, "0");
  }
  assert.deepEqual(logs, []);
});

test("another node's relays are not recorded", () => {
  const index = indexed({
    after: 10,
    events: [event(1)],
    transactions: [transaction(1, { payoutScriptHex: `0014${"67".repeat(20)}` })],
  });
  assert.equal(index.outcome(txid(1)), null);
});

test("a stake that becomes valid, or stops being valid, inside a block credits one end of it", () => {
  const entries = [2n, 3n, 4n].map((credits, index) => ({ txid: String(index), credits }));
  assert.deepEqual([...creditedRelays(entries, 9n)], ["0", "1", "2"]);
  assert.deepEqual([...creditedRelays(entries, 0n)], []);
  assert.deepEqual([...creditedRelays(entries, 7n)], ["1", "2"]);
  assert.deepEqual([...creditedRelays(entries, 5n)], ["0", "1"]);
  // No run of relays adds up, or two different runs do: undecided.
  assert.equal(creditedRelays(entries, 6n), null);
  assert.equal(
    creditedRelays(
      [1n, 2n, 1n].map((credits, index) => ({ txid: String(index), credits })),
      1n,
    ),
    null,
  );
});

test("an undecided block counts its relays as not credited and says so", () => {
  const logs = [];
  const index = indexed({
    after: 11,
    events: [event(1), event(2)],
    transactions: [transaction(1), transaction(2)],
    log: (message) => logs.push(message),
  });
  assert.equal(index.outcome(txid(1)).creditedVouchers, "0");
  assert.equal(index.outcome(txid(2)).creditedVouchers, "0");
  assert.equal(logs.length, 1);
});

test("a block that cannot be indexed leaves unknown reveals undecided until it is rolled back", () => {
  const logs = [];
  const index = createRelayVoucherIndex({
    payoutScriptHex: relayPayoutScriptHex,
    log: (message) => logs.push(message),
  });
  index.addBlock(20, { events: [], transactions: [], nodeLedger: ledgerOwing(1) });
  assert.equal(logs.length, 1);
  assert.throws(() => index.outcome(txid(1)), /blocks 20 are not indexed/);
  index.dropAbove(19);
  assert.equal(index.outcome(txid(1)), null);
});

test("outcomes above a reorg's fork height are dropped", () => {
  const index = indexed({ after: 11, events: [event(1)], transactions: [transaction(1)] });
  index.dropAbove(20);
  assert.notEqual(index.outcome(txid(1)), null);
  index.dropAbove(19);
  assert.equal(index.outcome(txid(1)), null);
});

test("the chain follower reads the voucher count before each block and rolls the index back on a reorg", async () => {
  const calls = [];
  const relayVoucherIndex = {
    beforeBlock: (nodeLedger) => calls.push(["before", nodeLedger.stakes instanceof Map]),
    addBlock: (height, block) => calls.push(["add", height, block.transactions.length, block.events.length]),
    dropAbove: (height) => calls.push(["drop", height]),
  };
  const chainState = await createMarketChainState({ config, claimAware: false, verifyMint });
  const chain = chainOf(2);
  const blockSource = blockSourceFor(chain);
  const follower = createChainFollower({ chainState, blockSource, network: "regtest", relayVoucherIndex });
  await follower.sync();
  assert.deepEqual(calls, [
    ["before", true],
    ["add", 0, 1, 1],
    ["before", true],
    ["add", 1, 1, 1],
  ]);
  calls.length = 0;
  chain.splice(0, chain.length, ...chainOf(3, (height) => (height >= 1 ? "b" : "a")));
  await follower.sync();
  assert.deepEqual(calls, [
    ["drop", 0],
    ["before", true],
    ["add", 1, 1, 1],
    ["before", true],
    ["add", 2, 1, 1],
  ]);
});

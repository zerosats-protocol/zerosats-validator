// Fable review 2026-11-22, finding 4: the relay checks the header rule version against the next block and refuses
// LIST, BUY and TRANSFER in the quiet period on /relay/tx, /relay/quote and /relay/submit.
import test from "node:test";
import assert from "node:assert/strict";
import { Transaction } from "@scure/btc-signer";
import { createNodeApiServer } from "../node-api/server.mjs";
import {
  payloadHeaderAtStart,
  payloadHeadersInRawTransaction,
  relayRuleRefusal,
} from "../node-api/relay-rule-gate.mjs";
import { implementedUpgradeRuleHash } from "../../packages/zsat-core/src/params/upgrade-rule-hashes.mjs";
import { ruleVersionsFor } from "../../packages/zsat-core/src/params/rule-versions.mjs";

const RULE_VERSIONS = ruleVersionsFor("regtest");

const H = 1_000;

function payload(ruleVersion, typeId) {
  const bytes = Buffer.from("5a534154" + "01" + "0000" + "00" + "02" + "aa".repeat(40), "hex");
  bytes.writeUInt16LE(ruleVersion, 5);
  bytes[7] = typeId;
  return bytes;
}

// A transaction whose first input reveals `payloadBytes` inside a carrier-like leaf script.
function rawTransactionWith(payloadBytes) {
  const tx = new Transaction({ allowUnknownOutputs: true, allowUnknownInputs: true, disableScriptCheck: true });
  const leafScript = Buffer.concat([
    Buffer.from("20" + "11".repeat(32) + "ac0063", "hex"),
    Buffer.from([0x4c, payloadBytes.length]),
    payloadBytes,
    Buffer.from("68", "hex"),
  ]);
  tx.addOutput({ script: Buffer.from("51", "hex"), amount: 330n });
  tx.addInput({
    txid: "22".repeat(32),
    index: 0,
    finalScriptWitness: [Buffer.alloc(64, 1), leafScript, Buffer.alloc(33, 0xc0)],
  });
  return tx.hex;
}

test("the relay reads the header at offset 0 of the carrier payload and nothing else in the witness", () => {
  assert.deepEqual(payloadHeaderAtStart(payload(2, 4)), [{ ruleVersion: 2, typeId: 4 }]);
  assert.deepEqual(payloadHeaderAtStart(Buffer.from("00", "hex")), []);
  assert.deepEqual(payloadHeaderAtStart(Buffer.concat([Buffer.from("0102", "hex"), payload(1, 3)])), []);
  assert.deepEqual(payloadHeadersInRawTransaction(rawTransactionWith(payload(2, 2))), [{ ruleVersion: 2, typeId: 2 }]);
  // ZSAT header bytes inside a signature or anywhere outside the carrier payload are not read (Fable round 2, N5).
  const tx = new Transaction({ allowUnknownOutputs: true, allowUnknownInputs: true, disableScriptCheck: true });
  tx.addOutput({ script: Buffer.from("51", "hex"), amount: 330n });
  tx.addInput({
    txid: "22".repeat(32),
    index: 0,
    finalScriptWitness: [Buffer.concat([payload(1, 4), Buffer.alloc(8)]), Buffer.from("51", "hex")],
  });
  assert.deepEqual(payloadHeadersInRawTransaction(tx.hex), []);
  assert.throws(() => payloadHeadersInRawTransaction("0200ab"));
});
test("the relay refuses another header version, and LIST, BUY and TRANSFER in the quiet period", () => {
  const v2 = { ruleVersion: 2, upgrade: { status: "CURRENT", quietPeriod: false } };
  const quiet = { ruleVersion: 1, upgrade: { status: "CURRENT", quietPeriod: true } };
  assert.equal(relayRuleRefusal(v2, [{ ruleVersion: 2, typeId: 4 }]), null);
  assert.deepEqual(relayRuleRefusal(v2, [{ ruleVersion: 1, typeId: 4 }]), {
    status: 422,
    code: "RULE_VERSION_MISMATCH",
    message: "BUY payload carries rule version 1; the next block requires 2",
  });
  for (const typeId of [2, 3, 4])
    assert.equal(relayRuleRefusal(quiet, [{ ruleVersion: 1, typeId }]).code, "UPGRADE_QUIET_PERIOD");
  // CANCEL (5) and DIGEST (10) still go through in the quiet period.
  assert.equal(relayRuleRefusal(quiet, [{ ruleVersion: 1, typeId: 5 }]), null);
  assert.equal(relayRuleRefusal(quiet, [{ ruleVersion: 1, typeId: 10 }]), null);
  assert.equal(relayRuleRefusal(v2, []), null);
});

// A node whose chain has this release's v2 locked in for activation at H.
function snapshotAt(height) {
  return {
    height,
    nodeLedger: {
      ruleVersions: RULE_VERSIONS,
      upgradeVoting: {
        proposals: [{ status: "LOCKED_IN", version: 2, activationHeight: H, ruleHash: implementedUpgradeRuleHash(2) }],
      },
      upgradeRequired: { V: 2, H },
    },
  };
}

async function withServer(snapshot, run) {
  const broadcast = [];
  const server = createNodeApiServer({
    follower: { read: async (reader) => reader(snapshot) },
    network: "regtest",
    relayTransaction: async (hex) => (broadcast.push(hex), "33".repeat(32)),
    proofKeySha256: {},
    relayQuoteService: {
      enabled: true,
      createQuote: async () => ({ quoteId: "q" }),
      submit: async () => ({ txid: "44".repeat(32) }),
    },
    logInternalError: () => {},
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await run(`http://127.0.0.1:${server.address().port}`, broadcast);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function post(url, body) {
  const response = await fetch(url, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}

test("/relay/tx, /relay/quote and /relay/submit enforce the next block's rule state", async () => {
  // Next block H: version 2 is required.
  await withServer(snapshotAt(H - 1), async (base, broadcast) => {
    const v1Buy = await post(`${base}/relay/tx`, rawTransactionWith(payload(1, 4)));
    assert.equal(v1Buy.status, 422);
    assert.equal(v1Buy.body.error.code, "RULE_VERSION_MISMATCH");
    const v2Buy = await post(`${base}/relay/tx`, rawTransactionWith(payload(2, 4)));
    assert.equal(v2Buy.status, 200);
    assert.equal(broadcast.length, 1);
    const v1Draft = await post(`${base}/relay/submit`, { quoteId: "q", payloadHex: payload(1, 2).toString("hex") });
    assert.equal(v1Draft.body.error.code, "RULE_VERSION_MISMATCH");
    const v2Draft = await post(`${base}/relay/submit`, { quoteId: "q", payloadHex: payload(2, 2).toString("hex") });
    assert.equal(v2Draft.status, 200);
    assert.equal((await post(`${base}/relay/quote`, { operation: "LIST" })).status, 200);
  });
  // Next block H - 1: quiet period, version 1.
  await withServer(snapshotAt(H - 2), async (base, broadcast) => {
    const buy = await post(`${base}/relay/tx`, rawTransactionWith(payload(1, 4)));
    assert.equal(buy.status, 503);
    assert.equal(buy.body.error.code, "UPGRADE_QUIET_PERIOD");
    const cancel = await post(`${base}/relay/tx`, rawTransactionWith(payload(1, 5)));
    assert.equal(cancel.status, 200);
    assert.equal(broadcast.length, 1);
    const quote = await post(`${base}/relay/quote`, { operation: "TRANSFER" });
    assert.equal(quote.status, 503);
    assert.equal(quote.body.error.code, "UPGRADE_QUIET_PERIOD");
    const draft = await post(`${base}/relay/submit`, { quoteId: "q", payloadHex: payload(1, 3).toString("hex") });
    assert.equal(draft.body.error.code, "UPGRADE_QUIET_PERIOD");
  });
});

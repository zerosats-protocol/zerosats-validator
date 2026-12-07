import test from "node:test";
import assert from "node:assert/strict";
import {
  decodePayoutRecordPayload,
  encodePayoutRecordPayload,
  encodePayoutRecordScriptHex,
  findPayoutRecordOutput,
  payoutRecordPayloadFromScriptHex,
} from "../../packages/zsat-core/src/encoding/payout-record.mjs";
import {
  PAYOUT_RECORD_BODY_VERSION,
  PAYOUT_RECORD_PAYLOAD_LENGTH,
  PAYOUT_RECORD_SCRIPT_PREFIX_HEX,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { replayMarketBlocks } from "../../packages/zsat-core/src/state/market-replay.mjs";
import { withSyntheticPayloadCarriers } from "./helpers/payload-carrier-fixture.mjs";
import config from "../config.json" with { type: "json" };

const LIST_HASH_HEX = "e88093cdcc28db131e5fc19bca4aad7cef41da92e6b650a21df8061722e717a9";
// Header 5a534154 01 0100 0d, bodyVersion 01, period 2 as u32 LE, then the listHash.
const PERIOD_2_PAYLOAD_HEX = `5a5341540101000d0102000000${LIST_HASH_HEX}`;

function payloadWith(offset, byte) {
  const bytes = Buffer.from(PERIOD_2_PAYLOAD_HEX, "hex");
  bytes[offset] = byte;
  return bytes;
}

test("PAYOUT_RECORD constants are the frozen carrier form", () => {
  assert.equal(PAYOUT_RECORD_PAYLOAD_LENGTH, 45);
  assert.equal(PAYOUT_RECORD_BODY_VERSION, 1);
  assert.equal(PAYOUT_RECORD_SCRIPT_PREFIX_HEX, "6a2d");
});

test("PAYOUT_RECORD payload round trips with a pinned byte layout", () => {
  const payload = encodePayoutRecordPayload({ period: 2, listHashHex: LIST_HASH_HEX });
  assert.equal(payload.length, 45);
  assert.equal(payload.toString("hex"), PERIOD_2_PAYLOAD_HEX);
  assert.deepEqual(decodePayoutRecordPayload(payload), { bodyVersion: 1, period: 2, listHashHex: LIST_HASH_HEX });
  assert.equal(encodePayoutRecordScriptHex({ period: 2, listHashHex: LIST_HASH_HEX }), `6a2d${PERIOD_2_PAYLOAD_HEX}`);
  const maximum = encodePayoutRecordPayload({ period: 0xffffffff, listHashHex: "00".repeat(32) });
  assert.equal(maximum.subarray(9, 13).toString("hex"), "ffffffff");
  assert.equal(decodePayoutRecordPayload(maximum).period, 4_294_967_295);
  assert.equal(
    decodePayoutRecordPayload(encodePayoutRecordPayload({ period: 1, listHashHex: LIST_HASH_HEX })).period,
    1,
  );
});

test("PAYOUT_RECORD encoder refuses out-of-range periods and malformed list hashes", () => {
  for (const period of [0, -1, 2 ** 32, 1.5, "2", 2n, null]) {
    assert.throws(() => encodePayoutRecordPayload({ period, listHashHex: LIST_HASH_HEX }), /period must be/);
  }
  for (const listHashHex of ["ab".repeat(31), "ab".repeat(33), "AB".repeat(32), "zz".repeat(32), null]) {
    assert.throws(() => encodePayoutRecordPayload({ period: 2, listHashHex }), /listHash must be 32 bytes/);
  }
});

test("PAYOUT_RECORD decoder rejects every malformed field", () => {
  const valid = Buffer.from(PERIOD_2_PAYLOAD_HEX, "hex");
  assert.throws(() => decodePayoutRecordPayload(PERIOD_2_PAYLOAD_HEX), /must be bytes/);
  assert.throws(() => decodePayoutRecordPayload(valid.subarray(0, 44)), /exactly 45 bytes/);
  assert.throws(() => decodePayoutRecordPayload(Buffer.concat([valid, Buffer.of(0)])), /exactly 45 bytes/);
  assert.throws(() => decodePayoutRecordPayload(Buffer.alloc(0)), /exactly 45 bytes/);
  // Magic, format version, rule version (both bytes) and type id.
  for (const [offset, byte] of [
    [0, 0x59],
    [3, 0x55],
    [4, 0x02],
    [5, 0x02],
    [6, 0x01],
    [7, 0x0c],
    [7, 0x0e],
  ]) {
    assert.throws(() => decodePayoutRecordPayload(payloadWith(offset, byte)), /header must be ZSAT/);
  }
  assert.throws(() => decodePayoutRecordPayload(payloadWith(8, 0)), /unsupported PAYOUT_RECORD body version/);
  assert.throws(() => decodePayoutRecordPayload(payloadWith(8, 2)), /unsupported PAYOUT_RECORD body version/);
  const periodZero = Buffer.from(valid);
  periodZero.fill(0, 9, 13);
  assert.throws(() => decodePayoutRecordPayload(periodZero), /period must be/);
  const periodOne = Buffer.from(periodZero);
  periodOne[9] = 1;
  assert.equal(decodePayoutRecordPayload(periodOne).period, 1);
});

test("only the exact OP_RETURN push-45 form carries a PAYOUT_RECORD", () => {
  const exact = `6a2d${PERIOD_2_PAYLOAD_HEX}`;
  assert.equal(payoutRecordPayloadFromScriptHex(exact).toString("hex"), PERIOD_2_PAYLOAD_HEX);
  assert.equal(payoutRecordPayloadFromScriptHex(exact.toUpperCase()).toString("hex"), PERIOD_2_PAYLOAD_HEX);
  const notRecords = [
    `6a4c2d${PERIOD_2_PAYLOAD_HEX}`, // PUSHDATA1
    `6a4d2d00${PERIOD_2_PAYLOAD_HEX}`, // PUSHDATA2
    `6a2c${PERIOD_2_PAYLOAD_HEX.slice(0, 88)}`, // 44-byte push
    `6a2e${PERIOD_2_PAYLOAD_HEX}00`, // 46-byte push
    `6a2d${PERIOD_2_PAYLOAD_HEX}00`, // trailing byte
    `6a2d${PERIOD_2_PAYLOAD_HEX.slice(0, 88)}`, // truncated push
    `6a2d${PERIOD_2_PAYLOAD_HEX}6a`, // trailing opcode
    `006a2d${PERIOD_2_PAYLOAD_HEX}`, // not starting with OP_RETURN
    `6a2d${payloadWith(7, 0x0a).toString("hex")}`, // DIGEST type id
    `6a2d${payloadWith(0, 0x59).toString("hex")}`, // wrong magic
    `6a2d${PERIOD_2_PAYLOAD_HEX.slice(0, 89)}`, // odd hex length
    "6a",
    "",
    null,
    undefined,
    42,
  ];
  for (const scriptHex of notRecords) assert.equal(payoutRecordPayloadFromScriptHex(scriptHex), null);
  // A recognized carrier with a malformed body is still a PAYOUT_RECORD carrier; the decoder rejects its body.
  const badBody = payoutRecordPayloadFromScriptHex(`6a2d${payloadWith(8, 2).toString("hex")}`);
  assert.equal(badBody.length, 45);
  assert.throws(() => decodePayoutRecordPayload(badBody), /body version/);
});

test("findPayoutRecordOutput returns the first carrier output", () => {
  const exact = `6a2d${PERIOD_2_PAYLOAD_HEX}`;
  const outputs = [
    { sats: 240n, scriptHex: "51024e73" },
    { sats: 0n, scriptHex: `6a4c2d${PERIOD_2_PAYLOAD_HEX}` },
    { sats: 0n, scriptHex: exact },
    { sats: 0n, scriptHex: exact },
  ];
  const found = findPayoutRecordOutput(outputs);
  assert.equal(found.outputIndex, 2);
  assert.equal(found.payload.toString("hex"), PERIOD_2_PAYLOAD_HEX);
  assert.equal(findPayoutRecordOutput(outputs.slice(0, 2)), null);
  assert.equal(findPayoutRecordOutput(undefined), null);
  assert.equal(findPayoutRecordOutput([null, { scriptHex: 7 }]), null);
});

const RECORD_SCRIPT_HEX = `6a2d${PERIOD_2_PAYLOAD_HEX}`;
const PUSHDATA1_SCRIPT_HEX = `6a4c2d${PERIOD_2_PAYLOAD_HEX}`;

function plainTransaction(txid, outputScriptHex) {
  return {
    txid,
    inputs: [{ txid: "77".repeat(32), vout: 0, prevout: { sats: 50_000n, scriptHex: `0014${"55".repeat(20)}` } }],
    outputs: [
      { sats: 0n, scriptHex: outputScriptHex },
      { sats: 49_000n, scriptHex: `0014${"66".repeat(20)}` },
    ],
  };
}

async function replayOne(transaction, options = {}) {
  return replayMarketBlocks({
    config,
    blocks: withSyntheticPayloadCarriers([{ height: 5, transactions: [transaction] }]),
    ...options,
  });
}

test("a PAYOUT_RECORD OP_RETURN adds only a rejected event and leaves the state root unchanged", async () => {
  const txid = "ab".repeat(32);
  const withRecord = await replayOne(plainTransaction(txid, RECORD_SCRIPT_HEX));
  const withoutRecord = await replayOne(plainTransaction(txid, PUSHDATA1_SCRIPT_HEX));
  assert.deepEqual(withRecord.events, [
    {
      type: "PAYOUT_RECORD",
      txid,
      height: 5,
      txIndex: 0,
      accepted: false,
      reason: "PAYOUT_RECORD: reserved, not yet active",
      outputIndex: 0,
    },
  ]);
  assert.deepEqual(withoutRecord.events, []);
  assert.equal(withRecord.stateRoot, withoutRecord.stateRoot);
  assert.deepEqual(withRecord.stateRoots, withoutRecord.stateRoots);
  const blockMode = await replayOne(plainTransaction(txid, RECORD_SCRIPT_HEX), { prevoutSource: "block" });
  assert.deepEqual(blockMode.events, withRecord.events);
  assert.equal(blockMode.stateRoot, withRecord.stateRoot);
});

test("a transaction with a Taproot carrier payload ignores its PAYOUT_RECORD OP_RETURN", async () => {
  const txid = "cd".repeat(32);
  // A TRANSFER header with a truncated body: the Taproot payload is invalid and is the only thing reported.
  const transaction = { ...plainTransaction(txid, RECORD_SCRIPT_HEX), marketPayloadHex: "5a5341540101000202" };
  const replay = await replayOne(transaction);
  assert.equal(replay.events.length, 1);
  assert.equal(replay.events[0].type, "TRANSFER");
  assert.equal(replay.events[0].accepted, false);
  assert.match(replay.events[0].reason, /^invalid ZSAT payload: /);
  const withoutRecord = await replayOne({
    ...transaction,
    outputs: plainTransaction(txid, PUSHDATA1_SCRIPT_HEX).outputs,
  });
  assert.deepEqual(withoutRecord.events, replay.events);
  assert.equal(withoutRecord.stateRoot, replay.stateRoot);
});

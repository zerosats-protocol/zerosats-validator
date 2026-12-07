import test from "node:test";
import assert from "node:assert/strict";
import { decodePayloadHeader, encodePayloadHeader, PAYLOAD_TYPES } from "../src/exp2/payload-envelope.mjs";
import { decodePayloadHeaderBrowser, encodePayloadHeaderBrowser } from "../src/exp2/payload-envelope-browser.mjs";
import {
  createMultiListingBuyPayload,
  createCancelPayload,
  createStakePayload,
  createDigestPayload,
  createUnstakePayload,
  decodeMarketPayload,
} from "../src/market-payload.mjs";
import {
  createMultiListingBuyPayloadBrowser,
  createCancelPayloadBrowser,
  createStakePayloadBrowser,
  createDigestPayloadBrowser,
  createUnstakePayloadBrowser,
  decodeMarketPayloadBrowser,
} from "../src/market-payload-browser.mjs";
import { decodeCanonicalBinaryPayload, encodeCanonicalBinaryPayload } from "../src/market-payload.mjs";
import {
  decodeCanonicalBinaryPayloadBrowser,
  encodeCanonicalBinaryPayloadBrowser,
} from "../src/market-payload-browser.mjs";

test("payload header round trips the frozen protocol, format, rule version and type", () => {
  const bytes = encodePayloadHeader("DIGEST");
  assert.equal(bytes.toString("hex"), "5a5341540101000a");
  assert.deepEqual(decodePayloadHeader(bytes), {
    protocol: "ZSAT",
    formatVersion: 1,
    ruleVersion: 1,
    type: "DIGEST",
    typeId: PAYLOAD_TYPES.DIGEST,
  });
});

test("binary integer fields reject alternate JS representations for the same numeric value", () => {
  const canonical = {
    type: "TRANSFER",
    version: 1,
    root: "1",
    creditsSpent: 1,
    relayNodePayoutScriptHex: `0014${"cd".repeat(20)}`,
    hbody: "1",
    envelopeHex: "00".repeat(38),
    ciphertextsHex: ["00"],
    proof: new Uint8Array(256),
    nullifiers: ["1", "2"],
    outputCommitments: ["3", "4"],
  };
  assert.deepEqual(
    Array.from(encodeCanonicalBinaryPayload("TRANSFER", canonical)),
    Array.from(encodeCanonicalBinaryPayloadBrowser("TRANSFER", canonical)),
  );
  assert.throws(
    () => encodeCanonicalBinaryPayload("TRANSFER", { ...canonical, creditsSpent: "1" }),
    /canonical numeric representation/,
  );
  assert.throws(
    () => encodeCanonicalBinaryPayloadBrowser("TRANSFER", { ...canonical, creditsSpent: "1" }),
    /canonical numeric representation/,
  );
});

test("binary field elements reject values outside the canonical field range", () => {
  const valid = {
    type: "TRANSFER",
    version: 1,
    root: "1",
    creditsSpent: 0,
    hbody: "1",
    envelopeHex: "00".repeat(38),
    ciphertextsHex: ["00"],
    proof: new Uint8Array(256),
    nullifiers: ["1", "2"],
    outputCommitments: ["3", "4"],
  };
  const bytes = encodeCanonicalBinaryPayload("TRANSFER", valid);
  const noncanonical = Buffer.from(bytes);
  noncanonical.fill(0xff, noncanonical.length - 32);
  assert.throws(() => decodeCanonicalBinaryPayload(noncanonical, "TRANSFER"));
  assert.throws(() => decodeCanonicalBinaryPayloadBrowser(noncanonical, "TRANSFER"));
  assert.throws(() =>
    encodeCanonicalBinaryPayload("TRANSFER", {
      ...valid,
      root: "21888242871839275222246405745257275088548364400416034343698204186575808495617",
    }),
  );
});

test("browser and validator produce identical canonical headers for every registered payload type", () => {
  for (const [type, id] of Object.entries(PAYLOAD_TYPES)) {
    const expected = Buffer.from(encodePayloadHeader(type));
    assert.deepEqual(Buffer.from(encodePayloadHeaderBrowser(type)), expected);
    if (["PAY", "DEPLOY", "REDEEM", "PAYOUT_RECORD"].includes(type)) {
      assert.throws(() => decodePayloadHeaderBrowser(expected), /reserved, not yet active/);
    } else assert.equal(decodePayloadHeaderBrowser(expected).typeId, id);
  }
});

test("payload header rejects truncation, trailing bytes and unsupported identifiers", () => {
  const valid = encodePayloadHeader("MINT");
  for (const invalid of [
    valid.subarray(0, 7),
    Buffer.concat([valid, Buffer.of(0)]),
    Buffer.from("5a53415402000101", "hex"),
    Buffer.from("5a53415401000201", "hex"),
    Buffer.from("5a534154010001ff", "hex"),
    Buffer.from("0053415401000101", "hex"),
  ]) {
    assert.throws(() => decodePayloadHeader(invalid));
  }
});

test("reserved PAY, DEPLOY, REDEEM and PAYOUT_RECORD type numbers are explicitly rejected", () => {
  for (const type of ["PAY", "DEPLOY", "REDEEM", "PAYOUT_RECORD"]) {
    const header = encodePayloadHeader(type);
    assert.throws(() => decodePayloadHeader(header), /reserved, not yet active/);
    assert.throws(() => decodePayloadHeaderBrowser(header), /reserved, not yet active/);
  }
});

test("CANCEL validator and browser share canonical bytes and reject tails or changed headers", () => {
  const fields = { listingTxid: "ab".repeat(32), lotIndexes: [1, 3], outputs: [{ sats: 1, scriptHex: "5101" }] };
  const node = createCancelPayload(fields),
    browser = createCancelPayloadBrowser(fields);
  assert.deepEqual(Array.from(browser.payload), Array.from(node.payload));
  assert.equal(decodeMarketPayload(browser.payload).type, "CANCEL");
  assert.equal(decodeMarketPayloadBrowser(node.payload).type, "CANCEL");
  assert.throws(() => decodeMarketPayload(Buffer.concat([node.payload, Buffer.of(0)])));
  for (const index of [4, 5, 7, 8]) {
    const invalid = Buffer.from(node.payload);
    invalid[index] ^= 0xff;
    assert.throws(() => decodeMarketPayload(invalid));
    assert.throws(() => decodeMarketPayloadBrowser(invalid));
  }
});

test("BUY, STAKE, DIGEST and UNSTAKE use the same validator/browser binary encoding", () => {
  const outputs = [{ sats: 1, scriptHex: "5101" }],
    listingTxid = "cd".repeat(32);
  const buyFields = {
    anchors: [{ listingTxid, lotIndex: 2, sellerOutputIndex: 0, nodeFeeOutputIndex: 1, anchorRefundOutputIndex: 2 }],
    outputs,
    buyerPk: "123",
    buyerKeyIndex: "7",
    buyerPaidOutputIndexes: [],
    nodeFeeOutputIndexes: [1],
    fixedNodeFeeOutputIndex: 1,
  };
  const buy = createMultiListingBuyPayload(buyFields),
    buyBrowser = createMultiListingBuyPayloadBrowser(buyFields);
  assert.deepEqual(Array.from(buyBrowser.payload), Array.from(buy.payload));
  const stakeFields = {
    stakeAtomic: "1000",
    nodePayoutScriptHex: `5120${"ab".repeat(32)}`,
    nodeSignPk: "cd".repeat(32),
    unstakeRefundPk: "123",
    unstakeRefundViewPkHex: "ef".repeat(32),
    unstakeRecognitionCiphertextHex: "12".repeat(176),
    noteRoot: "456",
    changeCiphertextHex: "34".repeat(176),
    outputs,
  };
  const stake = createStakePayload(stakeFields),
    stakeBrowser = createStakePayloadBrowser(stakeFields);
  assert.deepEqual(Array.from(stakeBrowser.payload), Array.from(stake.payload));
  const digestFields = {
    stakeTxid: "11".repeat(32),
    height: 123,
    running_version: 513,
    signal: { V: 258, H: 0x01020304, rule_hash: "44".repeat(32) },
    stateRoot: "22".repeat(32),
    sig: "33".repeat(64),
    outputs,
  };
  const digest = createDigestPayload(digestFields),
    digestBrowser = createDigestPayloadBrowser(digestFields);
  assert.deepEqual(Array.from(digestBrowser.payload), Array.from(digest.payload));
  assert.deepEqual(createDigestPayload({ ...digestFields, signal: undefined }).signal, {
    V: 0,
    H: 0,
    rule_hash: "00".repeat(32),
  });
  const unstakeFields = { stakeTxid: "55".repeat(32), sig: "66".repeat(64), outputs };
  const unstake = createUnstakePayload(unstakeFields),
    unstakeBrowser = createUnstakePayloadBrowser(unstakeFields);
  assert.deepEqual(Array.from(unstakeBrowser.payload), Array.from(unstake.payload));
  assert.equal(decodeMarketPayload(unstake.payload).type, "UNSTAKE");
  assert.equal(decodeMarketPayloadBrowser(unstake.payload).type, "UNSTAKE");
});

test("payload protocol id detection compares bytes and never throws on non-ASCII data", async () => {
  // Fable fuzzing F1: market replay detected "ZSAT" with an ASCII decode, which throws on bytes above 0x7f.
  const { hasPayloadProtocolId } = await import("../../packages/zsat-core/src/encoding/payload-envelope.mjs");
  assert.equal(hasPayloadProtocolId(Buffer.from("ZSAT\x01\x00\x01\x02", "latin1")), true);
  assert.equal(hasPayloadProtocolId(Buffer.from([0xff, 0xfe, 0x80, 0x81, 0x01])), false);
  assert.equal(hasPayloadProtocolId(Buffer.from("ZSA", "latin1")), false);
  assert.equal(hasPayloadProtocolId(Buffer.from("zsat", "latin1")), false);
  assert.equal(hasPayloadProtocolId(null), false);
  const { replayMarketBlocksForTesting } = await import("./helpers/market-replay-testing.mjs");
  const config = JSON.parse(
    await (await import("node:fs/promises")).readFile(new URL("../config.json", import.meta.url), "utf8"),
  );
  const result = await replayMarketBlocksForTesting({
    config,
    blocks: [
      {
        height: 1,
        transactions: [
          { txid: "ab".repeat(32), inputs: [], outputs: [], marketPayloadHex: "ff".repeat(40) },
          { txid: "cd".repeat(32), inputs: [], outputs: [], marketPayloadHex: `80${"00".repeat(39)}` },
        ],
      },
    ],
  });
  assert.equal(result.stateRoots.length, 1);
  assert.equal(
    result.events.some((event) => event.type === "ZSAT_INVALID"),
    false,
  );
});

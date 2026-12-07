import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_ARRAY_LENGTH,
  validateMarketPayloadShape,
} from "../../packages/zsat-core/src/encoding/market-payload-types.mjs";
import { decodeBinaryValue, encodeBinaryValue } from "../../packages/zsat-core/src/encoding/market-payload-values.mjs";
import { u8Index, noteCiphertextFor } from "../../packages/zsat-core/src/encoding/market-payload-helpers.mjs";
import { encodePayloadHeader } from "../src/exp2/payload-envelope.mjs";
import {
  createListingPayload,
  decodeCanonicalBinaryPayload,
  decodeMarketPayload,
  encodeCanonicalBinaryPayload,
} from "../src/market-payload.mjs";
import goldenVectors from "../fixtures/encoding-v1/golden-vectors.json" with { type: "json" };
import { payloadHbodyMatches } from "../../packages/zsat-core/src/state/market-payload-validation.mjs";

const proof = new Uint8Array(256);
// A real compressed Groth16 proof, so decoding (which checks the curve points) accepts the payload.
const transferVector = goldenVectors.find((vector) => vector.type === "TRANSFER").input;
const realTransferProof = Uint8Array.from(Buffer.from(transferVector.proof, "hex"));
const hex = "11".repeat(32);
const common = (type, extra = {}) => ({
  type,
  version: type === "CLAIM" ? 3 : 1,
  ...(type === "CLAIM" ? {} : { envelopeHex: "00".repeat(38), hbody: "1" }),
  ...extra,
});
const fixtures = {
  LIST: common("LIST", {
    shareTableAtomic: ["1"],
    sharePricesSats: [1],
    unitPriceSats: [1],
    lotGrossPricesSats: [1],
    refHeight: 1,
    burnsAtomic: ["1"],
    sellerBurnAtomic: "1",
    vPubOutAtomic: "1",
    buyerLotValuesAtomic: ["1"],
    shareTableHash: hex,
    anchorOutputIndexes: [0],
    sellerRefundPk: "1",
    sellerRefundViewPkHex: hex,
    sellerRecognitionCiphertextHex: hex,
    rulesVersion: 1,
  }),
  BUY: common("BUY", {
    anchors: [
      {
        listingTxid: hex,
        lotIndex: 0,
        sellerOutputIndex: 0,
        nodeFeeOutputIndex: 0,
        anchorRefundOutputIndex: 0,
      },
    ],
    buyerPk: "1",
    buyerKeyIndex: "0",
    referrerPk: "0",
    rulesVersion: 1,
    buyerPaidOutputIndexes: [],
    referrerOutputIndex: null,
    nodeFeeOutputIndexes: [0],
    fixedNodeFeeOutputIndex: 0,
  }),
  CANCEL: common("CANCEL", { listingTxid: hex, lotIndexes: [0] }),
  STAKE: common("STAKE", {
    stakeAtomic: "1",
    nodePayoutScriptHex: hex,
    nodeSignPk: hex,
    unstakeRefundPk: "1",
    unstakeRefundViewPkHex: hex,
    unstakeRecognitionCiphertextHex: hex,
    noteRoot: "1",
    changeCiphertextHex: hex,
    vPubOutAtomic: "1",
  }),
  DIGEST: common("DIGEST", {
    digestVersion: 4,
    stakeTxid: hex,
    height: 1,
    running_version: 1,
    signal: { V: 1, H: 1, rule_hash: hex },
    state_root: hex,
    sig: hex,
  }),
  UNSTAKE: common("UNSTAKE", { stakeTxid: hex, sig: hex }),
  TRANSFER: common("TRANSFER", {
    root: "1",
    creditsSpent: 0,
    ciphertextsHex: [hex],
    proof,
    nullifiers: ["1", "2"],
    outputCommitments: ["3", "4"],
  }),
  CLAIM: common("CLAIM", {
    records: [{ recordId: "id" }],
    proofs: [{ ownerId: "1", proof }],
    ticket: { ownerPk: "1", buyerKeyIndex: "0" },
    fees: { feeSats: 1, feeOutputIndex: 0 },
  }),
};

test("buyerKeyIndex uses canonical little-endian u64 boundaries", () => {
  const cases = [
    ["0", "07080000000000000000"],
    ["18446744073709551615", "0708ffffffffffffffff"],
  ];
  for (const [value, expectedHex] of cases) {
    const encoded = encodeBinaryValue(value, "buyerKeyIndex");
    assert.equal(Buffer.from(encoded).toString("hex"), expectedHex);
    assert.equal(decodeBinaryValue(encoded, { i: 0 }, "buyerKeyIndex"), value);
  }
  const wrongWidth = encodeBinaryValue("0", "buyerKeyIndex");
  wrongWidth[1] = 4;
  assert.throws(() => decodeBinaryValue(wrongWidth, { i: 0 }, "buyerKeyIndex"), /width is noncanonical/);
});

test("TRANSFER ciphertextsHex values decode to lowercase hexadecimal", () => {
  const uppercaseCiphertextHex = "ABcd".repeat(44);
  const encoded = encodeBinaryValue([uppercaseCiphertextHex], "ciphertextsHex");
  const decoded = decodeBinaryValue(encoded, { i: 0 }, "ciphertextsHex");

  assert.deepEqual(decoded, ["abcd".repeat(44)]);
});

test("binary decoder rejects noncanonical booleans and truncated values with its own errors (M4a)", () => {
  assert.equal(decodeBinaryValue(Buffer.from([1, 1]), { i: 0 }), true);
  assert.equal(decodeBinaryValue(Buffer.from([1, 0]), { i: 0 }), false);
  // Before M4a a boolean byte of 2 decoded silently as false, giving two encodings for one payload.
  assert.throws(() => decodeBinaryValue(Buffer.from([1, 2]), { i: 0 }), {
    name: "TypeError",
    message: "binary boolean is noncanonical",
  });
  assert.throws(() => decodeBinaryValue(Buffer.from([1]), { i: 0 }, "flag"), {
    name: "RangeError",
    message: "market payload is truncated in flag",
  });
  // A hex value whose declared length (5) runs past the end of the payload.
  assert.throws(() => decodeBinaryValue(Buffer.from([9, 5, 0, 0xaa, 0xbb]), { i: 0 }, "envelopeHex"), {
    name: "RangeError",
    message: "market payload is truncated in envelopeHex",
  });
  assert.throws(() => decodeBinaryValue(Buffer.from([3, 1]), { i: 0 }), {
    name: "RangeError",
    message: "market payload is truncated in value",
  });
});

test("truncated Groth16 proof tag reports the proof field as a binary truncation", () => {
  assert.throws(() => decodeBinaryValue(Buffer.from([10, 0x01]), { i: 0 }, "proof"), {
    name: "RangeError",
    message: "market payload is truncated in proof",
  });
});

test("each formal market transaction rejects unknown, missing and mistyped fields", () => {
  for (const [type, payload] of Object.entries(fixtures)) {
    assert.doesNotThrow(() => validateMarketPayloadShape(type, payload), type);
    assert.throws(() => validateMarketPayloadShape(type, { ...payload, unexpectedField: "x" }), /unknown field/);
    const requiredField = type === "CANCEL" ? "lotIndexes" : "version";
    const missing = { ...payload };
    delete missing[requiredField];
    assert.throws(() => validateMarketPayloadShape(type, missing), {
      name: "TypeError",
      message: `${type} payload is missing ${requiredField}`,
    });
    assert.throws(() => validateMarketPayloadShape(type, { ...payload, version: "1" }), /version/);
  }
});

test("market LIST, BUY, and CANCEL lot arrays share their formal 20-lot cap", () => {
  for (const key of [
    "shareTableAtomic",
    "sharePricesSats",
    "unitPriceSats",
    "lotGrossPricesSats",
    "burnsAtomic",
    "buyerLotValuesAtomic",
    "anchorOutputIndexes",
  ]) {
    assert.equal(MAX_ARRAY_LENGTH[key], 20, key);
  }
  assert.equal(MAX_ARRAY_LENGTH.lotIndexes, 20);
  assert.equal(MAX_ARRAY_LENGTH.anchorRefundOutputIndexes, 20);
  assert.doesNotThrow(() =>
    validateMarketPayloadShape("BUY", {
      ...fixtures.BUY,
      anchors: Array.from({ length: 20 }, (_, i) => ({
        ...fixtures.BUY.anchors[0],
        lotIndex: i,
      })),
    }),
  );
  assert.throws(
    () =>
      validateMarketPayloadShape("BUY", {
        ...fixtures.BUY,
        anchors: Array.from({ length: 21 }, (_, i) => ({
          ...fixtures.BUY.anchors[0],
          lotIndex: i,
        })),
      }),
    /exceeds maximum length 20/,
  );
});

test("hbody byte-packed indexes accept 255 and reject 256 during encoding and shape validation", () => {
  assert.equal(u8Index(255), 255);
  assert.throws(() => u8Index(256), /must fit u8 \(0\.\.255\)/);
  for (const [type, field, record] of [
    ["LIST", "anchorOutputIndexes", { ...fixtures.LIST, anchorOutputIndexes: [255] }],
    [
      "BUY",
      "lotIndex",
      {
        ...fixtures.BUY,
        anchors: [{ ...fixtures.BUY.anchors[0], lotIndex: 255 }],
      },
    ],
    ["CANCEL", "lotIndexes", { ...fixtures.CANCEL, lotIndexes: [255] }],
  ]) {
    assert.doesNotThrow(() => validateMarketPayloadShape(type, record), `${type} 255 shape`);
    const invalid = structuredClone(record);
    if (field === "lotIndex") invalid.anchors[0].lotIndex = 256;
    else invalid[field] = [256];
    assert.throws(() => validateMarketPayloadShape(type, invalid), /must fit u8/);
    assert.throws(
      () => noteCiphertextFor(type === "BUY" ? invalid : { ...invalid, type }),
      /must fit u8/,
      `${type} 256 hbody encoding`,
    );
  }
  const payloadForCancel = (lotIndex) =>
    Buffer.concat([
      Buffer.from(encodePayloadHeader("CANCEL")),
      Buffer.from([2]),
      Buffer.from(
        encodeBinaryValue({
          hbody: "1",
          listingTxid: hex,
          lotIndexes: [lotIndex],
        }),
      ),
    ]);
  assert.equal(decodeMarketPayload(payloadForCancel(255)).lotIndexes[0], 255);
  assert.throws(() => decodeMarketPayload(payloadForCancel(256)), /must fit u8/);
});

test("market payload bodies reject overridden metadata keys before decoder assignment", () => {
  const body = { hbody: "1", listingTxid: hex, lotIndexes: [0] };
  for (const [key, value] of [
    ["type", "CANCEL"],
    ["version", 1],
    ["envelopeHex", "00".repeat(38)],
  ]) {
    const payload = Buffer.concat([
      Buffer.from(encodePayloadHeader("CANCEL")),
      Buffer.from([2]),
      Buffer.from(encodeBinaryValue({ ...body, [key]: value })),
    ]);
    assert.throws(() => decodeMarketPayload(payload), /must not contain type, version, or envelopeHex/);
  }
});

test("market body parser enforces byte, nesting and array limits with reasons", () => {
  assert.throws(() => decodeBinaryValue(new Uint8Array(65_537)), /exceeds 65536 bytes/);
  assert.throws(() => encodeBinaryValue([[[[[[1]]]]]]), /nesting exceeds depth 4/);
  const tooMany = encodeBinaryValue(Array.from({ length: 257 }, () => 1));
  assert.throws(() => decodeBinaryValue(tooMany), /array exceeds maximum length 256/);
});

const listFieldsForRelayTests = (extra = {}) => ({
  shareTableAtomic: ["100000000000"],
  sharePricesSats: [100000],
  outputs: [{ sats: 330, scriptHex: `0014${"ab".repeat(20)}` }],
  sellerRefundPk: "123",
  sellerRefundViewPkHex: "ef".repeat(32),
  sellerRecognitionCiphertextHex: "12".repeat(176),
  refHeight: 0,
  currentPrice: 100000,
  ...extra,
});
const LIST_NODE_FIELD_REASON =
  "LIST must not carry nodePayoutScriptHex; the market node is assigned when the LIST confirms";

test("LIST shape and decoder reject nodePayoutScriptHex with a fixed reason", () => {
  const nodeScript = `5120${"44".repeat(32)}`;
  assert.throws(() => validateMarketPayloadShape("LIST", { ...fixtures.LIST, nodePayoutScriptHex: nodeScript }), {
    message: LIST_NODE_FIELD_REASON,
  });
  const listing = createListingPayload(listFieldsForRelayTests());
  assert.equal(Object.hasOwn(listing, "nodePayoutScriptHex"), false);
  const body = decodeBinaryValue(listing.payload, { i: 9 });
  const payload = Buffer.concat([
    Buffer.from(encodePayloadHeader("LIST")),
    Buffer.from([2]),
    Buffer.from(encodeBinaryValue({ ...body, nodePayoutScriptHex: nodeScript })),
  ]);
  assert.throws(() => decodeMarketPayload(payload), { message: LIST_NODE_FIELD_REASON });
  assert.equal(decodeMarketPayload(listing.payload).shareTableHash, listing.shareTableHash);
});

const LIST_CREDITS_WITHOUT_RELAY_REASON = "LIST spends voucher credits without a relay node";
const TRANSFER_CREDITS_WITHOUT_RELAY_REASON = "TRANSFER spends voucher credits without a relay node";

test("LIST that spends voucher credits must name a relay node", () => {
  const relayScript = `0014${"cd".repeat(20)}`;
  assert.equal(validateMarketPayloadShape("LIST", { ...fixtures.LIST, creditsSpent: 0 }).creditsSpent, 0);
  assert.equal(
    validateMarketPayloadShape("LIST", { ...fixtures.LIST, creditsSpent: 2, relayNodePayoutScriptHex: relayScript })
      .creditsSpent,
    2,
  );
  assert.throws(() => validateMarketPayloadShape("LIST", { ...fixtures.LIST, creditsSpent: 2 }), {
    name: "TypeError",
    message: LIST_CREDITS_WITHOUT_RELAY_REASON,
  });
  const listing = createListingPayload(listFieldsForRelayTests({ creditsSpent: 0 }));
  assert.equal(decodeMarketPayload(listing.payload).creditsSpent, 0);
  const body = decodeBinaryValue(listing.payload, { i: 9 });
  const unrelayedSpend = Buffer.concat([
    Buffer.from(encodePayloadHeader("LIST")),
    Buffer.from([2]),
    Buffer.from(encodeBinaryValue({ ...body, creditsSpent: 1 })),
  ]);
  assert.throws(() => decodeMarketPayload(unrelayedSpend), { message: LIST_CREDITS_WITHOUT_RELAY_REASON });
});

test("TRANSFER that spends voucher credits must name a relay node, like LIST", () => {
  const relayScript = `0014${"cd".repeat(20)}`;
  assert.equal(validateMarketPayloadShape("TRANSFER", { ...fixtures.TRANSFER, creditsSpent: 0 }).creditsSpent, 0);
  const selfPaidTransfer = { ...fixtures.TRANSFER, proof: realTransferProof };
  const relayedTransfer = { ...selfPaidTransfer, creditsSpent: 1, relayNodePayoutScriptHex: relayScript };
  assert.equal(validateMarketPayloadShape("TRANSFER", relayedTransfer).creditsSpent, 1);
  assert.throws(() => validateMarketPayloadShape("TRANSFER", { ...fixtures.TRANSFER, creditsSpent: 1 }), {
    name: "TypeError",
    message: TRANSFER_CREDITS_WITHOUT_RELAY_REASON,
  });
  const selfPaid = encodeCanonicalBinaryPayload("TRANSFER", selfPaidTransfer);
  assert.equal(decodeCanonicalBinaryPayload(selfPaid, "TRANSFER").creditsSpent, 0);
  const relayed = encodeCanonicalBinaryPayload("TRANSFER", relayedTransfer);
  assert.equal(decodeCanonicalBinaryPayload(relayed, "TRANSFER").relayNodePayoutScriptHex, relayScript);
  const body = decodeBinaryValue(relayed, { i: 9 });
  delete body.relayNodePayoutScriptHex;
  const unrelayedSpend = Buffer.concat([
    Buffer.from(encodePayloadHeader("TRANSFER")),
    Buffer.from([2]),
    Buffer.from(encodeBinaryValue(body)),
  ]);
  assert.throws(() => decodeCanonicalBinaryPayload(unrelayedSpend, "TRANSFER"), {
    message: TRANSFER_CREDITS_WITHOUT_RELAY_REASON,
  });
});

test("LIST relayNodePayoutScriptHex is optional, round-trips, and is bound into hbody like TRANSFER", () => {
  const relayScript = `0014${"cd".repeat(20)}`;
  const plain = createListingPayload(listFieldsForRelayTests());
  const relayed = createListingPayload(listFieldsForRelayTests({ relayNodePayoutScriptHex: relayScript }));
  assert.equal(relayed.relayNodePayoutScriptHex, relayScript);
  assert.notEqual(relayed.hbody, plain.hbody);
  const decoded = decodeMarketPayload(relayed.payload);
  assert.equal(decoded.relayNodePayoutScriptHex, relayScript);
  assert.equal(decoded.hbody, relayed.hbody);
  const outputs = listFieldsForRelayTests().outputs;
  assert.equal(payloadHbodyMatches(decoded, outputs), true);
  assert.equal(payloadHbodyMatches({ ...decoded, relayNodePayoutScriptHex: `0014${"ce".repeat(20)}` }, outputs), false);
  const withoutRelay = { ...decoded };
  delete withoutRelay.relayNodePayoutScriptHex;
  assert.equal(payloadHbodyMatches(withoutRelay, outputs), false);
});

test("LIST relayNodePayoutScriptHex uses the TRANSFER payout script rules", () => {
  const allowed = `5120${"11".repeat(32)}`;
  assert.equal(
    validateMarketPayloadShape("LIST", { ...fixtures.LIST, relayNodePayoutScriptHex: allowed })
      .relayNodePayoutScriptHex,
    allowed,
  );
  assert.throws(() => validateMarketPayloadShape("LIST", { ...fixtures.LIST, relayNodePayoutScriptHex: "51" }), {
    message: "LIST relay node payout script is not standard canonical hex",
  });
  assert.throws(
    () => validateMarketPayloadShape("TRANSFER", { ...fixtures.TRANSFER, relayNodePayoutScriptHex: "51" }),
    {
      message: "TRANSFER relay node payout script is not standard canonical hex",
    },
  );
  assert.throws(
    () => createListingPayload(listFieldsForRelayTests({ relayNodePayoutScriptHex: `5120${"AB".repeat(32)}` })),
    { message: "relay node payout script must be a standard script in canonical lowercase hex" },
  );
});

test("a binary market payload body that is not an object is rejected with a readable reason", () => {
  // Fable fuzzing F2: a body decoding to a non-object used to reach Object.hasOwn and throw a native error.
  for (const body of [5, "text", null, [1, 2]]) {
    const payload = Buffer.concat([
      Buffer.from(encodePayloadHeader("LIST")),
      Buffer.from([2]),
      Buffer.from(encodeBinaryValue(body)),
    ]);
    assert.throws(() => decodeMarketPayload(payload), {
      name: "TypeError",
      message: "market payload body must be an object",
    });
  }
});

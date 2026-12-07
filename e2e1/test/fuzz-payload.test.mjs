import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import goldenVectors from "../fixtures/encoding-v1/golden-vectors.json" with { type: "json" };
import { decodeMintPayloadV4 } from "../src/mint-payload-v3.mjs";
import { decodeClaimPayload } from "../src/claim-payload.mjs";
import { decodeMarketPayload } from "../src/market-payload.mjs";
import { decodeCanonicalBinaryPayload } from "../../packages/zsat-core/src/encoding/market-payload-payloads.mjs";
import { encodeMintPayloadV4 } from "../src/mint-payload-v3.mjs";
import { createSplitMix64 } from "./helpers/splitmix64.mjs";
import { applyMarketBlockForTesting } from "./helpers/market-replay-testing.mjs";
import { createMarketLedger, registerMarketListing } from "../src/market-settlement.mjs";
import { BN254_SCALAR_MODULUS } from "../../packages/zsat-core/src/params/consensus.mjs";
import { encodeMarketPayload } from "../../packages/zsat-core/src/encoding/market-payload-payloads.mjs";
import { encodeBinaryValue } from "../../packages/zsat-core/src/encoding/market-payload-values.mjs";
import { encodePayloadHeader } from "../../packages/zsat-core/src/encoding/payload-envelope.mjs";
import { u256le } from "../../packages/zsat-core/src/encoding/market-payload-schema.mjs";
import { computeMarketPayloadHbody } from "../../packages/zsat-core/src/encoding/market-payload-staking.mjs";

const SEED = 0x4d34615f7061796cn;
const CONTROL_REASONS = {
  MINT: "MINT verification fixture rejection",
  CLAIM: "CLAIM declared fee does not match raw transaction fee",
  LIST: "LIST proof root is not in the known note-root window",
  BUY: "BUY payload or hbody invalid",
  CANCEL: "no valid BUY envelope on anchor spend",
  TRANSFER: "TRANSFER uses an unknown note root",
  STAKE: "STAKE proof fixture rejection",
  DIGEST: "DIGEST hbody mismatch",
  UNSTAKE: "UNSTAKE references unknown stake",
};
const ENGINE_ERROR_PATTERNS = [
  "Cannot convert",
  "undefined",
  "is not a function",
  "Cannot read properties",
  "Unexpected end",
  "out of range",
  "Invalid time value",
];
const decoders = {
  MINT: decodeMintPayloadV4,
  CLAIM: decodeClaimPayload,
  LIST: decodeMarketPayload,
  BUY: decodeMarketPayload,
  CANCEL: decodeMarketPayload,
  TRANSFER: (payload) => decodeCanonicalBinaryPayload(payload, "TRANSFER"),
  STAKE: decodeMarketPayload,
  DIGEST: decodeMarketPayload,
  UNSTAKE: decodeMarketPayload,
};

function mutate(payload, random, variant) {
  const bytes = Buffer.from(payload);
  const index = 9 + Number(random() % BigInt(Math.max(1, bytes.length - 9)));

  if (variant === 0) {
    bytes[index] ^= Number(random() & 255n) || 1;
    return bytes;
  }
  if (variant === 1) return bytes.subarray(0, index);
  if (variant === 2) return Buffer.concat([bytes, Buffer.from([Number(random() & 255n)])]);
  if (variant === 3) {
    const candidate = [0, 0xff, 0x5a, 0x00][Number(random() & 3n)];
    bytes[index] = candidate === bytes[index] ? candidate ^ 0xff : candidate;
    return bytes;
  }
  bytes[7] ^= 0xff;
  return bytes;
}

function boundaryMutations(type, payload) {
  const fieldByType = {
    MINT: ["hbody", "hbody", false],
    CLAIM: ["ownerPk", "ticket", true],
    LIST: ["sellerRefundPk", "sellerRefundPk", true],
    BUY: ["buyerPk", "buyerPk", true],
    CANCEL: ["hbody", "hbody", true],
    TRANSFER: ["root", "root", true],
    STAKE: ["noteRoot", "noteRoot", true],
    DIGEST: ["hbody", "hbody", true],
    UNSTAKE: ["hbody", "hbody", true],
  };
  const [fieldName, encodedKey, hasBinaryTag] = fieldByType[type];
  const record = decoders[type](payload);
  const fieldValue = fieldName === "ownerPk" && encodedKey === "ticket" ? record.ticket.ownerPk : record[fieldName];
  const binaryKey = encodedKey === "ticket" ? "ownerPk" : encodedKey;
  const oldFieldEncoding = Buffer.from(encodeBinaryValue(fieldValue, binaryKey));
  const payloadBuffer = Buffer.from(payload);
  const fieldOffset = hasBinaryTag
    ? payloadBuffer.indexOf(oldFieldEncoding, 9)
    : payloadBuffer.indexOf(Buffer.from(u256le(BigInt(fieldValue))), 9);
  assert.notEqual(fieldOffset, -1, `${type}.${fieldName} field must be present in seed payload`);

  const values = [
    [0n, "field-zero"],
    [0xffffffffffffffffn, "u64-maximum"],
    [BN254_SCALAR_MODULUS, "field-modulus"],
    [BN254_SCALAR_MODULUS - 1n, "field-modulus-minus-one"],
  ];
  const cases = values.map(([value, mutation]) => {
    const bytes = Buffer.from(payload);
    const encodedValue = Buffer.from(u256le(value));
    const replacement = hasBinaryTag ? Buffer.concat([Buffer.from([2]), encodedValue]) : encodedValue;
    replacement.copy(bytes, fieldOffset);
    return { type, payload: bytes, mutation };
  });
  cases.push({
    type,
    payload: Buffer.concat([Buffer.from(payload), Buffer.alloc(65537)]),
    mutation: "oversized-payload",
  });
  return cases;
}

function hydrateProofs(value, key = "") {
  if (key === "proof" && typeof value === "string") return Buffer.from(value, "hex");
  if (Array.isArray(value)) return value.map((item) => hydrateProofs(item));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, hydrateProofs(item, name)]));
  }
  return value;
}

function canonicalPayloadFromVector(vector) {
  const input = hydrateProofs(vector.input);
  if (vector.type === "DIGEST") {
    input.digestVersion ??= 2;
    input.apiUrl ??= "";
  }
  return encodeMarketPayload(vector.type, input, {
    compactRecord: !["CLAIM", "TRANSFER"].includes(vector.type),
    bodyEncodingVersion: vector.type === "BUY" ? 3 : 2,
  });
}

function formalMintPayload() {
  const vector = goldenVectors.find((candidate) => candidate.type === "MINT");
  return encodeMintPayloadV4({
    requestedShares: vector.input.requestedShares,
    paymentSats: vector.input.paymentSats,
    voucherSats: vector.input.voucherSats,
    buyerPk: vector.input.buyerPk,
    buyerViewPk: Buffer.from(vector.input.buyerViewPk, "hex"),
    buyerCiphertext: Buffer.from(vector.input.buyerCiphertext, "hex"),
    referral: { referrerPk: "0" },
    hbody: vector.input.hbody,
    envelope: Buffer.from(vector.input.envelope, "hex"),
  });
}

function formalSeedPayloads() {
  const payloads = new Map();
  for (const vector of goldenVectors) {
    if (Object.hasOwn(decoders, vector.type) && vector.type !== "MINT" && !payloads.has(vector.type)) {
      const payload = canonicalPayloadFromVector(vector);
      if (vector.type === "CLAIM") {
        const record = decodeCanonicalBinaryPayload(payload, "CLAIM");
        record.version = 3;
        delete record.ticket.commitment;
        record.proofs = record.proofs.map((item) => ({ ...item, proof: { proof: item.proof } }));
        payloads.set(vector.type, encodeMarketPayload("CLAIM", record));
      } else {
        payloads.set(vector.type, payload);
      }
    }
  }
  payloads.set("MINT", formalMintPayload());
  return payloads;
}

function semanticControlPayload(type, bytes) {
  if (type !== "LIST" && type !== "BUY" && type !== "CANCEL") return bytes;
  const record = decoders[type](bytes);
  const outputs =
    type === "LIST"
      ? Array.from({ length: Math.max(...record.anchorOutputIndexes) + 1 }, (_, index) => ({
          sats: record.anchorOutputIndexes.includes(index) ? 330n : 546n,
          scriptHex: `5120${"44".repeat(32)}`,
        }))
      : [];
  const fields = { ...record };
  delete fields.type;
  delete fields.version;
  delete fields.envelopeHex;
  delete fields.envelope;
  delete fields.hbody;
  record.hbody = computeMarketPayloadHbody({
    type,
    fields,
    outputs,
    envelope: Buffer.from(record.envelopeHex, "hex"),
  });
  delete record.envelope;
  return encodeMarketPayload(type, record, {
    compactRecord: true,
    bodyEncodingVersion: type === "BUY" ? 3 : 2,
  });
}

test("seeded missing-field cases return specific decoder errors", () => {
  const missingFields = {
    CLAIM: "records",
    LIST: "shareTableAtomic",
    CANCEL: "listingTxid",
    TRANSFER: "root",
    STAKE: "stakeAtomic",
    DIGEST: "stakeTxid",
    UNSTAKE: "stakeTxid",
  };
  const vectorByType = new Map(goldenVectors.map((vector) => [vector.type, vector]));

  for (const [type, field] of Object.entries(missingFields)) {
    const vector = vectorByType.get(type);
    const parsed = decodeCanonicalBinaryPayload(Buffer.from(vector.hex, "hex"), type);
    const record = { ...parsed };
    delete record.type;
    delete record.encodingVersion;
    delete record.envelope;
    if (type !== "CLAIM" && type !== "TRANSFER") {
      delete record.version;
      delete record.envelopeHex;
    }
    delete record[field];
    const malformed = Buffer.concat([
      Buffer.from(encodePayloadHeader(type)),
      Buffer.from([2]),
      encodeBinaryValue(record),
    ]);

    assert.throws(
      () => decoders[type](malformed),
      {
        name: "TypeError",
        message: `${type} payload is missing ${field}`,
      },
      `${type} fixed malformed vector missing ${field}`,
    );
  }
});

test("CLAIM feeSats regression rejects the fixed input that previously reached BigInt(undefined)", () => {
  const vector = goldenVectors.find((candidate) => candidate.type === "CLAIM");
  const record = decodeCanonicalBinaryPayload(Buffer.from(vector.hex, "hex"), "CLAIM");
  delete record.fees.feeSats;
  const malformed = Buffer.concat([
    Buffer.from(encodePayloadHeader("CLAIM")),
    Buffer.from([2]),
    encodeBinaryValue(record),
  ]);
  assert.throws(() => decoders.CLAIM(malformed), {
    name: "TypeError",
    message: "CLAIM.fees is missing required field feeSats",
  });
});

test("STAKE missing stakeAtomic is a seeded block rejection, not BigInt(undefined)", async () => {
  const vector = goldenVectors.find((candidate) => candidate.type === "STAKE");
  const record = decodeCanonicalBinaryPayload(Buffer.from(vector.hex, "hex"), "STAKE");
  delete record.type;
  delete record.version;
  delete record.envelopeHex;
  delete record.envelope;
  delete record.stakeAtomic;
  const malformed = Buffer.concat([
    Buffer.from(encodePayloadHeader("STAKE")),
    Buffer.from([2]),
    encodeBinaryValue(record),
  ]);
  const result = await applyMarketBlockForTesting({
    block: {
      height: 0,
      transactions: [
        {
          txid: "dd".repeat(32),
          marketPayloadHex: malformed.toString("hex"),
          inputs: [],
          outputs: [],
        },
      ],
    },
    config: { mint: {}, market: { opening_price_fallback_unit_price: 10 } },
  });
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].accepted, false);
  assert.equal(result.events[0].reason, "invalid ZSAT payload: STAKE payload is missing stakeAtomic");
});

function decodeOutcome(type, payload) {
  try {
    return JSON.stringify({ accepted: true, value: decoders[type](payload) });
  } catch (error) {
    if (!(error instanceof TypeError || error instanceof RangeError)) throw error;
    return JSON.stringify({
      accepted: false,
      error: `${error.name}:${error.message}`,
    });
  }
}

test("fixed-seed payload mutations cover every formal encoded transaction type", async (t) => {
  const vectors = formalSeedPayloads();

  assert.deepEqual([...vectors.keys()].sort(), Object.keys(decoders).sort());
  const random = createSplitMix64(SEED);
  const mutationCounts = {};
  const unchangedCounts = {};
  const boundaryCounts = {};
  const replayTransactions = [];
  const replayExpected = new Map();
  const replayLedger = createMarketLedger();
  let nextReplayTxid = 1n;

  const appendReplayCase = (type, bytes, mutation) => {
    const txid = nextReplayTxid.toString(16).padStart(64, "0");
    nextReplayTxid += 1n;
    const transaction = {
      txid,
      marketPayloadHex: bytes.toString("hex"),
      inputs: [],
      outputs: [],
    };
    if (type === "BUY" || type === "CANCEL") {
      const controlCancel = type === "CANCEL" && mutation === "legal-control";
      const decodedCancel = controlCancel ? decoders.CANCEL(bytes) : null;
      const listingTxid = decodedCancel?.listingTxid ?? nextReplayTxid.toString(16).padStart(64, "0");
      if (!decodedCancel) nextReplayTxid += 1n;
      registerMarketListing(replayLedger, {
        listingTxid,
        lots: [{ valueAtomic: "100000000000", unitPriceSats: 10 }],
        sellerRefundPk: "1",
        sellerRefundViewPkHex: "11".repeat(32),
        sellerRecognitionCiphertextHex: "22".repeat(176),
      });
      transaction.inputs.push({
        txid: listingTxid,
        vout: 0,
        prevout: { sats: 1n, scriptHex: `5120${"33".repeat(32)}` },
      });
    }
    if (type === "LIST" && mutation === "legal-control") {
      const decodedList = decoders.LIST(bytes);
      transaction.outputs = Array.from({ length: Math.max(...decodedList.anchorOutputIndexes) + 1 }, (_, index) => ({
        sats: decodedList.anchorOutputIndexes.includes(index) ? 330n : 546n,
        scriptHex: `5120${"44".repeat(32)}`,
      }));
    }
    replayTransactions.push(transaction);
    replayExpected.set(txid, {
      type,
      seed: SEED.toString(),
      mutation: typeof mutation === "object" ? mutation.index : mutation,
      unchanged: typeof mutation === "object" ? mutation.unchanged : false,
      decodeOutcome: typeof mutation === "object" ? mutation.decodeOutcome : decodeOutcome(type, bytes),
      decodedContentChanged: typeof mutation === "object" ? mutation.decodedContentChanged : false,
      control: mutation === "legal-control",
    });
  };

  for (const [type, payload] of vectors) {
    assert.doesNotThrow(() => decoders[type](payload), `${type} legal golden vector must decode`);
    const baselineOutcome = decodeOutcome(type, payload);
    let unchangedCount = 0;
    let decodedContentChanges = 0;
    for (let index = 0; index < 200; index += 1) {
      const variant = index % 5;
      const mutated = mutate(payload, random, variant);
      assert.notDeepEqual(mutated, payload, `${type} variant=${variant} must change payload bytes`);
      let outcome;
      try {
        outcome = decodeOutcome(type, mutated);
      } catch (error) {
        assert.fail(`${type} seed=${SEED} mutation=${index} decoder threw ${error.name}: ${error.message}`);
      }
      const unchanged = outcome === baselineOutcome;
      if (unchanged) unchangedCount += 1;
      else if (JSON.parse(outcome).accepted) decodedContentChanges += 1;
      appendReplayCase(type, mutated, {
        index,
        unchanged,
        decodeOutcome: outcome,
        decodedContentChanged: JSON.parse(outcome).accepted && !unchanged,
      });
    }
    assert.ok(decodedContentChanges > 0, `${type} must contain changed, successfully decoded mutations`);
    t.diagnostic(`${type} unchanged mutations excluded: ${unchangedCount}`);
    t.diagnostic(`${type} changed decoded-content mutations: ${decodedContentChanges}`);
    const boundaries = boundaryMutations(type, payload);
    for (const [index, boundary] of boundaries.entries()) {
      appendReplayCase(type, boundary.payload, boundary.mutation ?? index);
    }
    mutationCounts[type] = 200 - unchangedCount;
    unchangedCounts[type] = unchangedCount;
    boundaryCounts[type] = boundaries.length;
  }

  for (const [type, payload] of vectors) {
    appendReplayCase(type, semanticControlPayload(type, payload), "legal-control");
  }

  assert.deepEqual(Object.keys(mutationCounts).sort(), Object.keys(decoders).sort());
  for (const type of Object.keys(decoders)) {
    assert.equal(mutationCounts[type] + unchangedCounts[type], 200);
    assert.ok(mutationCounts[type] > 0, `${type} must retain changed mutations after exclusions`);
  }
  assert.deepEqual(boundaryCounts, {
    MINT: 5,
    CANCEL: 5,
    LIST: 5,
    BUY: 5,
    STAKE: 5,
    DIGEST: 5,
    UNSTAKE: 5,
    TRANSFER: 5,
    CLAIM: 5,
  });

  replayLedger.mintedAtomic = 100_000_000_000_000n;
  replayLedger.circulatingAtomic = replayLedger.mintedAtomic;
  replayLedger.shieldedPoolAtomic = 0n;
  replayLedger.mintCloseHeight = 100;

  const result = await applyMarketBlockForTesting({
    block: { height: 0, transactions: replayTransactions },
    config: {
      mint: { rho_domain: "6508617716810206804" },
      market: {
        opening_price_fallback_unit_price: 10,
        refund_rho_domain: "6508617716810206805",
      },
    },
    initialLedger: replayLedger,
    claimAware: true,
    verifyMint: async () => ({
      ok: false,
      reason: "MINT verification fixture rejection",
    }),
    verifyClaimOwnerProof: async () => false,
    verifyStake: async () => ({
      valid: false,
      reason: "STAKE proof fixture rejection",
    }),
  });
  const reasonCounts = new Map();
  let changedContentRejectedForDifferentReason = 0;
  for (const [txid, details] of replayExpected) {
    const event = result.events.find((candidate) => candidate.txid === txid);
    assert.ok(
      event,
      `${details.type} seed=${details.seed} mutation=${details.mutation} must emit replay result; ` +
        `wanted=${txid}; got=${result.events
          .slice(0, 3)
          .map((item) => item.txid)
          .join(",")}`,
    );
    if (!details.control) {
      assert.equal(event.accepted, false, `${details.type} seed=${details.seed} mutation=${details.mutation}`);
      assert.equal(typeof event.reason, "string", `${details.type} rejection must include a reason`);
      assert.ok(event.reason.length > 0, `${details.type} rejection reason must not be empty`);
    }
    const debugContext = `${details.type} seed=${details.seed} mutation=${details.mutation}`;
    for (const pattern of ENGINE_ERROR_PATTERNS) {
      assert.equal(
        String(details.decodeOutcome).includes(pattern),
        false,
        `${debugContext} decoder engine error: ${pattern}`,
      );
      assert.equal(
        String(event.reason ?? "").includes(pattern),
        false,
        `${debugContext} replay engine error: ${pattern}`,
      );
    }
    if (!details.control && !details.unchanged) {
      const byType = reasonCounts.get(details.type) ?? new Map();
      byType.set(event.reason, (byType.get(event.reason) ?? 0) + 1);
      reasonCounts.set(details.type, byType);
    } else {
      if (details.type === "CANCEL") {
        assert.equal(event.accepted, true, "CANCEL legal control must reach and complete the matching anchor refund");
      } else {
        assert.equal(event.accepted, false, `${details.type} legal control must be semantically rejected`);
        assert.equal(event.reason, CONTROL_REASONS[details.type], `${details.type} legal control reason`);
      }
      t.diagnostic(`${details.type} legal control: ${event.accepted ? "accepted" : event.reason}`);
    }
    if (details.decodedContentChanged) {
      if (event.reason !== CONTROL_REASONS[details.type]) changedContentRejectedForDifferentReason += 1;
    }
  }
  for (const [type, counts] of reasonCounts) {
    assert.equal(
      [...counts.values()].reduce((sum, count) => sum + count, 0),
      mutationCounts[type] + boundaryCounts[type],
    );
    const topReasons = [...counts.entries()]
      .sort((left, right) => right[1] - left[1] || (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0))
      .slice(0, 5);
    t.diagnostic(`${type} rejection reasons: ${JSON.stringify(topReasons)}`);
  }
  assert.ok(
    changedContentRejectedForDifferentReason > 0,
    "changed successfully decoded mutations must not all be rejected for the control-group reasons",
  );
});

test("twenty payload mutations per type decode identically in independent Node processes", () => {
  const vectors = formalSeedPayloads();
  const marketDecoderUrl = JSON.stringify(new URL("../src/market-payload.mjs", import.meta.url).href);
  const mintDecoderUrl = JSON.stringify(new URL("../src/mint-payload-v3.mjs", import.meta.url).href);
  const claimDecoderUrl = JSON.stringify(new URL("../src/claim-payload.mjs", import.meta.url).href);
  const canonicalDecoderUrl = JSON.stringify(
    new URL("../../packages/zsat-core/src/encoding/market-payload-payloads.mjs", import.meta.url).href,
  );
  const script = `
    import { decodeMarketPayload } from ${marketDecoderUrl};
    import { decodeMintPayloadV4 } from ${mintDecoderUrl};
    import { decodeClaimPayload } from ${claimDecoderUrl};
    import { decodeCanonicalBinaryPayload } from ${canonicalDecoderUrl};
    const input = JSON.parse(process.argv[1]);
    const decoders = {
      MINT: decodeMintPayloadV4,
      CLAIM: decodeClaimPayload,
      LIST: decodeMarketPayload,
      BUY: decodeMarketPayload,
      CANCEL: decodeMarketPayload,
      TRANSFER: (payload) => decodeCanonicalBinaryPayload(payload, "TRANSFER"),
      STAKE: decodeMarketPayload,
      DIGEST: decodeMarketPayload,
      UNSTAKE: decodeMarketPayload,
    };
    const decodeOutcome = ${decodeOutcome.toString()};
    const outcomes = input.samples.map(({ type, hex, mutation }) => {
      try {
        return decodeOutcome(type, Buffer.from(hex, "hex"));
      } catch (error) {
        throw new Error(
          type +
            " seed=" +
            input.seed +
            " mutation=" +
            mutation +
            " decoder threw " +
            error.name +
            ": " +
            error.message,
        );
      }
    });
    process.stdout.write(JSON.stringify(outcomes));
  `;

  const random = createSplitMix64(SEED ^ 0x50524f434553534en);
  for (const [type, payload] of vectors) {
    const samples = [];
    const parentOutcomes = [];
    for (let index = 0; index < 20; index += 1) {
      const mutated = mutate(payload, random, index % 5);
      samples.push({ type, hex: mutated.toString("hex"), mutation: index });
      try {
        parentOutcomes.push(decodeOutcome(type, mutated));
      } catch (error) {
        assert.fail(`${type} seed=${SEED} mutation=${index} parent decoder threw ${error.name}: ${error.message}`);
      }
    }
    const input = JSON.stringify({ seed: SEED.toString(), samples });
    const results = [0, 1].map(() =>
      spawnSync(process.execPath, ["--input-type=module", "-e", script, input], { encoding: "utf8" }),
    );
    assert.equal(results[0].status, 0, `${type} child process 1 must exit normally: ${results[0].stderr}`);
    assert.equal(results[1].status, 0, `${type} child process 2 must exit normally: ${results[1].stderr}`);
    const childOutcomes = JSON.parse(results[0].stdout);
    assert.deepEqual(childOutcomes, JSON.parse(results[1].stdout), `${type} child outcomes must match`);
    assert.deepEqual(childOutcomes, parentOutcomes, `${type} child and parent outcomes must match`);
    assert.equal(childOutcomes.length, 20, `${type} must compare 20 mutated payload outcomes`);
  }
});

test("upgrade voting is represented by DIGEST signals, not a separate payload codec", () => {
  assert.equal(Object.hasOwn(decoders, "UPGRADE_VOTE"), false);
});

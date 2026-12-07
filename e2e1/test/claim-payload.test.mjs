import test from "node:test";
import assert from "node:assert/strict";
import {
  computeClaimPayloadHash as computeClaimPayloadHashForNetwork,
  encodeClaimPayload,
  decodeClaimPayload,
} from "../src/claim-payload.mjs";
import {
  deriveClaimNote,
  recoverClaimNotesFromChain,
  recoverClaimNotesFromSeed,
  verifyClaimTransaction,
} from "../src/claim-verifier.mjs";
import { deriveBuyerOneTimeKey } from "../src/market-settlement.mjs";
import { buyerKeyIndexWasUsed } from "../src/buyer-index-wallet.mjs";
import { encodeGroth16Proof } from "../src/groth16-proof-binary.mjs";
import { readFile } from "node:fs/promises";
import { VERIFICATION_KEY_ERROR_CODES } from "../../packages/zsat-core/src/rules/verification-key-errors.mjs";
import { payloadCarrier } from "../wallet-api/shared.mjs";
import { estimateTxVsize } from "../src/consensus.mjs";

// These tests run on regtest (config.json); C5 puts the network name in every v3 statement hash.
const computeClaimPayloadHash = (payload, options = {}) =>
  computeClaimPayloadHashForNetwork(payload, { network: "regtest", ...options });

const payload = {
  type: "CLAIM",
  version: 3,
  records: [{ recordId: "mint:buyer" }, { recordId: "mint:referral" }],
  ticket: { ownerPk: "25", buyerKeyIndex: "4" },
  fees: { feeSats: 2200, feeOutputIndex: 2 },
  proofs: [
    { ownerId: "17", proof: "p1" },
    { ownerId: "19", proof: "p2" },
  ],
};

test("claim payload hash commits references, the merged ticket and fees", () => {
  const hash = computeClaimPayloadHash(payload);
  assert.equal(hash, "17326759643400077133574755692141243718461661797078095353518318514558563593706");
  assert.equal(
    hash,
    computeClaimPayloadHash({
      ...payload,
      records: payload.records.map((r) => ({ ...r })).reverse(),
    }),
  );
  assert.notEqual(
    hash,
    computeClaimPayloadHash({
      ...payload,
      fees: { ...payload.fees, feeSats: 2201 },
    }),
  );
  assert.throws(
    () =>
      computeClaimPayloadHash({
        ...payload,
        ticket: { ...payload.ticket, commitment: "102" },
      }),
    /merged ticket fields are invalid/,
  );
  assert.notEqual(
    hash,
    computeClaimPayloadHash({
      ...payload,
      records: [{ recordId: "mint:other" }, payload.records[1]],
    }),
  );
  assert.notEqual(
    hash,
    computeClaimPayloadHash({
      ...payload,
      referrerPayoutScriptHex: `0014${"ab".repeat(20)}`,
      payoutSeq: "0",
    }),
  );
  assert.throws(
    () =>
      computeClaimPayloadHash({
        ...payload,
        referrerPayoutScriptHex: "0014abcd",
      }),
    /standard-length/,
  );
  assert.throws(() => encodeClaimPayload({ ...payload, referrerPayoutScriptHex: "0014abcd" }), /standard-length/);
});

test("claim payload round-trips and excludes proofs from the statement hash", async () => {
  const proof = JSON.parse(
    await readFile(
      new URL("../fixtures/stage-c-regtest/stage-e-market/low-burn-list-1-payload.json", import.meta.url),
      "utf8",
    ),
  ).listingProof.proof;
  const proofBytes = encodeGroth16Proof(proof);
  const binaryPayload = {
    ...payload,
    proofs: [{ ownerId: "17", proof: { proof: proofBytes } }],
  };
  const bytes = encodeClaimPayload(binaryPayload);
  const decoded = decodeClaimPayload(bytes);
  assert.equal(decoded.proofs[0].proof instanceof Uint8Array, true);
  assert.equal(Object.hasOwn(decoded.proofs[0], "publicSignals"), false);
  assert.throws(() => encodeClaimPayload(payload), /fixed-width binary/);
  assert.equal(
    computeClaimPayloadHash(payload),
    computeClaimPayloadHash({
      ...payload,
      proofs: [{ ownerId: "17", proof: "different" }],
    }),
  );
});

test("claim payload encoder enforces the measured 50-reference carrier cap and rejects legacy v1", () => {
  const records = Array.from({ length: 51 }, (_, i) => ({
    recordId: `record-${i}`,
  }));
  assert.throws(() => encodeClaimPayload({ ...payload, records }), /50/);
  assert.throws(() => encodeClaimPayload({ ...payload, version: 1 }), /invalid CLAIM payload/);
});

test("maximum CLAIM payload fits the inline leaf carrier and 50-record fee tier", async () => {
  const proofFixture = JSON.parse(
    await readFile(
      new URL("../fixtures/stage-c-regtest/stage-e-market/low-burn-list-1-payload.json", import.meta.url),
      "utf8",
    ),
  ).listingProof.proof;
  const maximumPayload = encodeClaimPayload({
    ...payload,
    records: Array.from({ length: 50 }, (_, index) => ({
      recordId: index.toString(16).padStart(64, "0"),
    })),
    proofs: [{ ownerId: "17", proof: { proof: encodeGroth16Proof(proofFixture) } }],
  });
  const carrier = payloadCarrier(maximumPayload.toString("hex"), "11".repeat(32));
  const leaf = Buffer.from(carrier.leaves[0].script);
  for (let offset = 0; offset < maximumPayload.length; offset += 520) {
    assert.equal(leaf.includes(maximumPayload.subarray(offset, Math.min(offset + 520, maximumPayload.length))), true);
  }
  assert.deepEqual(estimateTxVsize("CLAIM", { recordCount: 50 }), {
    commitVsize: 153,
    revealVsize: 1902,
    totalVsize: 2055,
  });
});

test("registration-only CLAIM round-trips and proves exactly one owner without claiming notes", async () => {
  const proofFixture = JSON.parse(
    await readFile(
      new URL("../fixtures/stage-c-regtest/stage-e-market/low-burn-list-1-payload.json", import.meta.url),
      "utf8",
    ),
  ).listingProof.proof;
  const proofBytes = encodeGroth16Proof(proofFixture);
  const registration = {
    ...payload,
    records: [],
    proofs: [{ ownerId: "17", proof: { proof: proofBytes } }],
    referrerPayoutScriptHex: `0014${"ab".repeat(20)}`,
    payoutSeq: "0",
  };
  const encoded = encodeClaimPayload(registration);
  const nextSequenceRegistration = { ...registration, payoutSeq: "1" };
  assert.notEqual(computeClaimPayloadHash(registration), computeClaimPayloadHash(nextSequenceRegistration));
  assert.throws(
    () => computeClaimPayloadHash(registration, { expectedPayoutSeq: 1 }),
    /does not match the current referrer sequence/,
  );
  assert.equal(
    computeClaimPayloadHash(registration),
    "11271542792060756773550679903742648071937815805488490061635383434475654754783",
  );
  assert.deepEqual(decodeClaimPayload(encoded).records, []);
  const result = await verifyClaimTransaction({
    payload: registration,
    txid: "ab".repeat(32),
    height: 100,
    closeHeight: 100,
    entitlements: new Map(),
    config: {
      protocol: { asset_id: 0, network: "regtest" },
      mint: { claim_rho_domain: "6508617716810206808" },
    },
    verifyOwnerProof: async ({ ownerId }) => ownerId === "17",
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.recordIds, []);
  assert.equal(result.totalValueAtomic, "0");
  assert.deepEqual(result.owners, ["17"]);
  assert.deepEqual(result.notes, []);
  assert.throws(
    () =>
      encodeClaimPayload({
        ...registration,
        proofs: [
          { ownerId: "17", proof: { proof: proofBytes } },
          { ownerId: "19", proof: { proof: proofBytes } },
        ],
      }),
    /exactly one owner proof/,
  );
});

test("C5: an owner proof made for a signet statement does not verify on mainnet", async () => {
  const registration = {
    ...payload,
    records: [],
    proofs: [{ ownerId: "17", proof: { proof: "signet" } }],
    referrerPayoutScriptHex: `0014${"ab".repeat(20)}`,
    payoutSeq: "0",
  };
  const signetHash = computeClaimPayloadHashForNetwork(registration, { network: "signet" });
  const mainnetHash = computeClaimPayloadHashForNetwork(registration, { network: "mainnet" });
  assert.notEqual(signetHash, mainnetHash);
  assert.throws(() => computeClaimPayloadHashForNetwork(registration), /requires the network name/);
  assert.throws(() => computeClaimPayloadHashForNetwork(registration, { network: "testnet" }), /requires the network/);
  // The proof binds the statement hash it was made for, as a real owner proof does.
  const verifyOwnerProof = async ({ claimPayloadHash }) => claimPayloadHash === signetHash;
  const verifyOn = (network) =>
    verifyClaimTransaction({
      payload: registration,
      txid: "ab".repeat(32),
      height: 100,
      closeHeight: 100,
      entitlements: new Map(),
      config: { protocol: { asset_id: 0, network }, mint: { claim_rho_domain: "6508617716810206808" } },
      verifyOwnerProof,
    });
  const onSignet = await verifyOn("signet");
  assert.equal(onSignet.ok, true, onSignet.reason);
  const replayed = await verifyOn("mainnet");
  assert.equal(replayed.ok, false);
  assert.match(replayed.reason, /CLAIM owner proof is invalid for 17/);
});

test("legacy CLAIM v2 payloads are rejected by the formal decoder", () => {
  const historicalPayload = {
    ...payload,
    version: 2,
    ticket: { ...payload.ticket, commitment: "101" },
  };
  const body = Buffer.from(JSON.stringify(historicalPayload));
  const length = Buffer.alloc(4);
  length.writeUInt32LE(body.length);
  const legacy = Buffer.concat([Buffer.from("ZSAT"), Buffer.from([1, 6, 2]), length, body]);

  assert.throws(() => decodeClaimPayload(legacy), /unsupported payload rule version/);
});

test("claim verifier checks close height, canonical pending rows, proofs, and txid-bound commitments", async () => {
  const config = {
    protocol: { asset_id: 0, network: "regtest" },
    mint: { claim_rho_domain: "6508617716810206808" },
  };
  const row = {
    recordId: "mint:buyer",
    ownerId: "17",
    valueAtomic: "100",
    credits: 5,
    claimed: false,
  };
  const txid = "ab".repeat(32);
  const ticket = { ownerPk: "25", buyerKeyIndex: "4" };

  const payload = {
    type: "CLAIM",
    version: 3,
    records: [{ recordId: row.recordId }],
    ticket,
    fees: { feeSats: 2200, feeOutputIndex: 2 },
    proofs: [{ ownerId: "17", proof: { proof: "valid" } }],
  };
  const entitlements = new Map([[row.recordId, { ownerId: "17", valueAtomic: "100", credits: 5, claimed: false }]]);
  const verifyOwnerProof = async ({ ownerId, claimPayloadHash, proof }) =>
    ownerId === "17" && claimPayloadHash === computeClaimPayloadHash(payload) && proof.proof === "valid";
  assert.equal(
    (
      await verifyClaimTransaction({
        payload,
        txid,
        height: 100,
        closeHeight: 100,
        entitlements,
        config,
        verifyOwnerProof,
      })
    ).ok,
    true,
  );
  assert.match(
    (
      await verifyClaimTransaction({
        payload,
        txid,
        height: 99,
        closeHeight: 100,
        entitlements,
        config,
        verifyOwnerProof,
      })
    ).reason,
    /before mint close/,
  );
  const changed = structuredClone(payload);
  changed.ticket.commitment = "99";
  assert.match(
    (
      await verifyClaimTransaction({
        payload: changed,
        txid,
        height: 100,
        closeHeight: 100,
        entitlements,
        config,
        verifyOwnerProof: async () => true,
      })
    ).reason,
    /merged ticket fields are invalid/,
  );
});

test("a verification-key deployment error escapes CLAIM verification instead of rejecting the claim", async () => {
  const config = {
    protocol: { asset_id: 0, network: "regtest" },
    mint: { claim_rho_domain: "6508617716810206808" },
  };
  const row = {
    recordId: "mint:buyer",
    ownerId: "17",
    valueAtomic: "100",
    credits: 5,
    claimed: false,
  };
  const txid = "ab".repeat(32);
  const ticket = { ownerPk: "25", buyerKeyIndex: "4" };

  const payload = {
    type: "CLAIM",
    version: 3,
    records: [{ recordId: row.recordId }],
    ticket,
    fees: { feeSats: 2200, feeOutputIndex: 2 },
    proofs: [{ ownerId: "17", proof: { proof: "valid" } }],
  };
  const entitlements = new Map([[row.recordId, { ownerId: "17", valueAtomic: "100", credits: 5, claimed: false }]]);
  const keyError = Object.assign(new Error("verification key hash mismatch for claim-owner"), {
    code: VERIFICATION_KEY_ERROR_CODES.HASH_MISMATCH,
  });
  await assert.rejects(
    verifyClaimTransaction({
      payload,
      txid,
      height: 100,
      closeHeight: 100,
      entitlements,
      config,
      verifyOwnerProof: async () => {
        throw keyError;
      },
    }),
    { code: "ERR_VERIFICATION_KEY_HASH_MISMATCH" },
  );
  // An ordinary verifier failure is still just an invalid claim.
  const ordinary = await verifyClaimTransaction({
    payload,
    txid,
    height: 100,
    closeHeight: 100,
    entitlements,
    config,
    verifyOwnerProof: async () => {
      throw new Error("malformed proof bytes");
    },
  });
  assert.deepEqual(ordinary, { ok: false, reason: "malformed proof bytes" });
});

test("thirty CLAIM rows for one owner share exactly one owner proof", async () => {
  const config = {
    protocol: { asset_id: 0, network: "regtest" },
    mint: { claim_rho_domain: "6508617716810206808" },
  };
  const txid = "cd".repeat(32),
    ownerId = "71";
  const records = [];
  const entitlements = new Map();
  for (let sequence = 0; sequence < 30; sequence++) {
    const row = {
      recordId: `record-${sequence}`,
      ownerId,
      valueAtomic: "100",
      credits: 1,
      claimed: false,
    };
    records.push({ recordId: row.recordId });
    entitlements.set(row.recordId, {
      ownerId,
      valueAtomic: row.valueAtomic,
      credits: row.credits,
      claimed: false,
    });
  }
  const ticket = { ownerPk: "100", buyerKeyIndex: "0" };

  const claim = {
    type: "CLAIM",
    version: 3,
    records,
    ticket,
    fees: { feeSats: 1000, feeOutputIndex: 0 },
    proofs: [{ ownerId, proof: { ok: true } }],
  };
  let proofCalls = 0;
  const result = await verifyClaimTransaction({
    payload: claim,
    txid,
    height: 100,
    closeHeight: 100,
    entitlements,
    config,
    verifyOwnerProof: async ({ ownerId: provedOwner, claimPayloadHash, proof }) => {
      proofCalls++;
      return provedOwner === ownerId && claimPayloadHash === computeClaimPayloadHash(claim) && proof.ok;
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.notes.length, 1);
  assert.equal(result.recordIds.length, 30);
  assert.equal(result.notes[0].valueAtomic, "3000");
  assert.equal(proofCalls, 1);
});

test("merged cross-owner ticket requires each owner to approve the same aggregate statement", async () => {
  const config = {
    protocol: { asset_id: 0, network: "regtest" },
    mint: { claim_rho_domain: "6508617716810206808" },
  };
  const txid = "ef".repeat(32),
    records = [{ recordId: "a" }, { recordId: "b" }];
  const entitlements = new Map([
    ["a", { ownerId: "17", valueAtomic: "100", credits: 2, claimed: false }],
    ["b", { ownerId: "19", valueAtomic: "300", credits: 3, claimed: false }],
  ]);
  const ticket = { ownerPk: "25", buyerKeyIndex: "4" };

  const claim = {
    type: "CLAIM",
    version: 3,
    records,
    ticket,
    fees: { feeSats: 1000, feeOutputIndex: 0 },
    proofs: [
      { ownerId: "17", proof: "owner-17" },
      { ownerId: "19", proof: "owner-19" },
    ],
  };
  const approved = new Set();
  const verifyOwnerProof = async ({ ownerId, claimPayloadHash, proof }) => {
    approved.add(ownerId);
    return claimPayloadHash === computeClaimPayloadHash(claim) && proof === `owner-${ownerId}`;
  };
  const result = await verifyClaimTransaction({
    payload: claim,
    txid,
    height: 100,
    closeHeight: 100,
    entitlements,
    config,
    verifyOwnerProof,
  });
  assert.equal(result.ok, true, result.reason);
  assert.deepEqual(approved, new Set(["17", "19"]));
  assert.equal(result.notes.length, 1);
  assert.equal(result.notes[0].ownerPk, "25");
  assert.equal(result.totalCredits, 5);
  assert.deepEqual(result.recordIds, ["a", "b"]);
});

test("CLAIM rejects repeated owner proofs and proof counts different from distinct owners", async () => {
  const config = {
    protocol: { asset_id: 0, network: "regtest" },
    mint: { claim_rho_domain: "6508617716810206808" },
  };
  const txid = "ab".repeat(32);
  const records = [{ recordId: "one" }];
  const entitlements = new Map([["one", { ownerId: "17", valueAtomic: "100", credits: 1, claimed: false }]]);
  const ticket = { ownerPk: "25", buyerKeyIndex: "4" };

  const base = {
    type: "CLAIM",
    version: 3,
    records,
    ticket,
    fees: { feeSats: 1000, feeOutputIndex: 0 },
  };
  const duplicated = await verifyClaimTransaction({
    payload: {
      ...base,
      proofs: [
        { ownerId: "17", proof: 1 },
        { ownerId: "17", proof: 2 },
      ],
    },
    txid,
    height: 10,
    closeHeight: 10,
    entitlements,
    config,
    verifyOwnerProof: async () => true,
  });
  assert.deepEqual(duplicated, {
    ok: false,
    reason: "CLAIM contains duplicate owner proofs",
  });

  const wrongCount = await verifyClaimTransaction({
    payload: { ...base, proofs: [] },
    txid,
    height: 10,
    closeHeight: 10,
    entitlements,
    config,
    verifyOwnerProof: async () => true,
  });
  assert.deepEqual(wrongCount, {
    ok: false,
    reason: "CLAIM proof count must equal distinct owner count",
  });
});

test("wallet seed and chain CLAIM record recover the same one-time note", async () => {
  const config = {
    protocol: { asset_id: 0, network: "regtest" },
    mint: { claim_rho_domain: "6508617716810206808" },
  };
  const seedHex = "73".repeat(32),
    claimTxid = "ac".repeat(32),
    buyerKeyIndex = 12;
  const key = await deriveBuyerOneTimeKey({ seedHex, keyIndex: buyerKeyIndex });
  const row = {
    recordId: "record-1",
    ownerId: "17",
    oneTimeOwnerPk: key.buyerPk,
    buyerKeyIndex,
    sequence: 0,
    valueAtomic: "500",
    credits: 2,
  };
  row.noteCommitment = (await deriveClaimNote({ txid: claimTxid, sequence: 0, row, config })).commitment;
  const recovered = await recoverClaimNotesFromSeed({
    seedHex,
    claimTxid,
    ticket: {
      ownerPk: key.buyerPk,
      buyerKeyIndex,
      commitment: row.noteCommitment,
    },
    valueAtomic: "500",
    credits: 2,
    config,
  });
  assert.equal(recovered.notes.length, 1);
  assert.equal(recovered.notes[0].commitment, row.noteCommitment);
  assert.equal(recovered.notes[0].ownerPk, key.buyerPk);
  assert.equal(buyerKeyIndexWasUsed(buyerKeyIndex), true);
  const chainRecovery = await recoverClaimNotesFromChain({
    seedHex,
    records: [
      {
        claimTxid,
        ticket: {
          ownerPk: key.buyerPk,
          buyerKeyIndex,
          commitment: row.noteCommitment,
        },
        valueAtomic: "500",
        credits: 2,
      },
    ],
    config,
  });
  assert.equal(chainRecovery.notes.length, 1);
  assert.equal(chainRecovery.notes[0].buyerKeyIndex, "12");
});

// Review 23 H-1 and M-4: a body v5 MINT that names a referrer must never stop a wallet scan, and a node with the
// original rule ("zsat-note-v1", signet) must read a v5 MINT as it did before v5 existed: an undecodable payload, so
// its block records (payloads, payloadDecodeFailureCount, scanAcc) do not depend on whether the node knows v5.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { encodeMintPayloadV5, computeMintV4Hbody } from "../src/mint-payload-v3.mjs";
import { encodeEnvelope, ENVELOPE_TYPES } from "../src/exp2/envelope.mjs";
import { verifyMarketReplayMint } from "../src/market-chain-replay.mjs";
import { computeClaimPayloadHash, encodeClaimPayload } from "../src/claim-payload.mjs";
import { createClaimOwnerProof, claimOwnerProofVerifierFor } from "../src/claim-owner-proof.mjs";
import { deriveMintOneTimeKeyFromSeed, scanNotesForViewKeys } from "../src/market-settlement-browser.mjs";
import { createChainFollower } from "../node-api/chain-follower.mjs";
import { notesScanView } from "../node-api/views.mjs";
import { createMarketChainState } from "./helpers/market-replay-testing.mjs";
import { withSyntheticPayloadCarriers } from "./helpers/payload-carrier-fixture.mjs";
import { poseidonHash } from "../../packages/zsat-core/src/rules/note-primitives.mjs";
import { mintReferralSats } from "../../packages/zsat-core/src/params/consensus.mjs";
import { BTC, REFERRER_NOW, btcConfig } from "./helpers/mint-referral-btc-fixture.mjs";

const btc = await btcConfig();
const legacy = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));
const sha = (value) => createHash("sha256").update(value).digest("hex");
const P1 = 100_000n;
const R1 = mintReferralSats(P1).referralSats;
const SEED = "11".repeat(32);
const buyerKey = await deriveMintOneTimeKeyFromSeed({ seedHex: SEED, keyIndex: 0 });
const A_SECRET = "123456789";
const A_PK = await poseidonHash([A_SECRET]);
const A_FUNDING = `0014${"a9".repeat(20)}`;
const PAYER = `0014${"aa".repeat(20)}`;

let txSequence = 0;
const nextTxid = () => sha(`mint-referral-btc-scan-${++txSequence}`);

function v5MintTx(config, { buyerPk, referrerPk = "0", payer = PAYER, referralSats = 0n, bodyVersion = 5 }) {
  const outputs = [
    { sats: config.mint.p2a_marker_sats, scriptHex: config.mint.p2a_marker_script },
    { sats: Number(P1 - referralSats), scriptHex: config.mint.treasury_script },
    { sats: 25_000, scriptHex: config.mint.voucher_pool_script },
    ...(referralSats > 0n ? [{ sats: Number(referralSats), scriptHex: REFERRER_NOW }] : []),
  ];
  const record = {
    requestedShares: 1,
    paymentSats: String(P1),
    voucherSats: "25000",
    buyerPk: String(buyerPk),
    buyerViewPk: Buffer.alloc(32, 1),
    buyerCiphertext: Buffer.alloc(176, 2),
    referral: { referrerPk: String(referrerPk) },
    encodingVersion: 5,
    hbody: "0",
    envelope: encodeEnvelope({ type: ENVELOPE_TYPES.MINT, assetId: 0 }),
  };
  record.hbody = computeMintV4Hbody({ record, outputs }).toString();
  const payload = encodeMintPayloadV5(record);
  // A body version no rule has ever decoded: what a node without v5 support made of a v5 MINT.
  if (bodyVersion !== 5) payload[8] = bodyVersion;
  return {
    txid: nextTxid(),
    inputs: [{ txid: nextTxid(), vout: 0, prevout: { sats: 50_000_000_000, scriptHex: payer } }],
    outputs,
    zsat_payload_hex: payload.toString("hex"),
  };
}

async function registrationTx() {
  const payload = {
    type: "CLAIM",
    version: 3,
    records: [],
    ticket: { ownerPk: "42", buyerKeyIndex: "7" },
    fees: { feeSats: 1000, feeOutputIndex: 0 },
    referrerPayoutScriptHex: REFERRER_NOW,
    payoutSeq: "0",
    proofs: [],
  };
  const claimPayloadHash = computeClaimPayloadHash(payload, { network: "regtest" });
  payload.proofs.push({
    ownerId: A_PK,
    proof: await createClaimOwnerProof({ network: "regtest", ownerId: A_PK, claimPayloadHash, spendSecret: A_SECRET }),
  });
  const change = `0014${"cd".repeat(20)}`;
  return {
    txid: nextTxid(),
    inputs: [{ txid: nextTxid(), vout: 0, prevout: { sats: 10_000, scriptHex: change } }],
    outputs: [{ sats: 9_000, scriptHex: change }],
    zsat_payload_hex: encodeClaimPayload(payload).toString("hex"),
  };
}

// A node following the chain (heights 0..n) with the formal replay; returns its /notes/scan wire JSON.
async function follow(config, blocks, followerOptions = {}) {
  const chain = withSyntheticPayloadCarriers(blocks).map((block, height, all) => ({
    ...block,
    hash: block.blockHash,
    previous_hash: height === 0 ? null : all[height - 1].blockHash,
  }));
  const chainState = await createMarketChainState({
    config,
    claimAware: true,
    verifyMint: verifyMarketReplayMint,
    verifyClaimOwnerProof: claimOwnerProofVerifierFor("regtest"),
  });
  const follower = createChainFollower({
    chainState,
    network: "regtest",
    blockSource: {
      getTipHeight: async () => chain.length - 1,
      getBlockHash: async (height) => chain[height].hash,
      getMarketBlock: async (height) => chain[height],
    },
    ...followerOptions,
  });
  await follower.sync();
  assert.equal(follower.stoppedReason, null);
  const view = await follower.read((snapshot) => notesScanView(snapshot, { fromHeight: 0, limit: 1_000 }));
  return JSON.parse(JSON.stringify(view, (key, value) => (typeof value === "bigint" ? value.toString() : value)));
}

const chainOf = (transactionsByHeight) =>
  transactionsByHeight.map((transactions, height) => ({ height, transactions }));

test("btc-10pct: a wallet scan over a v5 MINT paying its referrer recognizes the buyer, never throws", async () => {
  const qualifyA = v5MintTx(btc, { buyerPk: A_PK, payer: A_FUNDING });
  const referred = v5MintTx(btc, { buyerPk: buyerKey.buyerPk, referrerPk: A_PK, referralSats: R1 });
  const { blocks } = await follow(btc, chainOf([[], [qualifyA], [await registrationTx()], [referred]]), {
    referralMode: BTC,
  });
  const block = blocks.find((candidate) => candidate.height === 3);
  assert.deepEqual(
    block.payloads.map((payload) => payload.txid),
    [referred.txid],
  );
  const [mint] = block.mints;
  assert.equal(mint.txid, referred.txid);
  assert.equal(mint.referrerPk, A_PK);
  assert.equal(mint.referralPaidSats, R1.toString());

  const scan = await scanNotesForViewKeys({ blocks, viewKeys: [], seedHex: SEED, requireCommittedRoots: false });
  const owned = scan.pendingEntitlements.filter((entry) => entry.txid === referred.txid);
  assert.equal(owned.length, 1);
  assert.equal(owned[0].buyerPk, String(buyerKey.buyerPk));
  assert.equal(owned[0].mintKeyIndex, 0);
  assert.equal(owned[0].allocatedAtomic, "1000000000000");
  assert.deepEqual(
    scan.warnings.filter((warning) => warning.txid === referred.txid),
    [],
  );
});

test("the original rule: a v5 MINT is undecodable, so block records equal those of a node without v5", async () => {
  // The same chain twice: once with a v5 MINT naming a referrer, once with that payload's body byte set to 6, which
  // no version of the node has ever decoded (as a pre-v5 node saw v5).
  const ownMint = { buyerPk: buyerKey.buyerPk, referrerPk: "777", referralSats: R1 };
  const v5 = v5MintTx(legacy, ownMint);
  const undecodable = { ...v5, zsat_payload_hex: v5MintTx(legacy, { ...ownMint, bodyVersion: 6 }).zsat_payload_hex };
  assert.notEqual(v5.zsat_payload_hex, undecodable.zsat_payload_hex);
  const withV5 = await follow(legacy, chainOf([[], [], [v5], []]));
  const withoutV5 = await follow(legacy, chainOf([[], [], [undecodable], []]));
  const block = withV5.blocks.find((candidate) => candidate.height === 2);
  assert.deepEqual(block.payloads, []);
  assert.equal(block.payloadDecodeFailureCount, 1);
  assert.deepEqual(block.mints, []);
  assert.deepEqual(
    withV5.blocks.map(({ payloads, payloadDecodeFailureCount, scanAcc, stateRoot }) => ({
      payloads,
      payloadDecodeFailureCount,
      scanAcc,
      stateRoot,
    })),
    withoutV5.blocks.map(({ payloads, payloadDecodeFailureCount, scanAcc, stateRoot }) => ({
      payloads,
      payloadDecodeFailureCount,
      scanAcc,
      stateRoot,
    })),
  );
  assert.ok(withV5.blocks.every((candidate) => typeof candidate.scanAcc === "string"));
  // The wallet scan of the same records neither throws nor finds the (invalid) MINT.
  const scan = await scanNotesForViewKeys({
    blocks: withV5.blocks,
    viewKeys: [],
    seedHex: SEED,
    requireCommittedRoots: false,
  });
  assert.deepEqual(scan.pendingEntitlements, []);
});

test("btc-10pct: a v4 MINT is undecodable to the node, as v5 is under the original rule", async () => {
  const { blocks } = await follow(btc, chainOf([[], [v5MintTx(btc, { buyerPk: A_PK, bodyVersion: 4 })]]), {
    referralMode: BTC,
  });
  assert.deepEqual(blocks[1].payloads, []);
  assert.equal(blocks[1].payloadDecodeFailureCount, 1);
});

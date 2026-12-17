// Review 25 M-2: one wallet signs two different MINTs with the same mintKeyIndex (the first one still unconfirmed when
// the page reloads, or a second tab). Both carry the same buyerPk. What the chain, the wallet scan, seed recovery and
// CLAIM make of that, run against the formal replay with the original rule ("zsat-note-v1", as on signet).
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createMintPayloadV4 } from "../src/mint-builder.mjs";
import { verifyMarketReplayMint } from "../src/market-chain-replay.mjs";
import { claimOwnerProofVerifierFor } from "../src/claim-owner-proof.mjs";
import { deriveMintOneTimeKeyFromSeed, scanNotesForViewKeys } from "../src/market-settlement-browser.mjs";
import { scanMintKeys } from "../wallet-api/index.mjs";
import { replayMarketBlocks as replayWithoutCarriers } from "../src/market-chain-replay.mjs";
import { createClaimOwnerProof } from "../src/claim-owner-proof.mjs";
import { computeClaimPayloadHash, encodeClaimPayload } from "../src/claim-payload.mjs";
import { MINT_DURATION_BLOCKS } from "../../packages/zsat-core/src/params/consensus.mjs";
import { createChainFollower } from "../node-api/chain-follower.mjs";
import { notesScanView } from "../node-api/views.mjs";
import { createMarketChainState } from "./helpers/market-replay-testing.mjs";
import { withSyntheticPayloadCarriers } from "./helpers/payload-carrier-fixture.mjs";

const config = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));
const sha = (value) => createHash("sha256").update(value).digest("hex");
const SEED = "22".repeat(32);
const key0 = await deriveMintOneTimeKeyFromSeed({ seedHex: SEED, keyIndex: 0 });
let sequence = 0;
const nextTxid = () => sha(`mint-key-reuse-${++sequence}`);

async function mintTx(treasurySats) {
  const outputs = [
    { sats: config.mint.p2a_marker_sats, scriptHex: config.mint.p2a_marker_script },
    { sats: treasurySats, scriptHex: config.mint.treasury_script },
    { sats: 25_000, scriptHex: config.mint.voucher_pool_script },
  ];
  const mint = await createMintPayloadV4({
    requestedShares: 1,
    outputs,
    config,
    buyerSpendSecret: key0.buyerSpendSecret,
  });
  return {
    txid: nextTxid(),
    inputs: [{ txid: nextTxid(), vout: 0, prevout: { sats: 1_000_000, scriptHex: `0014${"ab".repeat(20)}` } }],
    outputs,
    zsat_payload_hex: mint.payloadHex,
    buyerPk: String(mint.buyerPk),
  };
}

const jsonOf = (value) => JSON.parse(JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v)));

async function follow(blocks) {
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
  });
  await follower.sync();
  assert.equal(follower.stoppedReason, null);
  return jsonOf(await follower.read((snapshot) => notesScanView(snapshot, { fromHeight: 0, limit: 100 })));
}

const first = await mintTx(125_000);
const second = await mintTx(130_000);
assert.equal(first.buyerPk, second.buyerPk);

test("M-2: two MINTs signed with one mintKeyIndex are both accepted, both found by the wallet scan", async () => {
  const { blocks } = await follow([[], [first], [second]].map((transactions, height) => ({ height, transactions })));
  const rows = blocks.flatMap((block) => block.mints);
  assert.deepEqual(
    rows.map((row) => row.txid),
    [first.txid, second.txid],
  );
  assert.ok(rows.every((row) => row.buyerPk === first.buyerPk && row.allocatedAtomic === "900000000000"));
  // Different txids: different entitlement ids (sha256(txid:buyer)) and note rho (from the txid).
  assert.notEqual(rows[0].entitlementIds[0], rows[1].entitlementIds[0]);

  const scan = await scanNotesForViewKeys({ blocks, viewKeys: [], seedHex: SEED, requireCommittedRoots: false });
  const owned = scan.pendingEntitlements.filter((entry) => entry.buyerPk === first.buyerPk);
  assert.deepEqual(
    owned.map((entry) => [entry.txid, entry.mintKeyIndex]),
    [
      [first.txid, 0],
      [second.txid, 0],
    ],
  );
  assert.equal(scan.nextMintKeyIndex, 1);
  // Seed recovery finds the index once; the MINTs are recovered by the scan above.
  const recovered = await scanMintKeys({
    walletSeedHex: SEED,
    isMintOwnerPk: (ownerPk) => String(ownerPk) === first.buyerPk,
  });
  assert.deepEqual(
    recovered.keys.map((key) => key.mintKeyIndex),
    [0],
  );
  assert.equal(recovered.nextMintKeyIndex, 1);
});

async function claimTx(recordIds, sequenceTag) {
  const payload = {
    type: "CLAIM",
    version: 3,
    records: recordIds.map((recordId) => ({ recordId })),
    ticket: { ownerPk: "42", buyerKeyIndex: String(7 + sequenceTag) },
    fees: { feeSats: 1000, feeOutputIndex: 0 },
    proofs: [],
  };
  const claimPayloadHash = computeClaimPayloadHash(payload, { network: "regtest" });
  payload.proofs.push({
    ownerId: first.buyerPk,
    proof: await createClaimOwnerProof({
      network: "regtest",
      ownerId: first.buyerPk,
      claimPayloadHash,
      spendSecret: key0.buyerSpendSecret,
    }),
  });
  return {
    txid: nextTxid(),
    tx_index: sequenceTag,
    inputs: [{ txid: nextTxid(), vout: 0, prevout: { sats: 10_000, scriptHex: `0014${"cd".repeat(20)}` } }],
    outputs: [{ sats: 9_000, scriptHex: `0014${"cd".repeat(20)}` }],
    zsat_payload_hex: encodeClaimPayload(payload).toString("hex"),
  };
}

test("M-2: after the MINT close both entitlements are claimable, in one CLAIM or in two", async () => {
  const buyerIds = [first, second].map((tx) => sha(Buffer.from(`${tx.txid}:buyer`)));
  const close = 1 + MINT_DURATION_BLOCKS;
  const replay = (claims) =>
    replayWithoutCarriers({
      blocks: withSyntheticPayloadCarriers([
        { height: 1, blockHash: "a".repeat(64), transactions: [first, second] },
        { height: close, blockHash: "b".repeat(64), transactions: claims },
      ]),
      config,
      claimAware: true,
      verifyMint: verifyMarketReplayMint,
      verifyClaimOwnerProof: claimOwnerProofVerifierFor("regtest"),
    });
  for (const claims of [
    [await claimTx(buyerIds, 0)],
    [await claimTx([buyerIds[0]], 0), await claimTx([buyerIds[1]], 1)],
  ]) {
    const result = await replay(claims);
    const events = result.events.filter((event) => event.type === "CLAIM");
    assert.equal(events.length, claims.length);
    assert.ok(
      events.every((event) => event.accepted),
      JSON.stringify(jsonOf(events)),
    );
    for (const id of buyerIds) assert.equal(result.ledger.pendingEntitlements.get(id)?.claimed, true, id);
    // Both buyer amounts reach circulation: nothing is lost or stuck.
    assert.equal(result.ledger.circulatingAtomic, 2n * 900_000_000_000n);
  }
});

// The rehearsal network runs in phase one: a TRANSFER is refused by its type, with no proof check. One in a MINT's
// block that names the MINT's buyer note commitment as an output, with a ciphertext of its own, leaves the MINT's note
// source as it was (txid, type, ciphertext), and the wallet still finds the mint. Real replay with the rehearsal's
// launch phase (on regtest), real follower, real wallet scan.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { buildCommitmentSources, createChainFollower } from "../node-api/chain-follower.mjs";
import { notesScanView } from "../node-api/views.mjs";
import { deriveMintOneTimeKeyFromSeed, scanNotesForViewKeys } from "../src/market-settlement-browser.mjs";
import { decodeZsatPayloadBrowser } from "../src/market-payload-browser.mjs";
import { encodeMintPayloadV5, computeMintV4Hbody } from "../src/mint-payload-v3.mjs";
import { encodeEnvelope, ENVELOPE_TYPES } from "../src/exp2/envelope.mjs";
import { verifyMarketReplayMint } from "../src/market-chain-replay.mjs";
import { mintBodyVersionForReferralMode } from "../../packages/zsat-core/src/encoding/mint-payload-v3.mjs";
import { mintReferralModeFor } from "../../packages/zsat-core/src/params/consensus.mjs";
import { launchPhaseFor } from "../../packages/zsat-core/src/params/launch-phase.mjs";
import { ruleVersionsFor } from "../../packages/zsat-core/src/params/rule-versions.mjs";
import { createMarketChainStateForTesting } from "./helpers/market-replay-testing.mjs";
import { syntheticBlockHash, withSyntheticPayloadCarriers } from "./helpers/payload-carrier-fixture.mjs";
import { btcConfig } from "./helpers/mint-referral-btc-fixture.mjs";
import mintKeyFixture from "../fixtures/mint-key-derivation.json" with { type: "json" };

const MINT_HEIGHT = 1;
const FUNDING = `0014${"a9".repeat(20)}`;
const BUYER_CIPHERTEXT_HEX = "02".repeat(176);
const config = await btcConfig();
const decoding = {
  mintBodyVersion: mintBodyVersionForReferralMode(mintReferralModeFor(config)),
  maxRuleVersion: ruleVersionsFor("regtest").maxSupportedVersion,
};
const sha = (label) => createHash("sha256").update(`rehearsal mint note source ${label}`).digest("hex");
const plain = (value) =>
  JSON.parse(JSON.stringify(value, (key, item) => (typeof item === "bigint" ? String(item) : item)));
const commitmentLeHex = (commitment) =>
  Buffer.from(BigInt(commitment).toString(16).padStart(64, "0"), "hex").reverse().toString("hex");
const { payloads: PHASE_TWO_PAYLOADS } = JSON.parse(
  await readFile(new URL("./fixtures/phase-two-payloads.json", import.meta.url), "utf8"),
);

// A one-share MINT (body v5, as on the rehearsal) to the wallet's first mint key.
async function mintTx() {
  const key = await deriveMintOneTimeKeyFromSeed({ seedHex: mintKeyFixture.seedHex, keyIndex: 0 });
  const outputs = [
    { sats: config.mint.p2a_marker_sats, scriptHex: config.mint.p2a_marker_script },
    { sats: 100_000, scriptHex: config.mint.treasury_script },
    { sats: 25_000, scriptHex: config.mint.voucher_pool_script },
  ];
  const record = {
    requestedShares: 1,
    paymentSats: "100000",
    voucherSats: "25000",
    buyerPk: String(key.buyerPk),
    buyerViewPk: Buffer.alloc(32, 1),
    buyerCiphertext: Buffer.from(BUYER_CIPHERTEXT_HEX, "hex"),
    referral: { referrerPk: "0" },
    encodingVersion: 5,
    hbody: "0",
    envelope: encodeEnvelope({ type: ENVELOPE_TYPES.MINT, assetId: 0 }),
  };
  record.hbody = computeMintV4Hbody({ record, outputs }).toString();
  return {
    txid: sha("mint"),
    inputs: [{ txid: sha("mint funding"), vout: 0, prevout: { sats: 50_000_000_000, scriptHex: FUNDING } }],
    outputs,
    zsat_payload_hex: encodeMintPayloadV5(record).toString("hex"),
  };
}

// The phase-two sample TRANSFER with its first output commitment replaced by `commitment` and its first ciphertext by
// other bytes. Each replaced value occurs exactly once in the payload.
function transferNaming(commitment) {
  const sampleHex = PHASE_TWO_PAYLOADS.TRANSFER.payloadHex;
  const sample = decodeZsatPayloadBrowser(sampleHex);
  const ownCommitmentHex = commitmentLeHex(sample.outputCommitments[0]);
  const ownCiphertextHex = sample.ciphertextsHex[0];
  for (const part of [ownCommitmentHex, ownCiphertextHex]) assert.equal(sampleHex.split(part).length, 2);
  const payloadHex = sampleHex
    .replace(ownCommitmentHex, commitmentLeHex(commitment))
    .replace(ownCiphertextHex, "cd".repeat(ownCiphertextHex.length / 2));
  const payload = decodeZsatPayloadBrowser(payloadHex);
  assert.equal(String(payload.outputCommitments[0]), String(commitment));
  return {
    txid: sha("transfer"),
    inputs: [{ txid: sha("transfer funding"), vout: 0, prevout: { sats: 10_000, scriptHex: FUNDING } }],
    outputs: [{ sats: 9_000, scriptHex: FUNDING }],
    zsat_payload_hex: payloadHex,
    otherCiphertextHex: payload.ciphertextsHex[0],
  };
}

// Follows blocks 0 and 1, block 1 holding `transactions`, under the rehearsal's launch phase.
async function follow(transactions) {
  const mint = { ...config.mint, max_shares: 10, lock_duration_blocks: 100, mint_start_height: MINT_HEIGHT };
  const options = {
    config: { ...config, mint },
    claimAware: true,
    // The verifier insists on the real mint size; only the replay counts down the small one.
    verifyMint: (mintContext) => verifyMarketReplayMint({ ...mintContext, config }),
    launchPhase: launchPhaseFor("rehearsal"),
  };
  const chain = withSyntheticPayloadCarriers([
    { height: 0, transactions: [] },
    { height: MINT_HEIGHT, transactions },
  ]).map((block) => ({
    ...block,
    hash: syntheticBlockHash(block.height),
    ...(block.height === 0 ? {} : { previous_hash: syntheticBlockHash(block.height - 1) }),
    transactions: block.transactions.map((tx, txIndex) => ({ ...tx, tx_index: txIndex })),
  }));
  const chainState = await createMarketChainStateForTesting(options);
  let events = [];
  const apply = chainState.apply;
  chainState.apply = async (block) => {
    const root = await apply(block);
    if (block.height === MINT_HEIGHT) events = [...(chainState.lastBlockEvents ?? [])];
    return root;
  };
  const follower = createChainFollower({
    chainState,
    network: "regtest",
    referralMode: mintReferralModeFor(config),
    blockSource: {
      getTipHeight: async () => chain.length - 1,
      getBlockHash: async (height) => chain[height].hash,
      getMarketBlock: async (height) => chain[height],
    },
  });
  const previousWarn = console.warn;
  console.warn = () => {};
  try {
    assert.equal(await follower.sync(), MINT_HEIGHT);
  } finally {
    console.warn = previousWarn;
  }
  const page = plain(await follower.read((snapshot) => notesScanView(snapshot, { fromHeight: 0, limit: 10_000 })));
  const record = page.blocks.find((block) => block.height === MINT_HEIGHT);
  const scan = await scanNotesForViewKeys({
    requireCommittedRoots: false,
    blocks: page.blocks.map((block) => ({ ...block, hash: undefined, stateRoot: undefined, noteRoot: undefined })),
    viewKeys: [],
    seedHex: mintKeyFixture.seedHex,
  });
  const sources = buildCommitmentSources(events, [], chain[MINT_HEIGHT].transactions, null, null, decoding);
  return { events, record, scan, sources };
}

const eventOf = (run, txid) => run.events.filter((event) => event.txid === txid);

let mint = null;
let reference = null;
let buyerCommitment = null;
test.before(async () => {
  mint = await mintTx();
  reference = await follow([mint]);
  buyerCommitment = String(eventOf(reference, mint.txid)[0].buyerNoteCommitment);
});

test("without the TRANSFER, the MINT's buyer note has the MINT as source and the wallet finds the mint", () => {
  assert.equal(eventOf(reference, mint.txid).length, 1);
  assert.equal(eventOf(reference, mint.txid)[0].accepted, true, eventOf(reference, mint.txid)[0].reason);
  assert.deepEqual(plain(reference.sources.get(buyerCommitment)), {
    txid: mint.txid,
    type: "MINT",
    ciphertextHex: BUYER_CIPHERTEXT_HEX,
    sourceData: { role: "buyer" },
    txIndex: 0,
  });
  // Phase one credits a MINT as an entitlement: it adds no note-tree leaf, and the wallet reads it from `mints`.
  assert.deepEqual(reference.record.leaves, []);
  assert.deepEqual(reference.record.newCommitments, []);
  assert.deepEqual(
    reference.record.mints.map((entry) => entry.txid),
    [mint.txid],
  );
  assert.deepEqual(
    reference.scan.pendingEntitlements.map((entry) => [entry.txid, entry.mintKeyIndex]),
    [[mint.txid, 0]],
  );
});

for (const [order, at] of [
  ["before", 0],
  ["after", 1],
]) {
  test(`a phase-one TRANSFER ${order} the MINT naming its buyer note, other ciphertext, changes nothing`, async () => {
    const copy = transferNaming(buyerCommitment);
    assert.notEqual(copy.otherCiphertextHex, BUYER_CIPHERTEXT_HEX);
    const transactions = [mint];
    const { otherCiphertextHex, ...copyTx } = copy;
    transactions.splice(at, 0, copyTx);
    const run = await follow(transactions);
    assert.deepEqual(
      eventOf(run, copy.txid).map((event) => [event.type, event.accepted, event.reason]),
      [["TRANSFER", false, "TRANSFER: not open before phase two"]],
    );
    assert.equal(eventOf(run, mint.txid)[0].accepted, true);
    assert.equal(String(eventOf(run, mint.txid)[0].buyerNoteCommitment), buyerCommitment);
    const mintIndex = at === 0 ? 1 : 0;
    assert.deepEqual(plain(run.sources.get(buyerCommitment)), {
      ...plain(reference.sources.get(buyerCommitment)),
      txIndex: mintIndex,
    });
    // The block record and the wallet's view of the mint are the reference's.
    assert.deepEqual(run.record.leaves, []);
    assert.deepEqual(run.record.newCommitments, []);
    assert.deepEqual(run.record.mints, reference.record.mints);
    assert.deepEqual(run.record.claims, reference.record.claims);
    assert.deepEqual(run.record.nullifiers, reference.record.nullifiers);
    assert.deepEqual(run.scan.pendingEntitlements, reference.scan.pendingEntitlements);
    assert.deepEqual(run.scan.notes, []);
  });
}

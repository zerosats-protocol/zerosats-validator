import { createFormalReplayCallbacks } from "../src/formal-replay-callbacks.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { verifyMarketReplayMint, replayMarketBlocks } from "../src/market-chain-replay.mjs";
import { createMintPayloadV4 } from "../src/mint-builder.mjs";
import { createListingPayload, computeMarketPayloadHbody, decodeMarketPayload } from "../src/market-payload.mjs";
import { processListingTransaction } from "../../packages/zsat-core/src/state/market-replay-listing.mjs";
import { createMarketLedger } from "../src/market-settlement.mjs";
import { computeNoteTreeRoot } from "../src/note-tree.mjs";
import { decodeMintPayloadV4 } from "../src/mint-payload-v3.mjs";
import { verifyMintTransaction } from "../src/mint-verifier.mjs";
import { ATOMIC_PER_SHARE, MINT_TOTAL_SHARES } from "../../packages/zsat-core/src/params/consensus.mjs";
import { processMintTransaction } from "../../packages/zsat-core/src/state/market-replay-mint.mjs";
import { validateListingShareTableAtomic } from "../../packages/zsat-core/src/encoding/listing-share-table.mjs";
import { encodeBinaryValue } from "../../packages/zsat-core/src/encoding/market-payload-values.mjs";
import { encodePayloadHeader } from "../src/exp2/payload-envelope.mjs";
import mintKeys from "./fixtures/wallet-view-scan/listing-source-keys.json" with { type: "json" };
import { withSyntheticPayloadCarriers } from "./helpers/payload-carrier-fixture.mjs";
import config from "../config.json" with { type: "json" };
import { ruleVersionsFor } from "../../packages/zsat-core/src/params/rule-versions.mjs";

const RULE_VERSIONS = ruleVersionsFor("regtest");

async function listingContext() {
  const outputs = [{ sats: 330, scriptHex: `5120${"ab".repeat(32)}` }];
  const payload = createListingPayload({
    shareTableAtomic: [ATOMIC_PER_SHARE.toString()],
    sharePricesSats: [100000],
    currentPrice: 100,
    outputs,
    sellerRefundPk: "1",
    sellerRefundViewPkHex: "11".repeat(32),
    sellerRecognitionCiphertextHex: "22".repeat(176),
    noteRoot: await computeNoteTreeRoot([]),
  });
  const ledger = createMarketLedger();
  ledger.noteTreeRoot = payload.noteRoot;
  ledger.knownNoteRoots = new Set([String(payload.noteRoot)]);
  return {
    tx: { txid: "aa".repeat(32), outputs },
    payload: decodeMarketPayload(payload.payload),
    block: { height: 1 },
    txIndex: 0,
    config,
    ledger,
    nodeLedger: { ruleVersions: RULE_VERSIONS },
    events: [],
    verifyListing: async () => ({ valid: false, reason: "TEST_PROOF_REJECTED" }),
  };
}

test("audit LIST scalar must reject without invoking proof or changing ledger", async () => {
  const context = await listingContext();
  context.payload.shareTableAtomic = "1";
  context.payload.hbody = computeMarketPayloadHbody({
    type: "LIST",
    fields: context.payload,
    outputs: context.tx.outputs,
    envelope: context.payload.envelope,
  }).toString();
  const before = structuredClone(context.ledger);
  context.verifyListing = () => assert.fail("malformed LIST reached proof verifier");
  await processListingTransaction(context);
  assert.equal(context.events[0].accepted, false);
  assert.equal(context.events[0].code, "INVALID_LIST_SHARE_TABLE");
  assert.deepEqual(context.ledger, before);
});

test("audit CLI MINT preserves fractional sold supply at the cap", async () => {
  const outputs = [
    { sats: config.mint.p2a_marker_sats, scriptHex: config.mint.p2a_marker_script },
    { sats: 1000000, scriptHex: config.mint.treasury_script },
    { sats: 25000, scriptHex: config.mint.voucher_payout_script },
  ];
  const built = await createMintPayloadV4({
    requestedShares: 1,
    outputs,
    config,
    buyerSpendSecret: mintKeys.buyerSpendSecret,
  });
  const mintSoldAtomic = BigInt(MINT_TOTAL_SHARES) * ATOMIC_PER_SHARE - 50000000000n;
  const context = {
    tx: { txid: "bb".repeat(32), marketPayloadHex: built.payloadHex, outputs },
    payload: decodeMintPayloadV4(Buffer.from(built.payloadHex, "hex")),
    config,
    mintedShares: MINT_TOTAL_SHARES - 1,
    mintSoldAtomic,
  };
  const actual = await verifyMarketReplayMint(context);
  assert.equal(actual.ok, true, actual.reason);
  assert.equal(actual.allocatedAtomic, "50000000000");
  assert.equal(actual.mintSoldAtomic, "1890000000000000");
  const expected = await verifyMintTransaction({
    payload: Buffer.from(built.payloadHex, "hex"),
    outputs,
    config,
    mintedShares: context.mintedShares,
    mintSoldAtomic,
    txid: context.tx.txid,
  });
  assert.deepEqual(actual, expected);
  const formalMint = createFormalReplayCallbacks(config).verifyMint;
  assert.deepEqual(await formalMint(context), expected);
  const soldOutFormal = await formalMint({
    ...context,
    mintedShares: MINT_TOTAL_SHARES,
    mintSoldAtomic: 1890000000000000n,
  });
  assert.equal(soldOutFormal.ok, false);
  assert.equal(soldOutFormal.reason, "mint exceeds remaining supply");
  const lastAtomic = await formalMint({
    ...context,
    mintedShares: MINT_TOTAL_SHARES - 1,
    mintSoldAtomic: 1889999999999999n,
  });
  assert.equal(lastAtomic.ok, true);
  assert.equal(lastAtomic.allocatedAtomic, "1");
  const initialLedger = createMarketLedger();
  initialLedger.mintSoldAtomic = mintSoldAtomic;
  initialLedger.mintedShares = context.mintedShares;
  const options = {
    config,
    initialLedger,
    blocks: withSyntheticPayloadCarriers([{ height: 1, transactions: [{ ...context.tx, inputs: [] }] }]),
  };
  const cliReplay = await replayMarketBlocks({ ...options, verifyMint: verifyMarketReplayMint });
  const coreReplay = await replayMarketBlocks({ ...options, verifyMint: async () => expected });
  assert.equal(cliReplay.ledger.mintSoldAtomic, 1890000000000000n);
  assert.equal(cliReplay.stateRoot, coreReplay.stateRoot);
  const formalReplay = await replayMarketBlocks({ ...options, verifyMint: formalMint });
  assert.equal(formalReplay.ledger.mintSoldAtomic, 1890000000000000n);
  assert.equal(formalReplay.stateRoot, coreReplay.stateRoot);
  const soldOut = await verifyMarketReplayMint({
    ...context,
    mintedShares: MINT_TOTAL_SHARES,
    mintSoldAtomic: 1890000000000000n,
  });
  assert.equal(soldOut.ok, false);
  assert.equal(soldOut.reason, "mint exceeds remaining supply");
  const crossing = await verifyMarketReplayMint({
    ...context,
    mintedShares: 99,
    mintSoldAtomic: 89500000000000n,
  });
  assert.equal(crossing.ok, true);
  assert.equal(crossing.allocatedAtomic, "900000000000");
  assert.equal(crossing.mintSoldAtomic, "90400000000000");
  assert.equal(crossing.overpaymentSats, 906000);
});

test("audit LIST table boundaries retain canonical arrays and reject malformed values", async () => {
  for (const length of [1, 20]) {
    assert.equal(validateListingShareTableAtomic(Array(length).fill("1")), undefined);
  }
  for (const value of [[], Array(21).fill("1"), "1", null, ["01"], [1]]) {
    const context = await listingContext();
    context.payload.shareTableAtomic = value;
    const before = structuredClone(context.ledger);
    await processListingTransaction(context);
    assert.equal(context.events[0].code, "INVALID_LIST_SHARE_TABLE");
    assert.deepEqual(context.ledger, before);
  }
  const context = await listingContext();
  await processListingTransaction(context);
  assert.equal(context.events[0].reason, "TEST_PROOF_REJECTED");
});

test("audit malformed LIST bytes reject only that transaction and replay reaches the next block", async () => {
  const context = await listingContext();
  const body = { ...context.payload, shareTableAtomic: "1" };
  for (const key of ["type", "version", "envelopeHex", "envelope", "encodingVersion", "payload", "payloadHex"]) {
    delete body[key];
  }
  body.hbody = String(body.hbody);
  const malformedHex = Buffer.concat([
    Buffer.from(encodePayloadHeader("LIST")),
    Buffer.from([2]),
    Buffer.from(encodeBinaryValue(body)),
  ]).toString("hex");
  const tx = { ...context.tx, inputs: [], marketPayloadHex: malformedHex };
  const blocks = withSyntheticPayloadCarriers([
    { height: 1, transactions: [tx] },
    { height: 2, transactions: [] },
  ]);
  const options = { config: context.config, verifyListing: () => assert.fail("proof verifier called") };
  const replay = await replayMarketBlocks({ ...options, blocks });
  const baseline = await replayMarketBlocks({
    ...options,
    blocks: [
      { ...blocks[0], transactions: [{ ...blocks[0].transactions[0], marketPayloadHex: undefined }] },
      blocks[1],
    ],
  });
  assert.equal(replay.events[0].accepted, false);
  assert.match(replay.events[0].reason, /LIST.shareTableAtomic must be an array/);
  assert.deepEqual(
    replay.stateRoots.map(({ height }) => height),
    [1, 2],
  );
  assert.equal(replay.stateRoot, baseline.stateRoot);
});

test("audit MINT rejects one atomic unit above the cap before mutating any ledger field", async () => {
  for (const allocatedAtomic of ["50000000000", "50000000001", "0"]) {
    const ledger = createMarketLedger();
    ledger.mintSoldAtomic = BigInt(MINT_TOTAL_SHARES) * ATOMIC_PER_SHARE - 50000000000n;
    ledger.mintedShares = MINT_TOTAL_SHARES - 1;
    ledger.mintedAtomic = 0n;
    ledger.burnedAtomic = 0n;
    ledger.pendingClaimAtomic = 0n;
    ledger.pendingEntitlements = new Map();
    ledger.mintStartHeight = 0;
    ledger.mintCloseHeight = null;
    const before = structuredClone(ledger);
    const events = [];
    await processMintTransaction({
      tx: { txid: "cc".repeat(32), inputs: [], outputs: [] },
      payload: { type: "MINT", requestedShares: 1 },
      block: { height: 1 },
      txIndex: 0,
      config,
      ledger,
      events,
      resolved: [],
      claimAware: true,
      mintDurationBlocks: config.mint.lock_duration_blocks,
      verifyMint: async () => ({
        ok: true,
        allocatedAtomic,
        shares: 0,
        notes: { buyer: { commitment: "1", ownerPk: "2", value: allocatedAtomic, credits: 5 } },
      }),
    });
    if (allocatedAtomic === "50000000000") {
      assert.equal(events[0].accepted, true);
      assert.equal(ledger.mintSoldAtomic, 1890000000000000n);
      assert.equal(ledger.mintedShares, 2100);
      assert.equal(events[0].stage, 21);
      assert.equal(events[0].totalPriceSats, "20000");
      assert.equal(events[0].entitlementIds.length, 1);
    } else {
      assert.equal(events[0].accepted, false);
      assert.equal(events[0].code, "MINT_SUPPLY_EXCEEDED");
      assert.deepEqual(ledger, before);
    }
  }
});

test("audit LIST unreadable VK escapes without rejection or ledger mutation", async () => {
  const context = await listingContext();
  const before = structuredClone(context.ledger);
  const error = Object.assign(new Error("unreadable VK"), { code: "ERR_VERIFICATION_KEY_UNREADABLE" });
  context.verifyListing = async () => {
    throw error;
  };
  await assert.rejects(processListingTransaction(context), (caught) => caught === error);
  assert.deepEqual(context.events, []);
  assert.deepEqual(context.ledger, before);
});

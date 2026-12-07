import test from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { extractMarketBlocks } from "../src/market-chain-replay.mjs";
import { verifyMintTransactionForTesting } from "../scripts/helpers/mint-verifier-testing.mjs";
import { replayMarketBlocks as replayMarketBlocksWithoutFixture } from "../src/market-chain-replay.mjs";
import { withSyntheticPayloadCarriers } from "./helpers/payload-carrier-fixture.mjs";
import { PAYLOAD_CARRIER_INPUT_REJECTION } from "../../packages/zsat-core/src/encoding/payload-rejection.mjs";
import { replayMarketBlocksForTesting, createMarketChainStateForTesting } from "./helpers/market-replay-testing.mjs";
import { replayMarketBlocksWithTestConfiguration } from "../../packages/zsat-core/src/testing/market-replay.mjs";
import { createValidatedTestConfiguration } from "../../packages/zsat-core/src/testing/test-configuration.mjs";
import { allocateMintPayment } from "../../packages/zsat-core/src/rules/mint-pricing.mjs";
import { replayMintBlocks as replayMintBlocksWithoutFixture } from "../../packages/zsat-core/src/state/mint-replay.mjs";
import { replayMintBlocksWithTestConfiguration } from "../../packages/zsat-core/src/testing/mint-replay.mjs";
import { applyMarketBlockForTesting, rollbackMarketBlocksForTesting } from "./helpers/market-replay-testing.mjs";
import * as marketChainStateModule from "../../packages/zsat-core/src/state/market-chain-state.mjs";
import * as marketBlocksModule from "../../packages/zsat-core/src/state/market-blocks.mjs";

const formalCreateMarketChainState = marketChainStateModule.createMarketChainState;
const formalRollbackMarketBlocks = marketBlocksModule.rollbackMarketBlocks;
const formalReplayMarketBlocks = (options) =>
  replayMarketBlocksWithoutFixture({
    ...options,
    blocks: withSyntheticPayloadCarriers(options.blocks ?? []),
  });
const replayMintBlocks = (options) =>
  replayMintBlocksWithoutFixture({
    ...options,
    blocks: withSyntheticPayloadCarriers(options.blocks ?? []),
  });

import { createNodeLedger } from "../../packages/zsat-core/src/state/node-ledger.mjs";
import {
  MINT_DURATION_BLOCKS,
  MINT_STAGE_SHARES,
  MINT_TOTAL_SHARES,
  MINT_BASE_SATS_PER_SHARE,
  MINT_STAGE_UNIT_PRICES_SATS_PER_ZSAT,
  ATOMIC_PER_SHARE,
  MAX_MINT_SHARES_PER_TX,
  REFERRAL_REWARD_ATOMIC_PER_SHARE,
  BUY_RHO_DOMAIN,
  MARKET_UNDO_WINDOW_BLOCKS,
  MIN_VALID_NODES_TO_OPEN,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import {
  createMarketLedger,
  registerMarketListing,
  createRefundRecognition,
  deriveBuyerOneTimeKey,
  deriveMarketNote,
} from "../src/market-settlement.mjs";
import {
  createListingPayload,
  createBuyPayload,
  createMultiListingBuyPayload,
  createCancelPayload,
  createDigestPayload,
  decodeMarketPayload,
} from "../src/market-payload.mjs";
import {
  validateListingTerms,
  validateMarketBuyPayment,
  validateMultiListingBuyPayment,
} from "../src/market-listing-verifier.mjs";
import { computeNoteTreeRoot } from "../src/note-tree.mjs";
import { createMintPayloadV4 } from "../src/mint-builder.mjs";
import { encodePayloadHeader } from "../src/exp2/payload-envelope.mjs";
import { encodeEnvelope, ENVELOPE_TYPES } from "../src/exp2/envelope.mjs";
import { nodeSignPublicKey, signNodeDigest } from "../src/node-signatures.mjs";
import {
  decodeBinaryValue,
  encodeBinaryValue,
  encodeMarketPayload,
} from "../../packages/zsat-core/src/encoding/market-payload-codec.mjs";
import { computeHbody } from "../../packages/zsat-core/src/encoding/hbody.mjs";
import { computeMarketPayloadHbody } from "../../packages/zsat-core/src/encoding/market-payload-staking.mjs";
import { computeShareTableHash } from "../../packages/zsat-core/src/encoding/market-share-table.mjs";
import { buyerPayerScript, mintPayerScript } from "../../packages/zsat-core/src/state/market-state.mjs";
import { isZsatCarrierInput } from "../../packages/zsat-core/src/encoding/script-validation.mjs";
import { payerScriptForTransaction } from "../../packages/zsat-core/src/rules/payer-script.mjs";
import goldenVectors from "../fixtures/encoding-v1/golden-vectors.json" with { type: "json" };
import fullConfig from "../config.json" with { type: "json" };
import miniConfig from "../fixtures/m3-strict-mini-final-v21/config-mini.json" with { type: "json" };
import { expireListingsConfirmedBefore } from "../../packages/zsat-core/src/state/upgrade-enforcement.mjs";
import { replayMintBlocks as replayMintBlockFiles } from "../src/mint-replay.mjs";

const config = {
  market: {
    opening_price_fallback_unit_price: 10,
    refund_rho_domain: "6508617716810206805",
    buy_rho_domain: String(BUY_RHO_DOMAIN),
    anchor_refund_sats_per_share: 330,
  },
};
const scriptHex = "0014" + "ab".repeat(20);
const out = (sats) => ({ sats, scriptHex });
const marketFixtureSupplyAtomic = 1_000_000_000_000_000n;
const marketFixtureSupply = {
  initialMintedAtomic: marketFixtureSupplyAtomic,
  initialCirculatingAtomic: marketFixtureSupplyAtomic,
};

test("owned market chain state matches one-shot roots and preserves its initial checkpoint", async () => {
  const initialLedger = createMarketLedger();
  initialLedger.shieldedPoolAtomic = 0n;
  initialLedger.circulatingAtomic = 0n;
  const initialSnapshot = structuredClone(initialLedger);
  const blocks = Array.from({ length: 205 }, (_, index) => ({
    height: index + 1,
    transactions: [],
  }));
  const replayed = await replayMarketBlocksForTesting({
    blocks,
    config,
    initialLedger: initialSnapshot,
  });
  const chunked = [];
  let checkpoint = initialSnapshot;
  let checkpointNodeLedger = null;
  for (let offset = 0; offset < blocks.length; offset += 200) {
    const chunk = await replayMarketBlocksForTesting({
      blocks: blocks.slice(offset, offset + 200),
      config,
      initialLedger: checkpoint,
      ...(checkpointNodeLedger ? { initialNodeLedger: checkpointNodeLedger } : {}),
    });
    chunked.push(...chunk.stateRoots);
    checkpoint = chunk.ledger;
    checkpointNodeLedger = chunk.nodeLedger;
  }
  const chainState = await createMarketChainStateForTesting({
    config,
    initialLedger,
    startHeight: 1,
  });
  const roots = [];
  for (const block of blocks) {
    roots.push(await chainState.apply(block));
  }
  assert.deepEqual(
    roots.map(({ height, stateRoot }) => [height, stateRoot]),
    replayed.stateRoots.map(({ height, stateRoot }) => [height, stateRoot]),
  );
  assert.deepEqual(
    chunked.map(({ height, stateRoot }) => [height, stateRoot]),
    replayed.stateRoots.map(({ height, stateRoot }) => [height, stateRoot]),
  );
  assert.deepEqual(initialLedger, initialSnapshot);
  assert.equal(chainState.stateRoot, replayed.stateRoot);
});

test("owned market chain state rolls back and applies a fork to the replay root", async () => {
  const canonicalBlocks = Array.from({ length: 52 }, (_, index) => ({
    height: index + 1,
    transactions: [],
  }));
  const chainState = await createMarketChainStateForTesting({ config, startHeight: 1 });
  for (const block of canonicalBlocks) {
    await chainState.apply(block);
  }
  await chainState.rollbackTo(51);
  const height51 = await replayMarketBlocksForTesting({
    blocks: canonicalBlocks.slice(0, 51),
    config,
  });
  assert.equal(chainState.stateRoot, height51.stateRoot);
  await chainState.apply(canonicalBlocks[51]);
  await chainState.rollbackTo(2);
  const forkBlocks = Array.from({ length: 50 }, (_, index) => ({
    height: index + 3,
    blockHash: "ff".repeat(32),
    transactions: [],
  }));
  for (const block of forkBlocks) {
    await chainState.apply(block);
  }
  const expected = await replayMarketBlocksForTesting({
    blocks: [...canonicalBlocks.slice(0, 2), ...forkBlocks],
    config,
  });
  assert.equal(chainState.stateRoot, expected.stateRoot);
  await assert.rejects(chainState.rollbackTo(53), /rollback height/);
});

test("owned market chain state rejects rollback beyond the formal undo window", async () => {
  const chainState = await formalCreateMarketChainState({ config: fullConfig });
  const blockCount = MARKET_UNDO_WINDOW_BLOCKS * 3 + 1;
  for (let height = 0; height < blockCount; height += 1) {
    await chainState.apply({ height, transactions: [] });
  }
  assert.equal(chainState.height, blockCount - 1);
  assert.equal(chainState.ledger.__marketUndoHistory.length, MARKET_UNDO_WINDOW_BLOCKS);
  await assert.rejects(chainState.rollbackTo(-1), /retained market undo window/);
});

test("legacy JSON market payloads are rejected by the formal decoder", () => {
  const envelopeHex = Buffer.from(encodeEnvelope({ type: ENVELOPE_TYPES.LIST, assetId: 0 })).toString("hex");
  const body = Buffer.from(JSON.stringify({ type: "LIST", version: 1, envelopeHex }));
  const legacy = Buffer.concat([Buffer.from("ZSAT"), Buffer.from([ENVELOPE_TYPES.LIST, 1]), body]);

  assert.throws(() => decodeMarketPayload(legacy), {
    name: "TypeError",
    message: "unsupported payload format version",
  });
});

test("a pre-open LIST is rejected by the market opening gate", async () => {
  const seller = await createRefundRecognition({
    spendSecret: "456",
    seedHex: "44".repeat(32),
    viewKeyIndex: 1,
  });
  const listingOutputs = Array.from({ length: 8 }, () => out(330));
  const noteRoot = await computeNoteTreeRoot([]);
  const listing = createListingPayload({
    shareTableAtomic: Array(8).fill("100000000000"),
    sharePricesSats: Array(8).fill(120),
    currentPrice: 120,
    outputs: listingOutputs,
    sellerRefundPk: seller.sellerRefundPk,
    sellerRefundViewPkHex: seller.sellerRefundViewPkHex,
    sellerRecognitionCiphertextHex: seller.ciphertextHex,
    rulesVersion: 1,
    noteRoot,
  });
  const result = await formalReplayMarketBlocks({
    blocks: [
      {
        height: 1,
        transactions: [
          {
            txid: "ab".repeat(32),
            inputs: [],
            outputs: listingOutputs,
            marketPayloadHex: listing.payloadHex,
          },
        ],
      },
    ],
    config: fullConfig,
  });

  assert.equal(result.events[0].type, "LIST");
  assert.equal(result.events[0].accepted, false);
  assert.equal(result.events[0].reason, "market node threshold and warmup gate are not open");
  assert.equal(result.ledger.listings.has("ab".repeat(32)), false);
});

test("formal market replay rejects test-scale parameters", () => {
  assert.throws(
    () => formalReplayMarketBlocks({ blocks: [], config: fullConfig, testScaleParameters: {} }),
    /does not accept test scale parameters/,
  );
  assert.throws(
    () => formalReplayMarketBlocks({ blocks: [], config: fullConfig, marketUndoWindowBlocks: 100 }),
    /undo window overrides are restricted to testing replay/,
  );
});

test("formal market replay starts without compatibility switches", async () => {
  const result = await formalReplayMarketBlocks({ blocks: [], config: fullConfig });
  assert.deepEqual(result.events, []);
});

test("market replay rejects a transaction carrying an explicit CLAIM payload rejection reason", async () => {
  const replay = await replayMarketBlocksForTesting({
    blocks: [
      {
        height: 1,
        transactions: [
          {
            txid: "88".repeat(32),
            inputs: [],
            outputs: [],
            payload_rejection: "CLAIM payload must be carried in tapscript leaf",
          },
        ],
      },
    ],
    config,
  });
  assert.deepEqual(replay.events, [
    {
      type: "CLAIM",
      txid: "88".repeat(32),
      height: 1,
      txIndex: 0,
      accepted: false,
      reason: "CLAIM payload must be carried in tapscript leaf",
      carrierInputIndex: null,
    },
  ]);
});

test("invalid block height is rejected before the first transaction mutates the ledger", async () => {
  const ledger = createMarketLedger();
  ledger.rawUtxos.set(`${"61".repeat(32)}:0`, {
    sats: 1n,
    scriptHex: scriptHex,
  });
  const before = structuredClone(ledger);
  const replayConfig = structuredClone(fullConfig);
  delete replayConfig.protocol.network;
  await assert.rejects(
    formalReplayMarketBlocks({
      blocks: [
        {
          height: Number.MAX_SAFE_INTEGER + 1,
          transactions: [{ txid: "62".repeat(32), inputs: [], outputs: [] }],
        },
      ],
      config: replayConfig,
      initialLedger: ledger,
    }),
    /block height must be a safe nonnegative integer/,
  );
  assert.deepEqual(ledger, before);
});

test("below-minimum LIST and its attempted BUY leave no listing, sale, or referrer qualification", async () => {
  const replayConfig = structuredClone(fullConfig);
  const anchorScript = `5120${"91".repeat(32)}`;
  const nodeScript = `5120${"92".repeat(32)}`;
  const listingTxid = "71".repeat(32);
  const buyerPk = "987654321";
  const recognition = await createRefundRecognition({
    spendSecret: "456",
    seedHex: "44".repeat(32),
    viewKeyIndex: 1,
  });
  const outputs = [out(330)];
  const valueAtomic = "83332500000";
  const sharePricesSats = [120];
  const shareTableAtomic = [valueAtomic];
  const shareTableHash = computeShareTableHash(shareTableAtomic, sharePricesSats);
  const envelope = Buffer.from(
    encodeEnvelope({
      type: ENVELOPE_TYPES.LIST,
      version: 1,
      assetId: 0,
      memoHash: Buffer.from(shareTableHash, "hex"),
    }),
  );
  const badListRecord = {
    type: "LIST",
    version: 1,
    shareTableAtomic,
    sharePricesSats,
    unitPriceSats: [120],
    lotGrossPricesSats: [99999],
    refHeight: 0,
    burnsAtomic: ["0"],
    sellerBurnAtomic: "0",
    vPubOutAtomic: valueAtomic,
    buyerLotValuesAtomic: [valueAtomic],
    shareTableHash,
    anchorOutputIndexes: [0],
    sellerRefundPk: recognition.sellerRefundPk,
    sellerRefundViewPkHex: recognition.sellerRefundViewPkHex,
    sellerRecognitionCiphertextHex: recognition.ciphertextHex,
    rulesVersion: 1,
    noteRoot: await computeNoteTreeRoot([]),
    envelopeHex: envelope.toString("hex"),
  };
  badListRecord.hbody = computeMarketPayloadHbody({
    type: "LIST",
    fields: badListRecord,
    outputs,
    envelope,
  });
  const badListPayload = encodeMarketPayload("LIST", badListRecord, {
    compactRecord: true,
  });
  const buyOutputs = [
    out(92000),
    out(5500, nodeScript),
    out(330),
    out(5000, replayConfig.market.no_referrer_payout_script),
  ];
  const buy = createBuyPayload({
    anchors: [
      {
        listingTxid,
        lotIndex: 0,
        sellerOutputIndex: 0,
        nodeFeeOutputIndex: 1,
        anchorRefundOutputIndex: 2,
      },
    ],
    outputs: buyOutputs,
    buyerPk,
    buyerKeyIndex: "0",
    referrerPk: "0",
    noReferrerOutputIndex: 3,
    buyerPaidOutputIndexes: [0, 1, 3],
    nodeFeeOutputIndexes: [1],
    fixedNodeFeeOutputIndex: 1,
    rulesVersion: 1,
  });
  const result = await replayMarketBlocksForTesting({
    blocks: [
      {
        height: 1,
        transactions: [
          {
            txid: listingTxid,
            inputs: [],
            outputs,
            marketPayloadHex: Buffer.from(badListPayload).toString("hex"),
          },
          {
            txid: "72".repeat(32),
            inputs: [{ txid: listingTxid, vout: 0 }],
            outputs: buyOutputs,
            marketPayloadHex: buy.payloadHex,
          },
        ],
      },
    ],
    config: replayConfig,
    verifyListing: async (context) =>
      validateListingTerms({
        payload: context.payload,
        outputs: context.tx.outputs,
        config: replayConfig,
        listingHeight: context.block.height,
        allowedRefHeights: [0],
        priceAtRefHeight: () => 120,
        ruleVersion: context.ruleVersion,
      }),
  });
  const listingEvent = result.events.find((event) => event.type === "LIST");
  assert.equal(listingEvent.accepted, false);
  assert.equal(listingEvent.reason, "lot 0 is below the minimum lot price");
  assert.equal(result.ledger.listings.has(listingTxid), false);
  assert.equal(
    result.events.some((event) => event.type === "BUY" && event.accepted),
    false,
  );
  assert.equal(result.ledger.referrers.has(buyerPk), false);
});

test("BUY with a null lot price is rejected and replay continues", async () => {
  const fixture = await marketFixture();
  const listed = await replayMarketBlocksForTesting({
    ...marketFixtureSupply,
    blocks: fixture.blocks.slice(0, 1),
    config,
    verifyListing: async () => ({ valid: true }),
  });
  listed.ledger.listings.get(fixture.listingTxid).lots[0].priceSats = null;
  const result = await replayMarketBlocksForTesting({
    ...marketFixtureSupply,
    blocks: [
      {
        height: 2,
        transactions: [fixture.blocks[1].transactions[0], { txid: "24".repeat(32), inputs: [], outputs: [] }],
      },
    ],
    config,
    initialLedger: listed.ledger,
    initialNodeLedger: listed.nodeLedger,
    verifyMultiBuy: async () => ({ valid: true, buyerPaidSats: 127_830 }),
  });
  const buyEvent = result.events.find((event) => event.type === "BUY");
  assert.equal(buyEvent.accepted, false);
  assert.match(buyEvent.reason, /lot price/i);
  assert.equal(result.ledger.listings.get(fixture.listingTxid).lots[0].status, "refunded");
});

test("formal and fixture M3 replay entry points match roots under their respective parameters", async () => {
  const fixtureDirectory = resolve("fixtures/m3-strict-mini-final-v21");
  const [block] = extractMarketBlocks(
    [{ height: 0, path: resolve(fixtureDirectory, "chain-000000.bin") }],
    miniConfig.protocol.bitcoin_regtest_genesis_hash,
  );
  const blocks = [block];
  const currentMiniConfig = structuredClone(miniConfig);
  currentMiniConfig.mint.max_shares = MINT_TOTAL_SHARES;
  currentMiniConfig.mint.stage_shares = MINT_STAGE_SHARES;
  currentMiniConfig.mint.sats_per_share = Number(MINT_BASE_SATS_PER_SHARE);
  currentMiniConfig.mint.zsat_atomic_per_share = Number(ATOMIC_PER_SHARE);
  const currentMiniConfigPath = resolve(tmpdir(), `zsat-m3-replay-test-${process.pid}.json`);
  await writeFile(currentMiniConfigPath, JSON.stringify(currentMiniConfig));
  const formalReplay = await formalReplayMarketBlocks({ blocks, config: fullConfig });
  const testReplay = await replayMarketBlocksWithTestConfiguration(
    {
      blocks,
      config: currentMiniConfig,
      claimAware: true,
      verifyMint: async (context) =>
        verifyMintTransactionForTesting(
          {
            payload: Buffer.from(context.tx.zsat_payload_hex ?? context.tx.marketPayloadHex, "hex"),
            decodedPayload: context.payload,
            outputs: context.tx.outputs,
            config: currentMiniConfig,
            mintedShares: context.mintedShares,
            mintSoldAtomic: context.mintSoldAtomic,
            txid: context.tx.txid,
            referralRewardOwnerPk: context.referralRewardOwnerPk,
          },
          createValidatedTestConfiguration(currentMiniConfig),
        ),
    },
    createValidatedTestConfiguration(currentMiniConfig),
  );
  const applied = await marketBlocksModule.applyMarketBlock({ block, config: fullConfig });
  const cliReplay = spawnSync(
    process.execPath,
    [
      resolve("scripts/replay_mini_market.mjs"),
      fixtureDirectory,
      "--block-count=1",
      "--chunk-size=1",
      `--config=${currentMiniConfigPath}`,
    ],
    { encoding: "utf8" },
  );
  assert.equal(cliReplay.status, 0, cliReplay.stderr);
  const cliStateRoot = JSON.parse(cliReplay.stdout).stateRoot;
  assert.equal(formalReplay.stateRoot, applied.stateRoot);
  assert.equal(testReplay.stateRoot, cliStateRoot);
});

test("formal replay entry points reject removed historical options with named errors", async () => {
  const removedOptions = [
    "allowHistorical",
    "allowHistoricalClaimCarrier",
    "initialMintTxids",
    "ignoredMintTxids",
    "decodeHistoricalPayload",
    "decompressHistoricalProof",
    "verifyHistoricalDigestHbody",
  ];
  for (const option of removedOptions) {
    assert.throws(() => formalReplayMarketBlocks({ blocks: [], config: fullConfig, [option]: null }), {
      name: "TypeError",
      message: `${option} was removed with the historical replay paths`,
    });
  }
  for (const option of ["allowHistorical", "allowHistoricalClaimCarrier"]) {
    assert.throws(() => formalReplayMarketBlocks({ blocks: [{ height: 0, [option]: true }], config: fullConfig }), {
      name: "TypeError",
      message: `${option} was removed with the historical replay paths`,
    });
  }
  await assert.rejects(replayMintBlocks({ blocks: [], config: fullConfig, allowHistorical: true }), {
    name: "TypeError",
    message: "allowHistorical was removed with the historical replay paths",
  });
  await assert.rejects(replayMintBlockFiles({ blockFiles: [], allowHistorical: false }), {
    name: "TypeError",
    message: "allowHistorical was removed with the historical replay paths",
  });
});

test("formal rollback rejects a test-only undo window override", async () => {
  await assert.rejects(
    formalRollbackMarketBlocks({
      blocks: [],
      rollbackToHeight: -1,
      config: fullConfig,
      marketUndoWindowBlocks: 100,
    }),
    /undo window overrides are restricted to testing rollback/,
  );
});

function historicalMintV3Payload() {
  const littleEndian = (value, size) => {
    let remaining = BigInt(value);
    const bytes = Buffer.alloc(size);
    for (let index = 0; index < size; index += 1) {
      bytes[index] = Number(remaining & 255n);
      remaining >>= 8n;
    }
    return bytes;
  };
  const field = (value) => littleEndian(value, 32);
  const buyerCiphertext = Buffer.alloc(176, 0x31);
  const referralCiphertext = Buffer.alloc(176, 0x32);
  const envelope = encodeEnvelope({ type: ENVELOPE_TYPES.MINT, assetId: 0 });
  return Buffer.concat([
    encodePayloadHeader("MINT"),
    Buffer.from([3]),
    littleEndian(0, 4),
    littleEndian(1, 4),
    littleEndian(100000, 8),
    littleEndian(25000, 8),
    field(123),
    Buffer.alloc(32, 1),
    littleEndian(176, 2),
    buyerCiphertext,
    field(0),
    Buffer.alloc(32, 2),
    littleEndian(176, 2),
    referralCiphertext,
    field(789),
    envelope,
  ]).toString("hex");
}

test("market chain replay rejects old MINT v3 payloads", async () => {
  const tx = {
    txid: "77".repeat(32),
    inputs: [],
    outputs: [],
    marketPayloadHex: historicalMintV3Payload(),
  };
  const blocks = [{ height: 1, transactions: [tx] }];
  const rejected = await replayMarketBlocksForTesting({
    blocks,
    config,
    verifyMint: async () => {
      throw new Error("invalid payload must be rejected before proof verification");
    },
  });
  assert.equal(rejected.events[0].type, "MINT");
  assert.equal(rejected.events[0].accepted, false);
  assert.equal(rejected.events[0].reason, "invalid mint payload: MINT body v3 is not accepted by the formal decoder");
});

test("formal market replay rejects root benchmark and test configuration switches", () => {
  for (const option of ["rootMode", "legacyRootHasher", "testConfiguration", "crossCheckLegacyRoot"]) {
    assert.throws(
      () =>
        formalReplayMarketBlocks({
          blocks: [],
          config: fullConfig,
          [option]: option === "rootMode" ? "v1-benchmark" : {},
        }),
      new RegExp(`${option} is restricted to testing replay`),
    );
  }
});

test("MINT v3 is rejected before custom verification", async () => {
  const result = await replayMintBlocks({
    blocks: [
      {
        height: 1,
        transactions: [{ txid: "78".repeat(32), inputs: [], outputs: [], marketPayloadHex: historicalMintV3Payload() }],
      },
    ],
    config: fullConfig,
    verifyMint: async () => {
      throw new Error("strict MINT must reject before custom verification");
    },
  });
  assert.equal(result.transactions[0].accepted, false);
  assert.match(result.transactions[0].reason, /not accepted/);
});

async function marketFixture() {
  const refund = await createRefundRecognition({
    spendSecret: "456",
    seedHex: "44".repeat(32),
    viewKeyIndex: 1,
  });
  const listingOutputs = Array.from({ length: 8 }, () => out(330));
  const noteRoot = await computeNoteTreeRoot([]);
  const listing = createListingPayload({
    shareTableAtomic: Array(8).fill("100000000000"),
    sharePricesSats: Array(8).fill(120),
    currentPrice: 120,
    outputs: listingOutputs,
    sellerRefundPk: refund.sellerRefundPk,
    sellerRefundViewPkHex: refund.sellerRefundViewPkHex,
    sellerRecognitionCiphertextHex: refund.ciphertextHex,
    rulesVersion: 1,
    noteRoot,
  });
  const listingTxid = "11".repeat(32);
  const buyer = createRefundRecognition({
    spendSecret: "789",
    seedHex: "55".repeat(32),
    viewKeyIndex: 1,
  });
  const buyOutputs = [out(115000), out(330), out(6249), out(3750), out(2500), out(500000)];
  const buy = createBuyPayload({
    anchors: [
      {
        listingTxid,
        lotIndex: 0,
        sellerOutputIndex: 0,
        nodeFeeOutputIndex: 1,
        anchorRefundOutputIndex: 2,
      },
    ],
    outputs: buyOutputs,
    buyerPk: (await buyer).sellerRefundPk,
    buyerKeyIndex: "0",
    referrerPk: "123",
    referrerScriptHex: scriptHex,
    buyerPaidOutputIndexes: [0],
    nodeFeeOutputIndexes: [1],
    fixedNodeFeeOutputIndex: 1,
    rulesVersion: 1,
  });
  return {
    listingTxid,
    listing,
    listingOutputs,
    buy,
    buyOutputs,
    blocks: [
      {
        height: 1,
        blockHash: "a".repeat(64),
        transactions: [
          {
            txid: listingTxid,
            inputs: [],
            outputs: listingOutputs,
            marketPayloadHex: listing.payloadHex,
          },
        ],
      },
      {
        height: 2,
        blockHash: "b".repeat(64),
        transactions: [
          {
            txid: "22".repeat(32),
            inputs: [{ txid: listingTxid, vout: 0 }],
            outputs: buyOutputs,
            marketPayloadHex: buy.payloadHex,
          },
        ],
      },
    ],
  };
}

test("raw market replay refunds invalid confirmed BUY, records BTC loss, and is deterministic", async () => {
  const f = await marketFixture();
  const verifyMultiBuy = async () => ({
    valid: false,
    reason: "referrer output short by one satoshi",
    buyerPaidSats: 127_829,
  });
  const verifyListing = async () => ({ valid: true });
  const first = await replayMarketBlocksForTesting({
    ...marketFixtureSupply,
    blocks: f.blocks,
    config,
    verifyMultiBuy,
    verifyListing,
  });
  const second = await replayMarketBlocksForTesting({
    ...marketFixtureSupply,
    blocks: f.blocks,
    config,
    verifyMultiBuy,
    verifyListing,
  });
  assert.equal(first.events[0].type, "LIST");
  assert.equal(first.events[1].outcome, "refunded");
  assert.equal(first.ledger.refundLedger.length, 1);
  assert.equal(first.ledger.invalidSaleLedger[0].buyerPaidSats, 127_829);
  assert.equal(first.stateRoot, second.stateRoot);
});

test("TRANSFER spending a market anchor refunds the seller and preserves supply accounting", async () => {
  const fixture = await marketFixture();
  const blocks = structuredClone(fixture.blocks);
  const transferPayload = Buffer.concat([Buffer.from(encodePayloadHeader("TRANSFER")), Buffer.from([2, 0])]);
  blocks[1].transactions = [
    {
      txid: "33".repeat(32),
      inputs: [{ txid: fixture.listingTxid, vout: 0 }],
      outputs: [out(0)],
      marketPayloadHex: transferPayload.toString("hex"),
    },
  ];
  const result = await replayMarketBlocksForTesting({
    ...marketFixtureSupply,
    blocks,
    config,
    verifyListing: async () => ({ valid: true }),
  });
  const listing = result.ledger.listings.get(fixture.listingTxid);
  assert.equal(listing.lots[0].status, "refunded");
  assert.equal(result.ledger.refundLedger[0].valueAtomic, "100000000000");
  assert.equal(result.events.find((event) => event.type === "TRANSFER").accepted, false);
  const accounted =
    BigInt(result.ledger.pendingClaimAtomic ?? 0n) +
    BigInt(result.ledger.circulatingAtomic ?? 0n) +
    BigInt(result.ledger.burnedAtomic ?? 0n) +
    BigInt(result.ledger.lockedAtomic ?? 0n);
  assert.equal(BigInt(result.ledger.mintedAtomic ?? 0n), accounted);
});

test("a rejected LIST that spends a market anchor still refunds the spent lot", async () => {
  const fixture = await marketFixture();
  const blocks = structuredClone(fixture.blocks);
  blocks[1].transactions = [
    {
      txid: "34".repeat(32),
      inputs: [{ txid: fixture.listingTxid, vout: 0 }],
      outputs: [out(0)],
      marketPayloadHex: fixture.listing.payloadHex,
    },
  ];
  const result = await replayMarketBlocksForTesting({
    ...marketFixtureSupply,
    blocks,
    config,
    verifyListing: async () => ({ valid: true }),
  });
  assert.equal(result.events.find((event) => event.type === "LIST" && event.height === 2).accepted, false);
  assert.equal(result.events.find((event) => event.height === 2 && event.outcome === "refunded").outcome, "refunded");
  assert.equal(result.ledger.listings.get(fixture.listingTxid).lots[0].status, "refunded");
  assert.equal(result.ledger.refundLedger.length, 1);
});

test("missing prevout value is a chain sync error and never defaults to zero sats", async () => {
  const blocks = [
    {
      height: 1,
      transactions: [
        {
          txid: "ef".repeat(32),
          inputs: [{ txid: "fe".repeat(32), vout: 0 }],
          outputs: [out(1)],
        },
      ],
    },
  ];
  await assert.rejects(
    replayMarketBlocksForTesting({ blocks, config }),
    /CHAIN_SYNC_ERROR: prevout .* is unavailable; replay cannot advance without input value/,
  );
});

test("formal payer resolution rejects witness carriers", () => {
  const directP2tr = `5120${"ab".repeat(32)}`;
  const originScript = `0014${"cd".repeat(20)}`;
  const directInput = {
    txid: "01".repeat(32),
    vout: 0,
    witness: ["11".repeat(64)],
  };
  const directResolved = [
    {
      input: directInput,
      prevout: { scriptHex: directP2tr, originScriptHex: originScript },
    },
  ];

  assert.equal(isZsatCarrierInput(directInput, { scriptHex: `5120${"11".repeat(32)}` }), false);
  assert.equal(buyerPayerScript({ inputs: [directInput] }, directResolved, []), directP2tr);
  assert.equal(mintPayerScript(directResolved), directP2tr);

  const carrierScript = `75 20${"22".repeat(32)}ac`.replaceAll(" ", "");
  const carrierPayload = Buffer.from("ZSAT protocol payload");
  const encodedPayload = Buffer.alloc(4 + carrierPayload.length);
  encodedPayload.writeUInt32LE(carrierPayload.length, 0);
  carrierPayload.copy(encodedPayload, 4);
  const commitInput = {
    txid: "02".repeat(32),
    vout: 0,
    witness: ["33".repeat(64), encodedPayload.toString("hex"), carrierScript, "c0" + "44".repeat(32)],
  };
  const commitResolved = [
    {
      input: commitInput,
      prevout: { scriptHex: directP2tr, originScriptHex: originScript },
    },
  ];
  assert.equal(isZsatCarrierInput(commitInput, { scriptHex: `5120${"11".repeat(32)}` }), false);
  assert.equal(buyerPayerScript({ inputs: [commitInput] }, commitResolved, []), directP2tr);
  assert.equal(mintPayerScript(commitResolved), directP2tr);
  for (const payload of [
    Buffer.from("ZSAT MINT witness payload"),
    Buffer.from("ZSAT LIST witness payload"),
    Buffer.from("ZSAT BUY witness payload"),
  ]) {
    const witnessEncodedPayload = Buffer.alloc(4 + payload.length);
    witnessEncodedPayload.writeUInt32LE(payload.length, 0);
    payload.copy(witnessEncodedPayload, 4);
    const witnessCarrierInput = {
      ...commitInput,
      witness: ["33".repeat(64), witnessEncodedPayload.toString("hex"), carrierScript, "c0" + "44".repeat(32)],
    };
    assert.equal(isZsatCarrierInput(witnessCarrierInput, { scriptHex: `5120${"11".repeat(32)}` }), false);
  }
  assert.equal(
    mintPayerScript([
      { input: directInput, prevout: { scriptHex: directP2tr } },
      {
        input: commitInput,
        prevout: { scriptHex: directP2tr, originScriptHex: originScript },
      },
    ]),
    directP2tr,
  );
  assert.equal(
    mintPayerScript([
      { input: directInput, prevout: { scriptHex: directP2tr } },
      { input: commitInput, prevout: { scriptHex: directP2tr, originScriptHex: originScript } },
    ]),
    directP2tr,
  );
  assert.equal(payerScriptForTransaction([directInput], [{ scriptHex: directP2tr }]), directP2tr);
  assert.equal(
    payerScriptForTransaction(
      [directInput, commitInput],
      [{ scriptHex: directP2tr }, { scriptHex: directP2tr, originScriptHex: originScript }],
      1,
    ),
    originScript,
  );
  assert.equal(
    payerScriptForTransaction(
      [directInput, commitInput],
      [{ scriptHex: directP2tr }, { scriptHex: directP2tr, originScriptHex: originScript }],
    ),
    directP2tr,
  );
  assert.equal(
    payerScriptForTransaction([directInput], [{ scriptHex: directP2tr }], null, [`${directInput.txid}:0`]),
    null,
  );
});

test("full BUY replay binds, qualifies, and checks self-referral against the resolved payer address", async () => {
  const replayConfig = structuredClone(fullConfig);
  const anchorScript = `5120${"91".repeat(32)}`;
  const noReferrerScript = replayConfig.market.no_referrer_payout_script;
  // No node is valid in this chain, so each LIST is assigned the network's no-referrer fallback script.
  const nodeScript = noReferrerScript;
  const addressHash = (scriptHex) => createHash("sha256").update(Buffer.from(scriptHex, "hex")).digest("hex");
  let caseIndex = 0;

  async function runReplay({
    mode,
    referrerScriptHex,
    eligible = true,
    grossSats = 120_000n,
    qualificationPayerBindingKey = null,
    noReferrer = false,
    applyBlockwise = false,
  }) {
    caseIndex += 1;
    const unitPriceSats = Number(grossSats < 120_000n ? 100n : grossSats / 1_000n);
    const valueAtomic = (grossSats * 100_000_000n) / BigInt(unitPriceSats);
    const listingTxid = caseIndex.toString(16).padStart(2, "0").repeat(32);
    const buyTxid = (caseIndex + 80).toString(16).padStart(2, "0").repeat(32);
    const listingRecognition = await createRefundRecognition({
      spendSecret: "456",
      seedHex: "44".repeat(32),
      viewKeyIndex: 1,
    });
    const listOutputs = [{ sats: 330, scriptHex: anchorScript }];
    const listing = createListingPayload({
      shareTableAtomic: [valueAtomic.toString()],
      sharePricesSats: [unitPriceSats],
      currentPrice: 120,
      outputs: listOutputs,
      sellerRefundPk: listingRecognition.sellerRefundPk,
      sellerRefundViewPkHex: listingRecognition.sellerRefundViewPkHex,
      sellerRecognitionCiphertextHex: listingRecognition.ciphertextHex,
      noteRoot: await computeNoteTreeRoot([]),
    });
    const sellerSats = Number((grossSats * 9200n) / 10_000n);
    const referrerSats = Number((grossSats * 500n) / 10_000n);
    const nodeSats = Number((grossSats * 300n) / 10_000n + 2_500n);
    const buyOutputs = [
      { sats: sellerSats, scriptHex: anchorScript },
      {
        sats: referrerSats,
        scriptHex: noReferrer ? noReferrerScript : referrerScriptHex,
      },
      { sats: nodeSats, scriptHex: nodeScript },
      { sats: 330, scriptHex: anchorScript },
    ];
    const buy = createBuyPayload({
      anchors: [
        {
          listingTxid,
          lotIndex: 0,
          sellerOutputIndex: 0,
          nodeFeeOutputIndex: 2,
          anchorRefundOutputIndex: 3,
        },
      ],
      outputs: buyOutputs,
      buyerPk: "2345",
      buyerKeyIndex: "1",
      referrerPk: noReferrer ? "0" : "123",
      ...(noReferrer ? { noReferrerOutputIndex: 1 } : { referrerScriptHex, referrerOutputIndex: 1 }),
      buyerPaidOutputIndexes: [0, 1, 2],
      nodeFeeOutputIndexes: [2],
      fixedNodeFeeOutputIndex: 2,
      rulesVersion: 1,
    });

    const payerAddressScript = mode === "direct" ? `5120${"a1".repeat(32)}` : `0014${"b2".repeat(20)}`;
    const directInputOrigin = `0014${"c3".repeat(20)}`;
    const carrierScript = `5120${"d4".repeat(32)}`;
    let payerInput;
    if (mode === "direct") {
      payerInput = {
        txid: "e1".repeat(32),
        vout: 0,
        prevout: {
          sats: 200000,
          scriptHex: payerAddressScript,
          originScriptHex: directInputOrigin,
        },
        witness: ["11".repeat(64)],
      };
    } else {
      const revealedPayload = Buffer.from("ZSAT carrier commit payload");
      const carrierLeaf = Buffer.concat([
        Buffer.from([0x20]),
        Buffer.alloc(32, 0x22),
        Buffer.from([0xac, 0x00, 0x63, revealedPayload.length]),
        revealedPayload,
        Buffer.from([0x68]),
      ]);
      payerInput = {
        txid: "e2".repeat(32),
        vout: 0,
        prevout: {
          sats: 200000,
          scriptHex: carrierScript,
          originScriptHex: payerAddressScript,
        },
        witness: ["33".repeat(64), carrierLeaf.toString("hex"), `c0${"44".repeat(32)}`],
      };
    }

    const initialLedger = createMarketLedger();
    initialLedger.mintedAtomic = marketFixtureSupplyAtomic;
    initialLedger.circulatingAtomic = marketFixtureSupplyAtomic;
    initialLedger.shieldedPoolAtomic = marketFixtureSupplyAtomic;
    initialLedger.referrers.set("123", {
      payoutScriptHex: referrerScriptHex,
      eligible,
      qualification: eligible
        ? {
            type: qualificationPayerBindingKey ? "BUY" : "MINT",
            txid: listingTxid,
            grossSats: 100000,
            payerBindingKey: qualificationPayerBindingKey,
          }
        : null,
    });
    if (noReferrer) initialLedger.referralBindings.set(addressHash(payerAddressScript), "123");
    const blocks = [
      {
        height: 1,
        transactions: [
          {
            txid: listingTxid,
            inputs: [],
            outputs: listOutputs,
            marketPayloadHex: listing.payloadHex,
          },
        ],
      },
      {
        height: 2,
        transactions: [
          {
            txid: buyTxid,
            inputs: [{ txid: listingTxid, vout: 0 }, payerInput],
            outputs: buyOutputs,
            marketPayloadHex: buy.payloadHex,
          },
        ],
      },
    ];
    const verifyMultiBuy = (context) =>
      validateMultiListingBuyPayment({
        payload: context.payload,
        tx: context.tx,
        listings: context.listings,
        config: replayConfig,
        referralContext: context.referralContext,
        grossSats: context.grossSats,
      });
    let replay;
    if (applyBlockwise) {
      const listed = await applyMarketBlockForTesting({
        block: blocks[0],
        config: replayConfig,
        initialLedger,
        verifyListing: async () => ({ valid: true }),
      });
      replay = await applyMarketBlockForTesting({
        block: blocks[1],
        config: replayConfig,
        initialLedger: listed.ledger,
        initialNodeLedger: listed.nodeLedger,
        verifyMultiBuy,
      });
    } else {
      replay = await replayMarketBlocksForTesting({
        blocks,
        config: replayConfig,
        initialLedger,
        verifyListing: async () => ({ valid: true }),
        verifyMultiBuy,
      });
    }
    const event = replay.events.find((item) => item.type === "BUY");
    return {
      event,
      replay,
      payerAddressScript,
      directInputOrigin,
      carrierScript,
    };
  }

  const directRecipient = `0014${"f1".repeat(20)}`;
  const direct = await runReplay({
    mode: "direct",
    referrerScriptHex: directRecipient,
  });
  assert.equal(direct.event.accepted, true, "qualified referrer is paid in direct-P2TR replay");
  assert.equal(direct.replay.ledger.referrers.get("2345").qualification.type, "BUY");
  assert.equal(
    direct.replay.ledger.referrers.get("2345").qualification.payerBindingKey,
    addressHash(direct.payerAddressScript),
    "BUY qualification records the payer binding used by MINT SELF checks",
  );
  assert.equal(
    direct.replay.ledger.referralBindings.get(addressHash(direct.payerAddressScript)),
    "123",
    "direct BUY binding uses its own P2TR scriptPubKey",
  );
  assert.equal(direct.replay.ledger.referralBindings.has(addressHash(direct.directInputOrigin)), false);

  const directSelf = await runReplay({
    mode: "direct",
    referrerScriptHex: `5120${"a1".repeat(32)}`,
  });
  assert.equal(directSelf.event.accepted, false);
  assert.equal(directSelf.event.reason, "BUY self-referral is not allowed");

  const buyerAddressSelf = await runReplay({
    mode: "direct",
    referrerScriptHex: directRecipient,
    qualificationPayerBindingKey: addressHash("5120" + "a1".repeat(32)),
  });
  assert.equal(buyerAddressSelf.event.accepted, false);
  assert.equal(buyerAddressSelf.event.reason, "BUY self-referral is not allowed");

  const directOriginRecipient = await runReplay({
    mode: "direct",
    referrerScriptHex: direct.directInputOrigin,
  });
  assert.equal(directOriginRecipient.event.accepted, true, "non-carrier originScriptHex is not the payer address");
  assert.equal(
    directOriginRecipient.replay.ledger.referralBindings.get(addressHash(directOriginRecipient.payerAddressScript)),
    "123",
  );

  const directUnqualified = await runReplay({
    mode: "direct",
    referrerScriptHex: directRecipient,
    eligible: false,
  });
  assert.equal(directUnqualified.event.accepted, false);
  assert.equal(directUnqualified.event.reason, "BUY referral code is unknown or unqualified");

  const commitRecipient = `0014${"f2".repeat(20)}`;
  const commit = await runReplay({
    mode: "commit",
    referrerScriptHex: commitRecipient,
  });
  assert.equal(commit.event.accepted, true, "qualified referrer is paid in commit-reveal replay");
  assert.equal(
    commit.replay.ledger.referralBindings.get(addressHash(commit.payerAddressScript)),
    "123",
    "commit-reveal binding uses the commit input's origin address",
  );
  assert.equal(commit.replay.ledger.referralBindings.has(addressHash(commit.carrierScript)), false);

  const commitSelf = await runReplay({
    mode: "commit",
    referrerScriptHex: `0014${"b2".repeat(20)}`,
  });
  assert.equal(commitSelf.event.accepted, false);
  assert.equal(commitSelf.event.reason, "BUY self-referral is not allowed");

  const carrierRecipient = await runReplay({
    mode: "commit",
    referrerScriptHex: `5120${"d4".repeat(32)}`,
  });
  assert.equal(carrierRecipient.event.accepted, true, "carrier UTXO script is not confused with its origin address");
  assert.equal(
    carrierRecipient.replay.ledger.referralBindings.get(addressHash(carrierRecipient.payerAddressScript)),
    "123",
  );

  const commitUnqualified = await runReplay({
    mode: "commit",
    referrerScriptHex: commitRecipient,
    eligible: false,
  });
  assert.equal(commitUnqualified.event.accepted, false);
  assert.equal(commitUnqualified.event.reason, "BUY referral code is unknown or unqualified");

  const atThreshold = await runReplay({
    mode: "direct",
    referrerScriptHex: directRecipient,
    grossSats: 100_000n,
  });
  assert.equal(atThreshold.event.accepted, true, "100,000-sat BUY settles");
  assert.equal(atThreshold.replay.ledger.referrers.get("2345").qualification.grossSats, "100000");
});

test("LIST accepts a still-known note root after an earlier TRANSFER in the same block", async () => {
  const fixture = await marketFixture();
  const transferVector = goldenVectors.find((vector) => vector.type === "TRANSFER").input;
  const root = await computeNoteTreeRoot([]);
  const transferOutputs = [out(1)];
  const noteCiphertext = Buffer.concat(
    transferVector.ciphertextsHex.map((ciphertext) => Buffer.from(ciphertext, "hex")),
  );
  const hbody = computeHbody({
    outputs: transferOutputs.map((output) => ({
      valueSats: output.sats,
      script: Buffer.from(output.scriptHex, "hex"),
    })),
    envelope: Buffer.from(transferVector.envelopeHex, "hex"),
    noteCiphertext,
  });
  const transferPayload = encodeMarketPayload("TRANSFER", {
    ...transferVector,
    proof: Uint8Array.from(Buffer.from(transferVector.proof, "hex")),
    root,
    hbody: hbody.toString(),
  });
  const blocks = structuredClone(fixture.blocks);
  const listingTx = blocks[0].transactions[0];
  blocks[0].transactions = [
    {
      txid: "dd".repeat(32),
      inputs: [],
      outputs: transferOutputs,
      marketPayloadHex: transferPayload.toString("hex"),
    },
    listingTx,
  ];
  const result = await replayMarketBlocksForTesting({
    ...marketFixtureSupply,
    blocks,
    config,
    verifyTransfer: async () => ({
      valid: true,
      root,
      nullifiers: ["101"],
      outputCommitments: ["102"],
    }),
    verifyListing: async () => ({ valid: true, nullifiers: ["103"] }),
  });
  assert.equal(result.events.find((event) => event.type === "TRANSFER").accepted, true);
  const listingEvent = result.events.find((event) => event.type === "LIST");
  assert.equal(listingEvent.accepted, true);
  assert.deepEqual(listingEvent.nullifiers, ["103"]);
  assert.equal(result.ledger.listings.has(fixture.listingTxid), true);
});

test("incremental DIGEST replay looks up prior computed roots and matches full replay", async () => {
  const stakeTxid = "a4".repeat(32);
  const secret = "02".padStart(64, "0");
  const nodeLedger = {
    stakes: new Map([
      [
        stakeTxid,
        {
          stakeTxid,
          stakeAtomic: "10000000000000",
          nodePayoutScriptHex: scriptHex,
          nodeSignPk: nodeSignPublicKey(secret),
          stakedAtHeight: 0,
          unstakeRequestedHeight: null,
          unstakeCompleted: false,
          digests: [],
        },
      ],
    ]),
    digests: [],
    digestConsensusByHeight: [],
    deviantStakeTxids: [],
    firstDigestDivergence: null,
    upgradeVoting: { proposals: [], latestSignals: [], failureCooldowns: [] },
    upgradeRequired: null,
    upgradeStatus: "CURRENT",
    marketOpenedAtHeight: null,
    marketCandidateSinceHeight: null,
    params: {
      digestIntervalBlocks: 144,
      unstakeDelayBlocks: 2016,
      minimumNodes: 20,
      marketWarmupBlocks: 144,
    },
  };
  const blocks = [
    { height: 1, block_hash: "e1".repeat(32), transactions: [] },
    {
      height: 2,
      transactions: [
        (() => {
          const fields = {
            stakeTxid,
            height: 1,
            blockHash: "e1".repeat(32),
            running_version: 1,
            signal: { V: 0, H: 0, rule_hash: "00".repeat(32) },
            stateRoot: "66".repeat(32),
          };
          return {
            txid: "a5".repeat(32),
            inputs: [],
            outputs: [],
            marketPayloadHex: createDigestPayload({
              ...fields,
              sig: signNodeDigest(fields, secret),
              outputs: [],
            }).payloadHex,
          };
        })(),
      ],
    },
  ];
  const full = await replayMarketBlocksForTesting({
    blocks,
    config,
    initialNodeLedger: nodeLedger,
  });
  const first = await applyMarketBlockForTesting({
    block: blocks[0],
    config,
    initialNodeLedger: nodeLedger,
  });
  const incremental = await applyMarketBlockForTesting({
    block: blocks[1],
    config,
    initialLedger: first.ledger,
    initialNodeLedger: first.nodeLedger,
  });
  assert.deepEqual(incremental.nodeLedger.firstDigestDivergence, full.nodeLedger.firstDigestDivergence);
  assert.equal(full.nodeLedger.firstDigestDivergence.computedRoot, full.stateRoots[0].stateRoot);
  assert.equal(incremental.stateRoot, full.stateRoot);
});

test("raw market replay accepts legal BUY and will not refund a sold lot", async () => {
  const f = await marketFixture();
  const result = await replayMarketBlocksForTesting({
    ...marketFixtureSupply,
    blocks: f.blocks,
    config,
    verifyListing: async () => ({ valid: true }),
    verifyMultiBuy: async () => ({
      valid: true,
      buyerPaidSats: 127_830,
      grossSats: "1",
    }),
  });
  assert.equal(result.events[1].outcome, "sold");
  assert.equal(result.ledger.refundLedger.length, 0);
  assert.equal(result.ledger.noteCommitments.length, 1);
  const qualification = [...result.ledger.referrers.values()].find(
    (referrer) => referrer.qualification?.txid === "22".repeat(32),
  )?.qualification;
  assert.equal(qualification.grossSats, "120000");
});

// Consensus has no listing cooldown: a lot exists from its LIST's position in the block, so a later transaction of
// the same block may buy or cancel it. Bitcoin orders a child after its parent; the replay follows block order.
async function sameBlockReplay(order) {
  const f = await marketFixture();
  const [listTx] = f.blocks[0].transactions;
  const [buyTx] = f.blocks[1].transactions;
  const cancelOutputs = [out(1)];
  const cancelTx = {
    txid: "33".repeat(32),
    inputs: [{ txid: f.listingTxid, vout: 0 }],
    outputs: cancelOutputs,
    marketPayloadHex: createCancelPayload({ listingTxid: f.listingTxid, lotIndexes: [0], outputs: cancelOutputs })
      .payloadHex,
  };
  const byName = { LIST: listTx, BUY: buyTx, CANCEL: cancelTx };
  const result = await replayMarketBlocksForTesting({
    ...marketFixtureSupply,
    blocks: [{ height: 1, blockHash: "a".repeat(64), transactions: order.map((name) => byName[name]) }],
    config,
    verifyListing: async () => ({ valid: true }),
    verifyMultiBuy: async () => ({ valid: true, buyerPaidSats: 127_830, grossSats: "1" }),
  });
  return { result, lot: result.ledger.listings.get(f.listingTxid)?.lots[0] ?? null };
}

const sameBlockEvents = (result) =>
  result.events.map(({ type, txIndex, accepted, outcome }) => ({ type, txIndex, accepted, outcome }));

test("a BUY in the same block as its LIST, after it, buys the lot", async () => {
  const { result, lot } = await sameBlockReplay(["LIST", "BUY"]);
  assert.deepEqual(sameBlockEvents(result), [
    { type: "LIST", txIndex: 0, accepted: true, outcome: undefined },
    { type: "BUY", txIndex: 1, accepted: true, outcome: "sold" },
  ]);
  assert.equal(lot.status, "sold");
  assert.equal(lot.confirmedHeight, 1);
  assert.equal(lot.confirmedTxIndex, 0);
  assert.equal(lot.spendingTxid, "22".repeat(32));
  assert.equal(result.ledger.noteCommitments.length, 1);
  assert.equal(result.ledger.refundLedger.length, 0);
});

test("a CANCEL in the same block as its LIST, after it, refunds the lot", async () => {
  const { result, lot } = await sameBlockReplay(["LIST", "CANCEL"]);
  assert.deepEqual(sameBlockEvents(result), [
    { type: "LIST", txIndex: 0, accepted: true, outcome: undefined },
    { type: "CANCEL", txIndex: 1, accepted: true, outcome: "refunded" },
  ]);
  assert.equal(lot.status, "refunded");
  assert.equal(lot.spendingTxid, "33".repeat(32));
  assert.equal(result.ledger.refundLedger.length, 1);
});

test("a BUY or CANCEL placed before its LIST in one block stops replay: its anchor does not exist yet", async () => {
  // Bitcoin refuses a block that spends an output created later in it, so such a block never reaches a node.
  for (const order of [
    ["BUY", "LIST"],
    ["CANCEL", "LIST"],
  ]) {
    const missingAnchor = `${"11".repeat(32)}:0`;
    await assert.rejects(sameBlockReplay(order), {
      message: `CHAIN_SYNC_ERROR: prevout ${missingAnchor} is unavailable; replay cannot advance without input value`,
    });
  }
});

test("a BUY whose carrier input spends a segwit v2 output does not buy the lot it spends", async () => {
  const f = await marketFixture();
  const [listBlock, buyBlock] = withSyntheticPayloadCarriers(f.blocks);
  const buyTx = buyBlock.transactions[0];
  const forgedInputs = buyTx.inputs.map((input, index) =>
    index === buyTx.carrierInputIndex
      ? { ...input, prevout: { ...input.prevout, scriptHex: `5220${"11".repeat(32)}` } }
      : input,
  );
  const result = await replayMarketBlocksForTesting({
    ...marketFixtureSupply,
    blocks: [listBlock, { ...buyBlock, transactions: [{ ...buyTx, inputs: forgedInputs }] }],
    config,
    verifyListing: async () => ({ valid: true }),
    verifyMultiBuy: async () => ({ valid: true, buyerPaidSats: 127_830, grossSats: "1" }),
  });
  const buyEvent = result.events.find((event) => event.txid === buyTx.txid && event.type === "BUY");
  assert.deepEqual(
    { accepted: buyEvent.accepted, reason: buyEvent.reason, carrierInputIndex: buyEvent.carrierInputIndex },
    { accepted: false, reason: PAYLOAD_CARRIER_INPUT_REJECTION, carrierInputIndex: buyTx.carrierInputIndex },
  );
  const lot = result.ledger.listings.get(f.listingTxid).lots[0];
  assert.notEqual(lot.status, "sold");
  assert.equal(result.ledger.noteCommitments.length, 1);
});

test("formal LIST carrying nodePayoutScriptHex is rejected", async () => {
  const fixture = await marketFixture();
  const body = decodeBinaryValue(Buffer.from(fixture.listing.payloadHex, "hex"), { i: 9 });
  const payloadWithNode = Buffer.concat([
    Buffer.from(encodePayloadHeader("LIST")),
    Buffer.from([2]),
    Buffer.from(encodeBinaryValue({ ...body, nodePayoutScriptHex: scriptHex })),
  ]);
  const blocks = structuredClone(fixture.blocks.slice(0, 1));
  blocks[0].transactions[0].marketPayloadHex = payloadWithNode.toString("hex");
  const result = await formalReplayMarketBlocks({
    blocks,
    config: fullConfig,
    verifyListing: async () => ({ valid: true }),
  });
  const listingEvent = result.events.find((event) => event.type === "LIST");
  assert.equal(listingEvent.accepted, false);
  assert.equal(
    listingEvent.reason,
    "invalid ZSAT payload: LIST must not carry nodePayoutScriptHex; the market node is assigned when the LIST confirms",
  );
  assert.equal(result.ledger.listings.size, 0);
});

test("BUY remains valid when its listing node becomes DEVIANT earlier in the same block", async () => {
  const payoutScriptHex = `5120${"91".repeat(32)}`;
  const f = await marketFixture();
  const secrets = ["01", "02", "03"].map((byte) => byte.padStart(64, "0"));
  const stakeTxids = ["a1", "a2", "a3"].map((byte) => byte.repeat(32));
  const nodeLedger = {
    stakes: new Map(
      stakeTxids.map((stakeTxid, index) => [
        stakeTxid,
        {
          stakeTxid,
          stakeAtomic: "100000000000",
          nodePayoutScriptHex:
            index === 0
              ? payoutScriptHex
              : `5120${String(index + 0x91)
                  .padStart(2, "0")
                  .repeat(32)}`,
          nodeSignPk: nodeSignPublicKey(secrets[index]),
          stakedAtHeight: 0,
          unstakeRequestedHeight: null,
          unstakeCompleted: false,
          digests: [],
        },
      ]),
    ),
    digests: [],
    digestConsensusByHeight: [],
    deviantStakeTxids: [],
    firstDigestDivergence: null,
    upgradeVoting: { proposals: [], latestSignals: [], failureCooldowns: [] },
    upgradeRequired: null,
    upgradeStatus: "CURRENT",
    marketOpenedAtHeight: 0,
    marketCandidateSinceHeight: 0,
    params: {
      digestIntervalBlocks: 144,
      minimumNodes: 3,
      marketWarmupBlocks: 0,
    },
  };
  const baseline = await replayMarketBlocksForTesting({
    ...marketFixtureSupply,
    blocks: f.blocks,
    config: { ...config, nodes: {} },
    initialNodeLedger: nodeLedger,
    verifyListing: async () => ({ valid: true }),
    verifyMultiBuy: async () => ({ valid: true, buyerPaidSats: 127_830 }),
  });
  const localRoot = baseline.nodeLedger.computedStateRootHistory.find((row) => row.height === 1)?.stateRoot;
  assert.ok(localRoot, "baseline replay must produce the local state root for digest height 1");
  const blockOneHash = f.blocks[0].blockHash;
  const digests = stakeTxids.map((stakeTxid, index) => {
    const fields = {
      stakeTxid,
      height: 1,
      blockHash: blockOneHash,
      running_version: 1,
      signal: { V: 0, H: 0, rule_hash: "00".repeat(32) },
      stateRoot: index === 0 ? localRoot : "bb".repeat(32),
    };
    const digest = createDigestPayload({
      ...fields,
      sig: signNodeDigest(fields, secrets[index]),
      outputs: [],
    });
    return {
      txid: `b${index + 1}`.repeat(32),
      inputs: [],
      outputs: [],
      marketPayloadHex: digest.payloadHex,
    };
  });
  const blocks = structuredClone(f.blocks);
  blocks[1].transactions = [...digests, ...blocks[1].transactions];

  const result = await replayMarketBlocksForTesting({
    ...marketFixtureSupply,
    blocks,
    config: { ...config, nodes: {} },
    initialNodeLedger: nodeLedger,
    verifyListing: async () => ({ valid: true }),
    verifyMultiBuy: async () => ({ valid: true, buyerPaidSats: 127_830 }),
  });

  assert.deepEqual(result.nodeLedger.deviantStakeTxids, [stakeTxids[1], stakeTxids[2]]);
  const buyEvent = result.events.find((event) => event.txid === "22".repeat(32));
  assert.equal(buyEvent.accepted, true);
  assert.equal(buyEvent.outcome, "sold");
  assert.equal(result.ledger.refundLedger.length, 0);
  assert.equal(result.ledger.noteCommitments.length, 1);
});

test("single-lot S3 BUY derives its note from listing txid and lot index", async () => {
  const f = await marketFixture();
  const seedHex = "46".repeat(32),
    buyerKeyIndex = 91;
  const buyer = await deriveBuyerOneTimeKey({
    seedHex,
    keyIndex: buyerKeyIndex,
  });
  const outputs = [out(115000), out(12500), out(330), out(240)];
  const payload = createBuyPayload({
    anchors: [
      {
        listingTxid: f.listingTxid,
        lotIndex: 0,
        sellerOutputIndex: 0,
        nodeFeeOutputIndex: 1,
        anchorRefundOutputIndex: 2,
      },
    ],
    outputs,
    buyerPk: buyer.buyerPk,
    buyerKeyIndex,
    referrerPk: "0",
    buyerPaidOutputIndexes: [0],
    nodeFeeOutputIndexes: [1],
    fixedNodeFeeOutputIndex: 1,
  });
  const blocks = structuredClone(f.blocks);
  blocks[1].transactions[0].outputs = outputs;
  blocks[1].transactions[0].marketPayloadHex = payload.payloadHex;
  const result = await replayMarketBlocksForTesting({
    ...marketFixtureSupply,
    blocks,
    config,
    verifyListing: async () => ({ valid: true }),
    verifyMultiBuy: async () => ({ valid: true, buyerPaidSats: 127500 }),
  });
  const expected = await deriveMarketNote({
    txid: blocks[1].transactions[0].txid,
    listingTxid: f.listingTxid,
    lotIndex: 0,
    valueAtomic: f.listing.shareTableAtomic[0],
    ownerPk: buyer.buyerPk,
    domain: config.market.buy_rho_domain,
  });
  assert.equal(result.events[1].outcome, "sold");
  assert.equal(result.events[1].noteCommitment, expected.commitment);
});

test("raw market replay rejects LIST when no listing proof verifier is configured", async () => {
  const f = await marketFixture();
  const result = await replayMarketBlocksForTesting({
    blocks: f.blocks,
    config,
    verifyMultiBuy: async () => ({ valid: true }),
  });
  assert.equal(result.events[0].accepted, false);
  assert.match(result.events[0].reason, /listing proof verifier/);
  assert.equal(result.ledger.listings.size, 0);
});

test("raw market replay treats an anchor spend without BUY as a refund", async () => {
  const f = await marketFixture();
  const blocks = f.blocks.map((x) => ({
    ...x,
    transactions: [...x.transactions],
  }));
  blocks[1].transactions[0] = {
    txid: "33".repeat(32),
    inputs: [{ txid: f.listingTxid, vout: 1 }],
    outputs: [out(330)],
  };
  const result = await replayMarketBlocksForTesting({
    ...marketFixtureSupply,
    blocks,
    config,
    verifyListing: async () => ({ valid: true }),
  });
  assert.equal(result.events[1].cause, "SPEND_WITHOUT_VALID_BUY");
  assert.equal(result.ledger.refundLedger.length, 1);
});

test("chunked raw replay resumes the prior ledger and matches full replay root", async () => {
  const f = await marketFixture();
  const verifyListing = async () => ({ valid: true });
  const verifyMultiBuy = async () => ({ valid: true, buyerPaidSats: 127830 });
  const full = await replayMarketBlocksForTesting({
    ...marketFixtureSupply,
    blocks: f.blocks,
    config,
    verifyListing,
    verifyMultiBuy,
  });
  const first = await replayMarketBlocksForTesting({
    ...marketFixtureSupply,
    blocks: f.blocks.slice(0, 1),
    config,
    verifyListing,
    verifyMultiBuy,
  });
  const chunked = await replayMarketBlocksForTesting({
    blocks: f.blocks.slice(1),
    config,
    verifyListing,
    verifyMultiBuy,
    initialLedger: first.ledger,
  });
  assert.equal(chunked.stateRoot, full.stateRoot);
  assert.equal(chunked.state.noteTreeRoot, full.state.noteTreeRoot);
});

test("raw market replay verifies proofless MINT at its chain position and appends its note", async () => {
  const mintConfig = fullConfig;
  const outputs = [
    out(mintConfig.mint.p2a_marker_sats),
    { sats: 2_500_000, scriptHex: mintConfig.mint.treasury_script },
    {
      sats: mintConfig.mint.voucher_count_per_mint * mintConfig.mint.voucher_price_sats,
      scriptHex: mintConfig.mint.voucher_pool_script,
    },
  ];
  const built = await createMintPayloadV4({
    requestedShares: 20,
    outputs,
    config: mintConfig,
    buyerSpendSecret: "12345",
  });
  const blocks = [
    {
      height: 10,
      transactions: [
        {
          txid: "44".repeat(32),
          inputs: [],
          outputs,
          marketPayloadHex: built.payloadHex,
        },
      ],
    },
  ];
  const verified = await replayMarketBlocksForTesting({
    blocks,
    config: mintConfig,
    initialMintedShares: 16,
    verifyMint: async ({ mintedShares }) => ({
      ok: true,
      shares: 20,
      notes: { buyer: { commitment: "987654" }, referral: null },
      publicBurnAtomic: "200000000000",
    }),
  });
  assert.equal(verified.events[0].type, "MINT");
  assert.equal(verified.events[0].accepted, true);
  assert.equal(verified.events[0].mintedShares, 20);
  assert.equal(verified.state.mintedShares, 36);
  assert.deepEqual(verified.ledger.noteCommitments, ["987654"]);

  await assert.rejects(
    formalReplayMarketBlocks({
      blocks,
      config: {
        ...mintConfig,
        mint: {
          ...mintConfig.mint,
          lock_duration_blocks: MINT_DURATION_BLOCKS - 1,
        },
      },
      initialMintedShares: 16,
      claimAware: true,
      verifyMint: async () => ({
        ok: true,
        shares: 20,
        notes: { buyer: { commitment: "987654" }, referral: null },
        publicBurnAtomic: "200000000000",
      }),
    }),
    /mint\.lock_duration_blocks does not match its formal consensus parameter/,
  );

  const verifier = async () => ({
    ok: true,
    requestedShares: 20,
    shares: 20,
    noteValueAtomic: "2000000000000",
    publicBurnAtomic: "200000000000",
    notes: {
      buyer: {
        commitment: "987654",
        ownerPk: "123",
        value: "2000000000000",
        credits: 5,
      },
    },
  });
  const fullReplay = await formalReplayMarketBlocks({
    blocks,
    config: mintConfig,
    claimAware: true,
    verifyMint: verifier,
  });
  const mintEntryReplay = await replayMintBlocks({
    blocks,
    config: mintConfig,
    verifyMint: verifier,
  });
  assert.equal(mintEntryReplay.stateRoot, fullReplay.stateRoot);

  const rejected = await replayMarketBlocksForTesting({
    blocks,
    config: mintConfig,
    initialMintedShares: 16,
    verifyMint: async () => ({ ok: false, reason: "mint supply cap exceeded" }),
  });
  assert.equal(rejected.events[0].accepted, false);
  assert.equal(rejected.state.mintedShares, 16);
  assert.deepEqual(rejected.ledger.noteCommitments, []);
});

test("fixed MINT start and duration are shared by market and mint replay", async () => {
  const testConfig = structuredClone(fullConfig);
  testConfig.mint.mint_start_height = 10;
  const testConfiguration = createValidatedTestConfiguration(testConfig);
  const mintCloseHeight = 10 + testConfiguration.mint.lockDurationBlocks;
  const outputs = [
    out(testConfig.mint.p2a_marker_sats),
    { sats: 2_500_000, scriptHex: testConfig.mint.treasury_script },
    {
      sats: testConfig.mint.voucher_count_per_mint * testConfig.mint.voucher_price_sats,
      scriptHex: testConfig.mint.voucher_pool_script,
    },
  ];
  const built = await createMintPayloadV4({
    requestedShares: 1,
    outputs,
    config: testConfig,
    buyerSpendSecret: "24680",
  });
  const makeTransaction = (height, variant = 0, payloadHex = built.payloadHex) => ({
    txid: (String(height).padStart(2, "0") + String(variant).padStart(2, "0")).repeat(16),
    inputs: [],
    outputs,
    marketPayloadHex: payloadHex,
  });
  const unsupportedRulePayload = Buffer.from(built.payloadHex, "hex");
  unsupportedRulePayload.writeUInt16LE(2, 5);
  const mintBlocks = [
    {
      height: 9,
      transactions: [makeTransaction(9, 1, unsupportedRulePayload.toString("hex")), makeTransaction(9, 2)],
    },
    { height: 10, transactions: [makeTransaction(10)] },
    { height: mintCloseHeight, transactions: [makeTransaction(mintCloseHeight)] },
    { height: mintCloseHeight + 1, transactions: [makeTransaction(mintCloseHeight + 1)] },
  ];
  const verifyMint = async ({ tx }) => ({
    ok: true,
    requestedShares: 1,
    shares: 1,
    allocatedAtomic: "100000000000",
    noteValueAtomic: "100000000000",
    notes: {
      buyer: {
        commitment: tx.txid.slice(0, 8),
        ownerPk: "123",
        value: "100000000000",
        credits: 1,
      },
    },
  });
  const marketReplay = await replayMarketBlocksWithTestConfiguration(
    { blocks: withInvalidEarlyCarrier(), config: testConfig, claimAware: true, verifyMint },
    testConfiguration,
  );
  const mintReplay = await replayMintBlocksWithTestConfiguration(
    { blocks: withInvalidEarlyCarrier(), config: testConfig, verifyMint },
    testConfiguration,
  );
  const mintResults = (replay) =>
    replay.events
      .filter((event) => event.type === "MINT")
      .map(({ height, accepted, reason }) => ({ height, accepted, reason }));
  assert.deepEqual(mintResults(marketReplay), [
    { height: 9, accepted: false, reason: "mint has not started" },
    { height: 9, accepted: false, reason: "mint has not started" },
    { height: 10, accepted: true, reason: undefined },
    { height: mintCloseHeight, accepted: true, reason: undefined },
    { height: mintCloseHeight + 1, accepted: false, reason: "mint cutoff reached" },
  ]);
  assert.deepEqual(
    mintReplay.transactions.map(({ height, accepted, reason }) => ({
      height,
      accepted,
      reason: reason ?? undefined,
    })),
    mintResults(marketReplay),
  );
  assert.equal(marketReplay.ledger.mintStartHeight, 10);
  assert.equal(marketReplay.ledger.mintCloseHeight, mintCloseHeight);
  assert.equal(mintReplay.stateRoot, marketReplay.stateRoot);

  function withInvalidEarlyCarrier() {
    const blocksWithCarriers = withSyntheticPayloadCarriers(mintBlocks);
    const invalidInput = blocksWithCarriers[0].transactions[1].inputs[0];
    invalidInput.prevout.scriptHex = `0014${"aa".repeat(20)}`;
    return blocksWithCarriers;
  }

  const lateFirstMint = await replayMarketBlocksWithTestConfiguration(
    {
      blocks: withSyntheticPayloadCarriers([
        { height: 12, transactions: [makeTransaction(12)] },
        { height: mintCloseHeight, transactions: [makeTransaction(mintCloseHeight)] },
      ]),
      config: testConfig,
      claimAware: true,
      verifyMint,
    },
    testConfiguration,
  );
  assert.equal(lateFirstMint.ledger.mintStartHeight, 10);
  assert.equal(lateFirstMint.ledger.mintCloseHeight, mintCloseHeight);

  const firstPostWindowMint = await replayMarketBlocksWithTestConfiguration(
    {
      blocks: withSyntheticPayloadCarriers([
        { height: 10, transactions: [] },
        { height: mintCloseHeight + 1, transactions: [makeTransaction(mintCloseHeight + 1)] },
      ]),
      config: testConfig,
      claimAware: true,
      verifyMint,
    },
    testConfiguration,
  );
  assert.equal(firstPostWindowMint.ledger.mintedShares, 0);
  assert.equal(firstPostWindowMint.ledger.mintCloseHeight, mintCloseHeight);
  assert.equal(firstPostWindowMint.events[0].reason, "mint cutoff reached");
});

test("an early confirmed MINT commit can be spent after start without referral binding", async () => {
  const testConfig = structuredClone(fullConfig);
  testConfig.mint.mint_start_height = 10;
  const testConfiguration = createValidatedTestConfiguration(testConfig);
  const outputs = [
    out(testConfig.mint.p2a_marker_sats),
    { sats: 2_500_000, scriptHex: testConfig.mint.treasury_script },
    {
      sats: testConfig.mint.voucher_count_per_mint * testConfig.mint.voucher_price_sats,
      scriptHex: testConfig.mint.voucher_pool_script,
    },
  ];
  const built = await createMintPayloadV4({
    requestedShares: 1,
    outputs,
    config: testConfig,
    buyerSpendSecret: "24681",
    referrerSpendSecret: "76543",
    referrerViewSecret: "45".repeat(32),
  });
  const commitOutputScriptHex = `5120${"ab".repeat(32)}`;
  const reveal = {
    txid: "cd".repeat(32),
    inputs: [
      {
        txid: "ef".repeat(32),
        vout: 0,
        prevout: { sats: "2500000", scriptHex: commitOutputScriptHex },
      },
    ],
    carrierInputIndex: 0,
    outputs,
    marketPayloadHex: built.payloadHex,
  };
  const replay = await replayMarketBlocksWithTestConfiguration(
    {
      blocks: [{ height: 10, transactions: [reveal] }],
      config: testConfig,
      claimAware: true,
      verifyMint: async () => ({
        ok: true,
        requestedShares: 1,
        shares: 1,
        allocatedAtomic: "100000000000",
        noteValueAtomic: "100000000000",
        notes: {
          buyer: {
            commitment: "97531",
            ownerPk: "123",
            value: "100000000000",
            credits: 1,
          },
        },
      }),
    },
    testConfiguration,
  );
  const mintEvent = replay.events.find((event) => event.type === "MINT");
  assert.equal(mintEvent.accepted, true);
  assert.equal(mintEvent.referralIgnoredReason, "PAYER_UNRESOLVED");
  assert.equal(replay.ledger.referralBindings.size, 0);
});

test("multi-listing BUY payload binds each ordered listing anchor and its SINGLE output indexes", () => {
  const anchors = [
    {
      listingTxid: "aa".repeat(32),
      lotIndex: 0,
      sellerOutputIndex: 0,
      nodeFeeOutputIndex: 3,
      anchorRefundOutputIndex: 5,
    },
    {
      listingTxid: "bb".repeat(32),
      lotIndex: 0,
      sellerOutputIndex: 1,
      nodeFeeOutputIndex: 3,
      anchorRefundOutputIndex: 6,
    },
  ];
  const outputs = [out(115000), out(115000), out(12500), out(7500), out(2500), out(330), out(330)];
  const payload = createMultiListingBuyPayload({
    anchors,
    outputs,
    buyerPk: "123",
    buyerKeyIndex: "1",
    referrerPk: "0",
    rulesVersion: 1,
    buyerPaidOutputIndexes: [0, 1, 2, 3, 4],
    nodeFeeOutputIndexes: [3],
    fixedNodeFeeOutputIndex: 4,
  });
  const decoded = decodeMarketPayload(Buffer.from(payload.payloadHex, "hex"));
  assert.deepEqual(decoded.anchors, anchors);
  assert.equal(decoded.hbody, payload.hbody);
  const altered = structuredClone(decoded);
  altered.anchors[0].listingTxid = "cc".repeat(32);
  assert.notEqual(createMultiListingBuyPayload({ ...altered, outputs }).hbody, payload.hbody);
});

// Two single-lot listings bought together by one multi-listing BUY (lots of 120,000,000 sats each).
async function multiListingBuyScenario({ markListed = () => {}, verifyMultiBuyOverride = null } = {}) {
  const listings = [];
  for (const [id, sellerHex] of [
    ["11".repeat(32), "11"],
    ["22".repeat(32), "22"],
  ]) {
    const seller = await createRefundRecognition({
      spendSecret: id === "11".repeat(32) ? "111" : "222",
      seedHex: sellerHex.repeat(32),
      viewKeyIndex: 1,
    });
    const scriptHex = `5120${sellerHex.repeat(32)}`;
    const outputs = [{ sats: 330, scriptHex }];
    const payload = createListingPayload({
      shareTableAtomic: ["100000000000"],
      sharePricesSats: [120000],
      currentPrice: 120,
      outputs,
      sellerRefundPk: seller.sellerRefundPk,
      sellerRefundViewPkHex: seller.sellerRefundViewPkHex,
      sellerRecognitionCiphertextHex: seller.ciphertextHex,
      rulesVersion: 1,
      noteRoot: await computeNoteTreeRoot([]),
    });
    listings.push({ id, seller, scriptHex, payload, outputs });
  }
  const anchors = listings.map((listing, i) => ({
    listingTxid: listing.id,
    lotIndex: 0,
    sellerOutputIndex: i,
    nodeFeeOutputIndex: 2,
    anchorRefundOutputIndex: 3 + i,
  }));
  const outputs = [
    { sats: 110400000, scriptHex: listings[0].scriptHex },
    { sats: 110400000, scriptHex: listings[1].scriptHex },
    // No node is valid, so both LISTs carry the no-referrer fallback script as their node script.
    { sats: 7202500, scriptHex: "51209e3da9e7034f292933c7d6f69d3fb2d11a6804675fe07b348fe73359f7818b60" },
    { sats: 330, scriptHex: listings[0].scriptHex },
    { sats: 330, scriptHex: listings[1].scriptHex },
    {
      sats: 12000000,
      scriptHex: "51209e3da9e7034f292933c7d6f69d3fb2d11a6804675fe07b348fe73359f7818b60",
    },
  ];
  const buy = createMultiListingBuyPayload({
    anchors,
    outputs,
    buyerPk: "123",
    buyerKeyIndex: "2",
    noReferrerOutputIndex: 5,
    buyerPaidOutputIndexes: [0, 1, 5, 2],
    nodeFeeOutputIndexes: [2],
    fixedNodeFeeOutputIndex: 2,
  });
  const blocks = [
    {
      height: 1,
      transactions: listings.map((listing) => ({
        txid: listing.id,
        inputs: [],
        outputs: listing.outputs,
        marketPayloadHex: listing.payload.payloadHex,
      })),
    },
    {
      height: 2,
      transactions: [
        {
          txid: "33".repeat(32),
          inputs: listings.map((listing) => ({ txid: listing.id, vout: 0 })),
          outputs,
          marketPayloadHex: buy.payloadHex,
        },
      ],
    },
  ];
  const multiConfig = {
    market: {
      ...config.market,
      seller_payout_bps: 9200,
      referrer_fee_bps: 500,
      node_fee_bps: 300,
      buyer_fixed_fee_sats: 2500,
      dust_threshold_sats: 546,
      no_referrer_payout_script: "51209e3da9e7034f292933c7d6f69d3fb2d11a6804675fe07b348fe73359f7818b60",
    },
  };
  const verifyMultiBuy = async (context) =>
    validateMultiListingBuyPayment({
      payload: context.payload,
      tx: context.tx,
      listings: context.listings,
      config: multiConfig,
    });
  const listed = await replayMarketBlocksForTesting({
    ...marketFixtureSupply,
    blocks: blocks.slice(0, 1),
    config: multiConfig,
    verifyListing: async () => ({ valid: true }),
  });
  markListed(listed.ledger, listings);
  return replayMarketBlocksForTesting({
    blocks: blocks.slice(1),
    config: multiConfig,
    initialLedger: listed.ledger,
    initialNodeLedger: listed.nodeLedger,
    verifyMultiBuy: verifyMultiBuyOverride ?? verifyMultiBuy,
  });
}

test("raw replay settles a multi-listing BUY once and derives one buyer note per listing outpoint", async () => {
  const result = await multiListingBuyScenario();
  const buys = result.events.filter((event) => event.type === "BUY");
  assert.deepEqual(
    buys.map((event) => event.outcome),
    ["sold", "sold"],
  );
  assert.equal(result.ledger.noteCommitments.length, 2);
  assert.equal(new Set(result.ledger.noteCommitments).size, 2);
  assert.equal(result.ledger.referrers.get("123").qualification.grossSats, "240000000");
});

test("a multi-listing BUY that declares a lot no longer open is invalid as a whole", async () => {
  const result = await multiListingBuyScenario({
    markListed: (ledger, listings) => {
      ledger.listings.get(listings[1].id).lots[0].status = "refunded";
    },
  });
  const buys = result.events.filter((event) => event.type === "BUY");
  // Neither lot is sold: the open lot is refunded to its seller and no buyer note or qualification is created.
  assert.deepEqual(
    buys.map(({ accepted, outcome, reason }) => ({
      accepted,
      outcome,
      reason,
    })),
    [
      {
        accepted: false,
        outcome: "refunded",
        reason: "BUY declares a lot that is not open for sale",
      },
      {
        accepted: false,
        outcome: "refunded",
        reason: "BUY declares a lot that is not open for sale",
      },
    ],
  );
  assert.equal(result.ledger.referrers.has("123"), false);
});

test("a replay wiring error in BUY verification stops replay instead of rejecting the BUY", async () => {
  const { ReplayContextError } = await import("../../packages/zsat-core/src/rules/referral-grace.mjs");
  await assert.rejects(
    multiListingBuyScenario({
      verifyMultiBuyOverride: async () => {
        throw new ReplayContextError("BUY referral context is missing the inclusion block height");
      },
    }),
    {
      name: "ReplayContextError",
      message: "BUY referral context is missing the inclusion block height",
    },
  );
});

test("a rule-version table error in BUY verification stops replay instead of rejecting the BUY", async () => {
  const { ruleVersionTableError, RULE_VERSION_TABLE_ERROR_CODE } = await import(
    "../../packages/zsat-core/src/params/rule-version-table-error.mjs"
  );
  await assert.rejects(
    multiListingBuyScenario({
      verifyMultiBuyOverride: async () => {
        throw ruleVersionTableError("no minimum lot price for rule version 3");
      },
    }),
    { code: RULE_VERSION_TABLE_ERROR_CODE, message: "no minimum lot price for rule version 3" },
  );
});

test("08a synthetic chain accepts LIST, expired-anchor BUY, and CANCEL with exact pool and price", async () => {
  const poolLotValue = ATOMIC_PER_SHARE;
  const oldListingId = "a1".repeat(32);
  const newListingId = "a2".repeat(32);
  const buyTxid = "a3".repeat(32);
  const cancelTxid = "a4".repeat(32);
  const oldAnchorScript = `5120${"61".repeat(32)}`;
  const newAnchorScript = `5120${"62".repeat(32)}`;
  const seller = await createRefundRecognition({
    spendSecret: "777",
    seedHex: "77".repeat(32),
    viewKeyIndex: 1,
  });
  const initialLedger = createMarketLedger();
  const { listing: oldListing } = registerMarketListing(initialLedger, {
    listingTxid: oldListingId,
    lots: [
      {
        valueAtomic: poolLotValue.toString(),
        unitPriceSats: 120,
        priceSats: 120_000n,
        anchorScriptHex: oldAnchorScript,
        anchorOutpoint: { txid: oldListingId, vout: 0 },
      },
    ],
    sellerRefundPk: seller.sellerRefundPk,
    sellerRefundViewPkHex: seller.sellerRefundViewPkHex,
    sellerRecognitionCiphertextHex: seller.ciphertextHex,
  });
  oldListing.lots[0].confirmedHeight = 1;
  initialLedger.rawUtxos.set(`${oldListingId}:0`, {
    sats: 330n,
    scriptHex: oldAnchorScript,
  });
  initialLedger.mintedAtomic = poolLotValue * 3n;
  initialLedger.circulatingAtomic = poolLotValue * 3n;
  initialLedger.mintedShares = 90;
  initialLedger.mintSoldAtomic = 90n * ATOMIC_PER_SHARE;
  initialLedger.shieldedPoolAtomic = poolLotValue * 2n;
  initialLedger.currentPrice = 120;
  initialLedger.resetHeight = 1;
  initialLedger.priceHistory = [{ height: 1, price: 120 }];
  initialLedger.noteTreeRoot = await computeNoteTreeRoot([]);

  const listOutputs = [{ sats: 330, scriptHex: newAnchorScript }];
  const listPayload = createListingPayload({
    shareTableAtomic: [poolLotValue.toString()],
    sharePricesSats: [120_000],
    currentPrice: 120,
    outputs: listOutputs,
    sellerRefundPk: seller.sellerRefundPk,
    sellerRefundViewPkHex: seller.sellerRefundViewPkHex,
    sellerRecognitionCiphertextHex: seller.ciphertextHex,
    noteRoot: await computeNoteTreeRoot([]),
  });
  const oversizedListId = "a6".repeat(32);
  const oversizedAnchorScript = `5120${"64".repeat(32)}`;
  const oversizedListOutputs = [{ sats: 330, scriptHex: oversizedAnchorScript }];
  const oversizedListPayload = createListingPayload({
    shareTableAtomic: [(poolLotValue * 2n).toString()],
    sharePricesSats: [120_000],
    currentPrice: 120,
    outputs: oversizedListOutputs,
    sellerRefundPk: seller.sellerRefundPk,
    sellerRefundViewPkHex: seller.sellerRefundViewPkHex,
    sellerRecognitionCiphertextHex: seller.ciphertextHex,
    noteRoot: await computeNoteTreeRoot([]),
  });
  const buyOutputs = [
    { sats: 110_400, scriptHex: scriptHex },
    { sats: 6_100, scriptHex: `5120${"63".repeat(32)}` },
    { sats: 330, scriptHex: oldAnchorScript },
  ];
  const buyPayload = createBuyPayload({
    anchors: [
      {
        listingTxid: oldListingId,
        lotIndex: 0,
        sellerOutputIndex: 0,
        nodeFeeOutputIndex: 1,
        anchorRefundOutputIndex: 2,
      },
    ],
    outputs: buyOutputs,
    buyerPk: "99",
    buyerKeyIndex: "1",
    buyerPaidOutputIndexes: [0],
    nodeFeeOutputIndexes: [1],
    fixedNodeFeeOutputIndex: 1,
  });
  const cancelOutputs = [{ sats: 1, scriptHex: scriptHex }];
  const cancelPayload = createCancelPayload({
    listingTxid: newListingId,
    lotIndexes: [0],
    outputs: cancelOutputs,
  });
  const mintTxid = "a7".repeat(32);
  const mintOutputs = [
    {
      sats: fullConfig.mint.p2a_marker_sats,
      scriptHex: fullConfig.mint.p2a_marker_script,
    },
    { sats: 1_890_000, scriptHex: fullConfig.mint.treasury_script },
    { sats: 25_000, scriptHex: fullConfig.mint.voucher_payout_script },
  ];
  const mintPayload = await createMintPayloadV4({
    requestedShares: 20,
    buyerSpendSecret: "12345",
    outputs: mintOutputs,
    config: fullConfig,
  });
  const secondMintTxid = "a8".repeat(32);
  const secondMintOutputs = [
    {
      sats: fullConfig.mint.p2a_marker_sats,
      scriptHex: fullConfig.mint.p2a_marker_script,
    },
    { sats: 990_000, scriptHex: fullConfig.mint.treasury_script },
    { sats: 25_000, scriptHex: fullConfig.mint.voucher_payout_script },
  ];
  const secondMintPayload = await createMintPayloadV4({
    requestedShares: 10,
    buyerSpendSecret: "12345",
    outputs: secondMintOutputs,
    config: fullConfig,
  });
  const blocks = Array.from({ length: 40 }, (_, index) => ({
    height: index + 1,
    transactions: [],
  }));
  blocks[0].transactions.push({
    txid: newListingId,
    inputs: [],
    outputs: listOutputs,
    marketPayloadHex: listPayload.payloadHex,
  });
  blocks[2].transactions.push({
    txid: mintTxid,
    inputs: [],
    outputs: mintOutputs,
    marketPayloadHex: mintPayload.payloadHex,
  });
  blocks[2].transactions.push({
    txid: secondMintTxid,
    inputs: [],
    outputs: secondMintOutputs,
    marketPayloadHex: secondMintPayload.payloadHex,
  });
  blocks[1].transactions.push({
    txid: oversizedListId,
    inputs: [],
    outputs: oversizedListOutputs,
    marketPayloadHex: oversizedListPayload.payloadHex,
  });
  blocks[31].transactions.push({
    txid: buyTxid,
    inputs: [
      { txid: oldListingId, vout: 0 },
      {
        txid: "a5".repeat(32),
        vout: 0,
        prevout: { sats: 200_000n, scriptHex },
      },
    ],
    outputs: buyOutputs,
    marketPayloadHex: buyPayload.payloadHex,
  });
  blocks[32].transactions.push({
    txid: cancelTxid,
    inputs: [{ txid: newListingId, vout: 0 }],
    outputs: cancelOutputs,
    marketPayloadHex: cancelPayload.payloadHex,
  });
  const replayConfig = {
    ...fullConfig,
    market: {
      ...fullConfig.market,
      ...config.market,
      opening_price_fallback_unit_price: 10,
      refund_rho_domain: "6508617716810206805",
      buy_rho_domain: String(BUY_RHO_DOMAIN),
      anchor_refund_sats_per_share: 330,
    },
  };
  const initialNodeLedger = {
    stakes: new Map(),
    digests: [],
    firstDigestDivergence: null,
    marketOpenedAtHeight: 1,
    marketCandidateSinceHeight: null,
    upgradeVoting: {
      proposals: [
        {
          id: "normal:1:31:ab:1",
          channel: "normal",
          version: 1,
          activationHeight: 31,
          ruleHash: "ab".repeat(32),
          proposerStakeTxid: "00".repeat(32),
          firstSignalHeight: 1,
          windowEndHeight: 1,
          status: "LOCKED_IN",
          latestSignals: [],
          votes: [],
          requiredVotes: 1,
          closedHeight: 1,
        },
      ],
      latestSignals: [],
      failureCooldowns: [],
    },
    params: createNodeLedger(replayConfig).params,
  };
  const replayOptions = {
    config: replayConfig,
    initialLedger,
    initialNodeLedger,
    verifyListing: async () => ({
      valid: true,
      nullifiers: [],
      outputCommitments: [],
    }),
    verifyMultiBuy: async () => ({ valid: true, buyerPaidSats: 110_400 }),
    verifyMint: async ({ payload, mintSoldAtomic }) => {
      const allocation = allocateMintPayment(
        payload.paymentSats,
        BigInt(payload.requestedShares) * ATOMIC_PER_SHARE,
        mintSoldAtomic,
        replayConfig.mint,
      );
      const buyerValueAtomic = allocation.allocatedAtomic.toString();
      return {
        ok: allocation.allocatedAtomic > 0n,
        shares: Number(allocation.allocatedAtomic / ATOMIC_PER_SHARE),
        allocatedAtomic: buyerValueAtomic,
        chargedSats: allocation.chargedSats.toString(),
        mintSoldAtomic: allocation.mintSoldAtomic.toString(),
        noteValueAtomic: buyerValueAtomic,
        rewardValueAtomic: "0",
        publicBurnAtomic: "0",
        requestedShares: payload.requestedShares,
        notes: {
          buyer: {
            commitment: "777777",
            ownerPk: "123",
            value: buyerValueAtomic,
            credits: 5,
          },
          referral: null,
        },
      };
    },
  };
  const beforeActivation = await replayMarketBlocksForTesting({
    ...replayOptions,
    blocks: blocks.slice(0, 31),
  });
  // v1 software knows no upgrade above the genesis version, so the locked-in proposal expires nothing here.
  assert.equal(beforeActivation.ledger.listings.get(oldListingId).lots[0].status, "open");
  // Emulate software that implements the upgrade activating at height 31: lots confirmed before it expire (A5).
  assert.equal(expireListingsConfirmedBefore(beforeActivation.ledger, 31), 2);
  assert.equal(beforeActivation.ledger.listings.get(oldListingId).lots[0].status, "upgrade_expired");
  const afterActivation = await replayMarketBlocksForTesting({
    ...replayOptions,
    blocks: blocks.slice(31),
    initialLedger: beforeActivation.ledger,
    initialNodeLedger: beforeActivation.nodeLedger,
  });
  const replay = {
    ...afterActivation,
    events: [...beforeActivation.events, ...afterActivation.events],
  };

  const listEvent = replay.events.find((event) => event.type === "LIST");
  const rejectedListEvent = replay.events.find((event) => event.type === "LIST" && !event.accepted);
  const buyEvent = replay.events.find((event) => event.type === "BUY");
  const cancelEvent = replay.events.find((event) => event.type === "CANCEL");
  const mintEvents = replay.events.filter((event) => event.type === "MINT");
  const mintEvent = mintEvents[0];
  assert.equal(listEvent.accepted, true);
  assert.equal(mintEvent.accepted, true);
  assert.deepEqual(
    mintEvents.map((event) => [event.stage, event.totalPriceSats]),
    [
      [1, "1890000"],
      [2, "990000"],
    ],
  );
  assert.equal(
    mintEvents.reduce((sum, event) => sum + BigInt(event.totalPriceSats), 0n),
    2_880_000n,
  );
  assert.equal(replay.ledger.mintSoldAtomic, 120n * ATOMIC_PER_SHARE);
  assert.equal(replay.ledger.mintedShares, 120);
  assert.equal(rejectedListEvent.accepted, false);
  assert.equal(rejectedListEvent.reason, "LIST public output exceeds shielded pool");
  assert.equal(replay.ledger.listings.has(oversizedListId), false);
  assert.equal(buyEvent.accepted, true);
  assert.equal(buyEvent.outcome, "sold");
  assert.equal(buyEvent.valueAtomic, poolLotValue.toString());
  assert.equal(cancelEvent.accepted, true);
  assert.equal(cancelEvent.outcome, "refunded");
  assert.equal(replay.ledger.currentPrice, 120);
  assert.equal(replay.ledger.resetHeight, 1);
  assert.equal(replay.ledger.shieldedPoolAtomic, poolLotValue * 3n + 30n * ATOMIC_PER_SHARE);
  assert.equal(replay.ledger.listings.get(newListingId).lots[0].status, "refunded");
  assert.equal(replay.ledger.listings.get(oldListingId).lots[0].status, "sold");
  assert.deepEqual(
    replay.events.reduce((counts, event) => {
      if (["MINT", "LIST", "BUY", "CANCEL"].includes(event.type) && event.accepted)
        counts[event.type] = (counts[event.type] ?? 0) + 1;
      return counts;
    }, {}),
    { MINT: 2, LIST: 1, BUY: 1, CANCEL: 1 },
  );
  const rolledBackBeforeMint = await rollbackMarketBlocksForTesting({
    ...replayOptions,
    blocks,
    rollbackToHeight: 1,
    initialLedger: replay.ledger,
    initialNodeLedger: replay.nodeLedger,
  });
  assert.equal(rolledBackBeforeMint.ledger.mintSoldAtomic, 90n * ATOMIC_PER_SHARE);
  assert.equal(rolledBackBeforeMint.ledger.mintedShares, 90);
});

const e2eRoot = resolve(import.meta.dirname, "..");

test("formal CLI replay emits roots for a current-format chain", () => {
  const result = spawnSync(
    process.execPath,
    [
      "src/market-chain-replay.mjs",
      "--config",
      "config.json",
      "--block",
      "0",
      "fixtures/m3-strict-mini-final-v21/chain-000000.bin",
    ],
    { cwd: e2eRoot, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  );
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.deepEqual(
    output.stateRoots.map(({ height }) => height),
    [0],
  );
  assert.equal(output.stateRoot, output.stateRoots[0].stateRoot);
  assert.match(output.stateRoot, /^[0-9a-f]{64}$/);
});

function rawCoinbaseTransaction(txidByte, sats) {
  return {
    txid: txidByte.repeat(32),
    inputs: [{ txid: "00".repeat(32), vout: 0xffffffff, coinbase: true }],
    outputs: [out(sats)],
  };
}

test("owned market chain state undoes a block that fails partway and accepts a retry", async () => {
  const chainState = await createMarketChainStateForTesting({ config, startHeight: 1 });
  await chainState.apply({
    height: 1,
    transactions: [rawCoinbaseTransaction("11", 5_000)],
  });
  const rootBefore = chainState.stateRoot;
  const utxosBefore = [...chainState.ledger.rawUtxos.keys()].sort();
  // The third transaction spends a prevout nobody has seen, after two transactions already changed the ledger.
  const failing = {
    height: 2,
    transactions: [
      rawCoinbaseTransaction("22", 6_000),
      rawCoinbaseTransaction("33", 7_000),
      {
        txid: "44".repeat(32),
        inputs: [{ txid: "99".repeat(32), vout: 0 }],
        outputs: [out(1_000)],
      },
    ],
  };
  await assert.rejects(chainState.apply(failing), /CHAIN_SYNC_ERROR/);
  assert.equal(chainState.height, 1);
  assert.equal(chainState.stateRoot, rootBefore);
  assert.deepEqual([...chainState.ledger.rawUtxos.keys()].sort(), utxosBefore);
  const retry = { height: 2, transactions: failing.transactions.slice(0, 2) };
  await chainState.apply(retry);
  const expected = await replayMarketBlocksForTesting({
    blocks: [{ height: 1, transactions: [rawCoinbaseTransaction("11", 5_000)] }, retry],
    config,
  });
  assert.equal(chainState.stateRoot, expected.stateRoot);
});

test("owned market chain state resumes at the checkpoint tip", async () => {
  const blocks = Array.from({ length: 100 }, (_, height) => ({
    height,
    transactions: [],
  }));
  const checkpoint = await replayMarketBlocksForTesting({ blocks, config });
  const chainState = await createMarketChainStateForTesting({
    config,
    initialLedger: checkpoint.ledger,
    initialNodeLedger: checkpoint.nodeLedger,
  });
  assert.equal(chainState.height, 99);
  await assert.rejects(chainState.apply({ height: 5, transactions: [] }), /expects block 100, got 5/);
  await chainState.apply({ height: 100, transactions: [] });
  await chainState.rollbackTo(98);
  assert.equal(chainState.height, 98);
  const at98 = await replayMarketBlocksForTesting({
    blocks: blocks.slice(0, 99),
    config,
  });
  assert.equal(chainState.stateRoot, at98.stateRoot);
});

test("owned market chain state rebuilds roots for a node ledger that is not the ledger's pair", async () => {
  const blocks = Array.from({ length: 3 }, (_, height) => ({
    height,
    transactions: [],
  }));
  const first = await replayMarketBlocksForTesting({ blocks, config });
  // A node ledger that differs from first's pair in a cached sparse group (DEVIANT stakes).
  const otherNodeLedger = structuredClone(first.nodeLedger);
  otherNodeLedger.deviantStakeTxids = ["ab".repeat(32)];
  delete otherNodeLedger.deviantStakeTxidSet;
  // A fresh copy of the pair carries no derived cache, so its root is a full rebuild.
  const rebuilt = await replayMarketBlocksForTesting({
    blocks: [],
    config,
    initialLedger: structuredClone(first.ledger),
    initialNodeLedger: structuredClone(otherNodeLedger),
  });
  assert.notEqual(rebuilt.stateRoot, first.stateRoot);
  const chainState = await createMarketChainStateForTesting({
    config,
    initialLedger: first.ledger,
    initialNodeLedger: otherNodeLedger,
  });
  assert.equal(chainState.stateRoot, rebuilt.stateRoot);
});

test("owned market chain state runs concurrent calls in order", async () => {
  const chainState = await createMarketChainStateForTesting({ config });
  const block = { height: 0, transactions: [] };
  const results = await Promise.allSettled([chainState.apply(block), chainState.apply(block)]);
  assert.equal(results[0].status, "fulfilled");
  assert.equal(results[1].status, "rejected");
  assert.match(results[1].reason.message, /expects block 1, got 0/);
  const expected = await replayMarketBlocksForTesting({ blocks: [block], config });
  assert.equal(chainState.stateRoot, expected.stateRoot);
});

test("createMarketChainState refuses the testing options replayMarketBlocks refuses", async () => {
  await assert.rejects(async () => formalCreateMarketChainState({ config: fullConfig, onStateRoot: () => {} }), {
    message: "replayMarketBlocks does not expose state-root inspection hooks",
  });
  await assert.rejects(
    async () => formalCreateMarketChainState({ config: fullConfig, takeInitialStateOwnership: true }),
    {
      message: "ledger ownership is restricted to createMarketChainState",
    },
  );
  await assert.rejects(async () => formalCreateMarketChainState({ config: fullConfig, marketUndoWindowBlocks: 1 }), {
    message: "market undo window overrides are restricted to testing replay",
  });
});

test("owned market chain state requires a start height for a checkpoint without history", async () => {
  const blocks = Array.from({ length: 3 }, (_, height) => ({
    height,
    transactions: [],
  }));
  const checkpoint = await replayMarketBlocksForTesting({ blocks, config });
  const withoutHistory = structuredClone(checkpoint.ledger);
  delete withoutHistory.__marketUndoHistory;
  await assert.rejects(createMarketChainStateForTesting({ config, initialLedger: withoutHistory }), {
    message: "a checkpoint without block history requires an explicit startHeight",
  });
  await assert.rejects(
    createMarketChainStateForTesting({
      config,
      initialLedger: checkpoint.ledger,
      initialNodeLedger: checkpoint.nodeLedger,
      startHeight: 7,
    }),
    { message: "startHeight 7 disagrees with the checkpoint tip 2" },
  );
});

test("owned market chain state refuses use after a rollback fails partway", async () => {
  const chainState = await createMarketChainStateForTesting({ config });
  for (let height = 0; height < 4; height += 1) await chainState.apply({ height, transactions: [] });
  // Corrupt one undo record so restoring it throws midway through the rollback.
  const records = chainState.ledger.__marketUndoHistory;
  records[records.length - 2].ledgerFields = null;
  await assert.rejects(chainState.rollbackTo(1));
  await assert.rejects(chainState.apply({ height: 4, transactions: [] }), /market chain state is unusable: rollback/);
});

test("owned market chain state rejects a checkpoint whose undo and root histories disagree", async () => {
  const blocks = Array.from({ length: 4 }, (_, height) => ({
    height,
    transactions: [],
  }));
  const checkpoint = await replayMarketBlocksForTesting({ blocks, config });
  const nodeLedger = structuredClone(checkpoint.nodeLedger);
  nodeLedger.computedStateRootHistory = [
    ...nodeLedger.computedStateRootHistory,
    { height: 20, stateRoot: "00".repeat(32) },
  ];
  await assert.rejects(
    createMarketChainStateForTesting({
      config,
      initialLedger: checkpoint.ledger,
      initialNodeLedger: nodeLedger,
    }),
    {
      message: "checkpoint undo history ends at 3 but its root history ends at 20",
    },
  );
});

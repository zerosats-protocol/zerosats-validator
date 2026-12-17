import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { extractMarketBlocks } from "../src/market-chain-replay.mjs";
import { claimOwnerProofVerifierFor } from "../src/claim-owner-proof.mjs";
import { validateListingTerms, validateMultiListingBuyPayment } from "../src/market-listing-verifier.mjs";
import { verifyMintTransactionForTesting } from "../scripts/helpers/mint-verifier-testing.mjs";
import {
  verifyFixtureListingProof,
  verifyFixtureStakeProof,
  verifyFixtureTransferProof,
} from "../scripts/helpers/fixture-proof-verifiers.mjs";
import { M4_V28_STATE_ROOTS } from "../scripts/replay-root-vectors.mjs";
import { replayMarketBlocksWithTestConfiguration } from "../../packages/zsat-core/src/testing/market-replay.mjs";
import { rollbackMarketBlocksForTesting } from "../../packages/zsat-core/src/testing/market-blocks.mjs";
import { createValidatedTestConfiguration } from "../../packages/zsat-core/src/testing/test-configuration.mjs";
import { MARKET_UNDO_WINDOW_BLOCKS } from "../../packages/zsat-core/src/params/consensus.mjs";
import { payerScriptForTransaction } from "../../packages/zsat-core/src/rules/payer-script.mjs";

const FIXTURE_ROOT = resolve(import.meta.dirname, "../fixtures");
const M3_PREFIX_BLOCKS = 2200;
const ROLLBACK_DEPTH = 50;

function attachPriorOutputPrevouts(blocks) {
  const unspentOutputs = new Map();
  for (const block of blocks) {
    for (const transaction of block.transactions) {
      for (const input of transaction.inputs ?? []) {
        if (input.coinbase === true || String(input.txid).toLowerCase() === "00".repeat(32)) continue;
        const outpoint = `${String(input.txid).toLowerCase()}:${input.vout}`;
        const output = unspentOutputs.get(outpoint);
        if (!output) throw new Error(`fixture prevout unavailable at height ${block.height}`);
        input.prevout = { sats: BigInt(output.sats), scriptHex: output.scriptHex };
        unspentOutputs.delete(outpoint);
      }
      for (const [vout, output] of (transaction.outputs ?? []).entries()) {
        unspentOutputs.set(`${String(transaction.txid).toLowerCase()}:${vout}`, output);
      }
    }
  }
}

function replayOptions(config, testConfiguration) {
  return {
    config,
    claimAware: true,
    verifyClaimOwnerProof: claimOwnerProofVerifierFor("regtest"),
    verifyMint: async (context) =>
      verifyMintTransactionForTesting(
        {
          payload: Buffer.from(context.tx.zsat_payload_hex ?? context.tx.marketPayloadHex, "hex"),
          decodedPayload: context.payload,
          outputs: context.tx.outputs,
          config,
          mintedShares: context.mintedShares,
          mintSoldAtomic: context.mintSoldAtomic,
          txid: context.tx.txid,
          referralRewardOwnerPk: context.referralRewardOwnerPk,
        },
        testConfiguration,
      ),
    verifyStake: async (context) => verifyFixtureStakeProof({ payload: context.payload }),
    verifyTransfer: async (context) => verifyFixtureTransferProof({ payload: context.payload }),
    verifyListing: async (context) => {
      const terms = validateListingTerms({
        payload: context.payload,
        outputs: context.tx.outputs,
        config,
        listingHeight: context.block.height,
        allowedRefHeights: context.allowedRefHeights,
        priceAtRefHeight: context.priceAtRefHeight,
        ruleVersion: context.ruleVersion,
      });
      return terms.valid ? verifyFixtureListingProof({ payload: context.payload, config }) : terms;
    },
    verifyMultiBuy: async (context) =>
      validateMultiListingBuyPayment({
        payload: context.payload,
        tx: context.tx,
        listings: context.listings,
        config,
        referralContext: context.referralContext,
        grossSats: context.grossSats,
      }),
    includeStateProjection: false,
  };
}

function indexCounts(ledger) {
  return {
    rawUtxos: ledger.rawUtxos.size,
    originOutpoints: ledger.originOutpoints?.size ?? 0,
    originsByTxid: ledger.originsByTxid?.size ?? 0,
    undoEntries: (ledger.__marketUndoHistory ?? []).reduce((sum, record) => sum + record.keyValues.size, 0),
  };
}

function observeBuyPayers(verifyMultiBuy, payerRows) {
  return async (context) => {
    const referral = context.referralContext;
    payerRows.push({
      txid: context.tx.txid,
      payerScriptHex: referral.payerScriptHex,
      payerBindingKey: referral.payerBindingKey,
      boundReferrerPk: referral.boundReferrerPk,
    });
    return verifyMultiBuy(context);
  };
}

async function fixtureBlocks(name, maximumBlocks) {
  const directory = resolve(FIXTURE_ROOT, name);
  const config = JSON.parse(await readFile(resolve(directory, "config-mini.json"), "utf8"));
  const names = (await readdir(directory)).filter((file) => /^chain-\d{6}\.bin$/.test(file)).sort();
  const files = names.slice(0, maximumBlocks).map((file) => ({
    height: Number(file.slice(6, 12)),
    path: resolve(directory, file),
  }));
  const blocks = extractMarketBlocks(files, config.protocol.bitcoin_regtest_genesis_hash);
  attachPriorOutputPrevouts(blocks);
  return { blocks, config, totalBlocks: names.length };
}

async function compareFixture(name, maximumBlocks, expectedFinalRoot, expectedReplayCounts, expectedBlockCounts) {
  const { blocks, config, totalBlocks } = await fixtureBlocks(name, maximumBlocks);
  const testConfiguration = createValidatedTestConfiguration(config);
  const options = replayOptions(config, testConfiguration);
  const replayBuyPayers = [];
  let replay = await replayMarketBlocksWithTestConfiguration(
    {
      ...options,
      blocks,
      verifyMultiBuy: observeBuyPayers(options.verifyMultiBuy, replayBuyPayers),
    },
    testConfiguration,
  );
  const replayRoots = replay.stateRoots.map((row) => ({ height: row.height, stateRoot: row.stateRoot }));
  const replayEvents = replay.events;
  const replayBindings = replay.ledger.referralBindings;
  const replayCounts = indexCounts(replay.ledger);
  assert.equal(Object.hasOwn(replay.ledger, "originOutpoints"), false);
  assert.equal(Object.hasOwn(replay.ledger, "originsByTxid"), false);
  assert.deepEqual(replayCounts, expectedReplayCounts);
  replay = null;
  const blockBuyPayers = [];
  const block = await replayMarketBlocksWithTestConfiguration(
    {
      ...options,
      blocks,
      prevoutSource: "block",
      verifyMultiBuy: observeBuyPayers(options.verifyMultiBuy, blockBuyPayers),
    },
    testConfiguration,
  );
  assert.deepEqual(
    block.stateRoots.map((row) => ({ height: row.height, stateRoot: row.stateRoot })),
    replayRoots,
  );
  assert.deepEqual(block.events, replayEvents);
  assert.deepEqual(block.ledger.referralBindings, replayBindings);
  assert.deepEqual(blockBuyPayers, replayBuyPayers);
  const buyTxids = [...new Set(replayEvents.filter((event) => event.type === "BUY").map((event) => event.txid))].sort();
  const observedBuyTxids = [...new Set(replayBuyPayers.map((row) => row.txid))].sort();
  assert.deepEqual(observedBuyTxids, buyTxids);
  const payerRows = (events) =>
    events
      .filter((event) => event.type === "MINT" || event.type === "BUY")
      .map((event) => ({ type: event.type, txid: event.txid, payerScriptHex: event.payerScriptHex ?? null }));
  assert.deepEqual(payerRows(block.events), payerRows(replayEvents));
  if (expectedFinalRoot) assert.equal(block.stateRoot, expectedFinalRoot);
  assert.equal(block.ledger.rawUtxos.size, 0);
  const blockCounts = indexCounts(block.ledger);
  assert.deepEqual(blockCounts, expectedBlockCounts);
  process.stdout.write(
    `${name} blocks=${blocks.length}/${totalBlocks} buyChecks=${blockBuyPayers.length} ` +
      `replay=${JSON.stringify(replayCounts)} block=${JSON.stringify(blockCounts)} root=${block.stateRoot}\n`,
  );
  return { block, blocks, options, testConfiguration, buyChecks: blockBuyPayers.length };
}

async function assertBlockModeBoundaries({ block, blocks, options, testConfiguration }) {
  await assert.rejects(
    replayMarketBlocksWithTestConfiguration({ ...options, blocks: [], prevoutSource: "other" }, testConfiguration),
    /prevoutSource must be replay or block/,
  );
  const firstExternalInputBlock = blocks.find((candidate) =>
    candidate.transactions.some((transaction) => (transaction.inputs ?? []).some((input) => input.prevout)),
  );
  assert.ok(firstExternalInputBlock);
  const missingPrevoutBlock = structuredClone(firstExternalInputBlock);
  const firstExternalInput = missingPrevoutBlock.transactions
    .flatMap((transaction) => transaction.inputs ?? [])
    .find((input) => input.prevout);
  delete firstExternalInput.prevout;
  await assert.rejects(
    replayMarketBlocksWithTestConfiguration(
      {
        ...options,
        blocks: [missingPrevoutBlock],
        prevoutSource: "block",
      },
      testConfiguration,
    ),
    /CHAIN_SYNC_ERROR: prevout .* is unavailable/,
  );
  const checkpoint = await replayMarketBlocksWithTestConfiguration(
    {
      ...options,
      blocks: [],
      initialLedger: structuredClone(block.ledger),
      initialNodeLedger: structuredClone(block.nodeLedger),
      prevoutSource: "block",
    },
    testConfiguration,
  );
  assert.equal(checkpoint.stateRoot, M4_V28_STATE_ROOTS.v2);
  assert.deepEqual(checkpoint.ledger.originOutpoints, block.ledger.originOutpoints);
  assert.deepEqual(checkpoint.ledger.originsByTxid, block.ledger.originsByTxid);
  const firstPriorCarrierMint = block.events.find((event) => {
    if (event.type !== "MINT" || !event.accepted || event.height === 0 || !event.payerScriptHex) return false;
    const transaction = blocks[event.height].transactions[event.txIndex];
    const input = transaction.inputs?.[transaction.carrier_input_index];
    return input?.prevout && /^5120[0-9a-f]{64}$/.test(input.prevout.scriptHex);
  });
  assert.ok(firstPriorCarrierMint);
  const priorCarrierTx = blocks[firstPriorCarrierMint.height].transactions[firstPriorCarrierMint.txIndex];
  const suppliedPrevouts = priorCarrierTx.inputs.map(
    (input) =>
      input.prevout && {
        sats: BigInt(input.prevout.sats),
        scriptHex: input.prevout.scriptHex,
        originScriptHex: undefined,
      },
  );
  assert.equal(
    payerScriptForTransaction(priorCarrierTx.inputs, suppliedPrevouts, priorCarrierTx.carrier_input_index),
    null,
  );
  const boundaryReplay = await replayMarketBlocksWithTestConfiguration(
    {
      ...options,
      blocks: [blocks[firstPriorCarrierMint.height]],
      prevoutSource: "block",
    },
    testConfiguration,
  );
  const boundaryMint = boundaryReplay.events.find((event) => event.txid === firstPriorCarrierMint.txid);
  assert.equal(boundaryMint?.payerScriptHex, null);
}

async function assertBlockRollback({ block, blocks, options, testConfiguration }) {
  const rollbackToHeight = blocks.at(-1).height - ROLLBACK_DEPTH;
  const restored = await rollbackMarketBlocksForTesting(
    {
      ...options,
      blocks,
      rollbackToHeight,
      initialLedger: block.ledger,
      initialNodeLedger: block.nodeLedger,
      prevoutSource: "block",
    },
    testConfiguration,
    MARKET_UNDO_WINDOW_BLOCKS,
  );
  const reapplied = await replayMarketBlocksWithTestConfiguration(
    {
      ...options,
      blocks: blocks.slice(-ROLLBACK_DEPTH),
      initialLedger: restored.ledger,
      initialNodeLedger: restored.nodeLedger,
      prevoutSource: "block",
    },
    testConfiguration,
  );
  assert.equal(reapplied.stateRoot, M4_V28_STATE_ROOTS.v2);
  assert.deepEqual(reapplied.ledger.originOutpoints, block.ledger.originOutpoints);
  assert.deepEqual(reapplied.ledger.originsByTxid, block.ledger.originsByTxid);
}

test("M3 v21 prefix has identical roots, payer events, and referral bindings", async () => {
  const result = await compareFixture(
    "m3-strict-mini-final-v21",
    M3_PREFIX_BLOCKS,
    null,
    { rawUtxos: 4880, originOutpoints: 0, originsByTxid: 0, undoEntries: 6450 },
    { rawUtxos: 0, originOutpoints: 93, originsByTxid: 16, undoEntries: 1752 },
  );
  assert.equal(result.blocks.length, M3_PREFIX_BLOCKS);
  assert.equal(result.block.stateRoot, "2f7a7080ea6157ec8b5c8e90ad306ba26361a8bcb7ea2aefc2fb6bae5d9ad2ee");
});

test("M4 v28 full chain matches replay and restores its origin index after rollback", async () => {
  const result = await compareFixture(
    "m4-one-fifth-v28",
    undefined,
    M4_V28_STATE_ROOTS.v2,
    { rawUtxos: 7596, originOutpoints: 0, originsByTxid: 0, undoEntries: 4260 },
    { rawUtxos: 0, originOutpoints: 138, originsByTxid: 35, undoEntries: 225 },
  );
  assert.equal(result.blocks.length, 3412);
  assert.equal(result.buyChecks, 32);
  assert.equal(result.block.events.filter((event) => event.type === "MINT" && event.accepted).length, 100);
  assert.equal(result.block.events.filter((event) => event.type === "BUY" && event.accepted).length, 34);
  await assertBlockModeBoundaries(result);
  await assertBlockRollback(result);
});

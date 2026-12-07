import test from "node:test";
import assert from "node:assert/strict";
import config from "../config.json" with { type: "json" };
import { replayMarketBlocksForTesting } from "./helpers/market-replay-testing.mjs";
import { replayMintBlocks } from "../../packages/zsat-core/src/state/mint-replay.mjs";
import { createMintPayloadV4 } from "../src/mint-builder.mjs";
import { createListingPayload } from "../src/market-payload.mjs";
import { createRefundRecognition } from "../src/market-settlement.mjs";
import { computeNoteTreeRoot } from "../src/note-tree.mjs";
import { PAYLOAD_CARRIER_INPUT_REJECTION } from "../../packages/zsat-core/src/encoding/payload-rejection.mjs";

const p2trScriptHex = `5120${"11".repeat(32)}`;
const p2trInput = { txid: "aa".repeat(32), vout: 0, prevout: { sats: 100_000, scriptHex: p2trScriptHex } };

test("market LIST is accepted with a segwit v1 carrier and rejected with v2", async () => {
  const seller = await createRefundRecognition({
    spendSecret: "456",
    seedHex: "44".repeat(32),
    viewKeyIndex: 1,
  });
  const outputs = [{ sats: 330, scriptHex: `5120${"22".repeat(32)}` }];
  const payload = createListingPayload({
    shareTableAtomic: ["100000000000"],
    sharePricesSats: [120_000],
    currentPrice: 120,
    outputs,
    sellerRefundPk: seller.sellerRefundPk,
    sellerRefundViewPkHex: seller.sellerRefundViewPkHex,
    sellerRecognitionCiphertextHex: seller.ciphertextHex,
    nodePayoutScriptHex: `5120${"33".repeat(32)}`,
    noteRoot: await computeNoteTreeRoot([]),
  });
  const transaction = {
    txid: "bb".repeat(32),
    inputs: [p2trInput],
    carrierInputIndex: 0,
    outputs,
    marketPayloadHex: payload.payloadHex,
  };
  const verifyListing = async () => ({ valid: true });
  const baseline = await replayMarketBlocksForTesting({
    blocks: [{ height: 1, transactions: [] }],
    config,
    initialMintedAtomic: 1_000_000_000_000_000n,
    initialCirculatingAtomic: 1_000_000_000_000_000n,
  });

  const accepted = await replayMarketBlocksForTesting({
    blocks: [{ height: 1, transactions: [transaction] }],
    config,
    verifyListing,
    initialMintedAtomic: 1_000_000_000_000_000n,
    initialCirculatingAtomic: 1_000_000_000_000_000n,
  });
  assert.equal(accepted.events[0].accepted, true, accepted.events[0].reason);
  assert.equal(accepted.events[0].carrierInputIndex, 0);

  const rejectedTransactions = [
    {
      ...transaction,
      inputs: [{ ...p2trInput, prevout: { sats: 100_000, scriptHex: `5220${"11".repeat(32)}` } }],
    },
    { ...transaction, carrierInputIndex: undefined },
    { ...transaction, carrierInputIndex: 1 },
  ];
  for (const rejectedTransaction of rejectedTransactions) {
    const rejected = await replayMarketBlocksForTesting({
      blocks: [{ height: 1, transactions: [rejectedTransaction] }],
      config,
      verifyListing,
      initialMintedAtomic: 1_000_000_000_000_000n,
      initialCirculatingAtomic: 1_000_000_000_000_000n,
    });
    assert.equal(rejected.events[0].accepted, false);
    assert.equal(rejected.events[0].reason, PAYLOAD_CARRIER_INPUT_REJECTION);
    assert.equal(rejected.stateRoot, baseline.stateRoot);
    assert.equal(
      rejected.events[0].carrierInputIndex,
      Number.isSafeInteger(rejectedTransaction.carrierInputIndex) ? rejectedTransaction.carrierInputIndex : null,
    );
  }
});

test("MINT replay accepts a segwit v1 carrier and rejects missing or out-of-range indexes", async () => {
  const outputs = [
    { sats: config.mint.p2a_marker_sats, scriptHex: config.mint.p2a_marker_script },
    { sats: 2_500_000, scriptHex: config.mint.treasury_script },
    {
      sats: config.mint.voucher_count_per_mint * config.mint.voucher_price_sats,
      scriptHex: config.mint.voucher_pool_script,
    },
  ];
  const built = await createMintPayloadV4({
    requestedShares: 20,
    outputs,
    config,
    buyerSpendSecret: "12345",
  });
  const transaction = {
    txid: "cc".repeat(32),
    inputs: [p2trInput],
    carrierInputIndex: 0,
    outputs,
    marketPayloadHex: built.payloadHex,
  };
  const verifyMint = async () => ({
    ok: true,
    shares: 20,
    noteValueAtomic: "2000000000000",
    publicBurnAtomic: "200000000000",
    notes: { buyer: { commitment: "987654", ownerPk: "123", value: "2000000000000", credits: 5 } },
  });
  const accepted = await replayMintBlocks({
    blocks: [{ height: 10, transactions: [transaction] }],
    config,
    verifyMint,
  });
  assert.equal(accepted.transactions[0].accepted, true);
  assert.equal(accepted.transactions[0].carrierInputIndex, 0);
  assert.equal(accepted.transactions[0].allocatedAtomic, "18000000000000");
  assert.equal(accepted.transactions[0].mintSoldBeforeAtomic, "0");
  const baseline = await replayMintBlocks({
    blocks: [{ height: 10, transactions: [] }],
    config,
    verifyMint,
  });

  for (const changedTransaction of [
    {
      ...transaction,
      inputs: [{ ...p2trInput, prevout: { sats: 100_000, scriptHex: `5220${"11".repeat(32)}` } }],
    },
    { ...transaction, carrierInputIndex: undefined },
    { ...transaction, carrierInputIndex: 1 },
  ]) {
    const rejected = await replayMintBlocks({
      blocks: [{ height: 10, transactions: [changedTransaction] }],
      config,
      verifyMint,
    });
    assert.equal(rejected.transactions[0].accepted, false);
    assert.equal(rejected.transactions[0].reason, PAYLOAD_CARRIER_INPUT_REJECTION);
    assert.equal(rejected.transactions[0].carrierInputIndex, changedTransaction.carrierInputIndex ?? null);
    assert.equal(rejected.stateRoot, baseline.stateRoot);
  }
});

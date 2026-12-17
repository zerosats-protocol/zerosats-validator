import test from "node:test";
import assert from "node:assert/strict";
import { Bytes } from "../../packages/zsat-core/src/encoding/bytes.mjs";
import { computeHbody } from "../../packages/zsat-core/src/encoding/hbody.mjs";
import { payloadHbodyMatches } from "../../packages/zsat-core/src/state/market-payload-validation.mjs";
import { createMarketLedger } from "../../packages/zsat-core/src/state/market-ledger.mjs";
import { createListingPayload, decodeMarketPayload } from "../src/market-payload.mjs";
import { processListingTransaction } from "../../packages/zsat-core/src/state/market-replay-listing.mjs";
import { processTransferTransaction } from "../../packages/zsat-core/src/state/market-replay-transfer.mjs";
import { stateDigest } from "../../packages/zsat-core/src/state/market-state.mjs";
import {
  beginMarketBlockUndoScope,
  finishMarketBlockUndo,
  restoreMarketUndoRecord,
} from "../../packages/zsat-core/src/state/market-undo.mjs";
import { associateNodeLedgerRootCache } from "../../packages/zsat-core/src/state/state-root-v2-cache.mjs";
import { previewFees } from "../wallet-api/fees.mjs";
import { validateListingProofStatement } from "../../packages/zsat-core/src/rules/proof-statements.mjs";
import { setWalletNetwork } from "../wallet-api/wallet-network.mjs";
import { NETWORK_MARKET_PARAMETERS } from "../../packages/zsat-core/src/params/consensus.mjs";

// Builders and previews take protocol values from the wallet's own network (W4); these tests run on regtest.
setWalletNetwork("regtest");
import { accountVoucherCredits } from "../../packages/zsat-core/src/state/market-voucher-accounting.mjs";
import { createListingSpendProof } from "../src/listing-proof.mjs";
import {
  FULL_PRIVACY_LIST_COVERS_ANCHORS,
  FULL_PRIVACY_LIST_ENABLED,
  requiredFullPrivateListVouchers,
  requiredVouchers,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { feeSatsForVsize } from "../../packages/zsat-core/src/rules/fee-rate.mjs";
import { ruleVersionsFor } from "../../packages/zsat-core/src/params/rule-versions.mjs";

const RULE_VERSIONS = ruleVersionsFor("regtest");

function makeRelayPreviewQuote(operation, totalVsize, rate, lotCount = undefined) {
  const commitVsize = Math.floor(totalVsize / 2);
  const revealVsize = totalVsize - commitVsize;
  const expectedVouchers =
    operation === "LIST"
      ? requiredFullPrivateListVouchers(totalVsize, rate, lotCount)
      : requiredVouchers(totalVsize, rate);
  return {
    operation,
    totalVsize,
    feeRateSatPerVb: String(rate),
    requiredVouchers: expectedVouchers.toString(),
    ...(lotCount === undefined ? {} : { lotCount }),
    commit: { vsize: commitVsize, feeSats: feeSatsForVsize(rate, commitVsize).toString() },
    reveal: { vsize: revealVsize, feeSats: feeSatsForVsize(rate, revealVsize).toString() },
  };
}

test("LIST proof binds the wallet-selected creditsSpent value", () => {
  const payload = {
    hbody: "7",
    noteRoot: "8",
    vPubOutAtomic: "9",
    creditsSpent: "3",
    changeCiphertextHex: "aa".repeat(176),
  };
  const signals = ["1", "2", "3", "4", "49", "8", "0", "9", "3", "1", "9", "7"];

  assert.equal(validateListingProofStatement({ payload, signals }).noteRoot, "8");
  assert.throws(
    () => validateListingProofStatement({ payload: { ...payload, creditsSpent: "2" }, signals }),
    /LIST proof credits-spent statement mismatch/,
  );
});

test("TRANSFER fee preview reports voucher count from the shared formula", () => {
  assert.equal(previewFees({ operation: "TRANSFER", feeRateSatVb: 9, estimatedVsize: 405 }).requiredVouchers, 1);
  assert.equal(previewFees({ operation: "TRANSFER", feeRateSatVb: 20, estimatedVsize: 405 }).requiredVouchers, 3);
  const fullPrivate = previewFees({
    operation: "TRANSFER",
    feeRateSatVb: 20,
    estimatedVsize: 405,
    privacyMode: "full_private",
    availableCredits: 3,
    relayQuote: makeRelayPreviewQuote("TRANSFER", 405, 20),
  });
  assert.equal(fullPrivate.requiredVouchers, 3);
  assert.equal(fullPrivate.nodeFeeSats, 8100);
  assert.equal(fullPrivate.downgraded, false);
  assert.throws(
    () =>
      previewFees({
        operation: "TRANSFER",
        feeRateSatVb: 20,
        estimatedVsize: 405,
        privacyMode: "full_private",
        availableCredits: 2,
        relayQuote: makeRelayPreviewQuote("TRANSFER", 405, 20),
      }),
    { code: "VOUCHERS_INSUFFICIENT" },
  );
});

test("fractional-rate fee previews are JSON-safe and only attach voucher counts to TRANSFER or private LIST", () => {
  const fees = { feeRateSatVb: 1.5, estimatedVsize: 405 };
  const buy = previewFees({
    operation: "BUY",
    ...fees,
    statusView: {
      config: {
        market: {
          no_referrer_payout_script: NETWORK_MARKET_PARAMETERS.regtest.noReferrerPayoutScriptHex,
          seller_payout_bps: 9200,
          referrer_fee_bps: 500,
          node_fee_bps: 300,
          buyer_fixed_fee_sats: 1000,
          anchor_refund_sats_per_share: 330,
          dust_threshold_sats: 546,
          rules_version: 1,
        },
      },
    },
    lots: [{ unitPriceSats: 100, valueAtomic: "100000000000000000" }],
    payerScriptHex: "0014" + "22".repeat(20),
  });
  const claim = previewFees({ operation: "CLAIM", ...fees });
  const list = previewFees({
    operation: "LIST",
    ...fees,
    statusView: { config: { market: { anchor_refund_sats_per_share: 330 } }, market: { currentPrice: 120 } },
    lots: [{ unitPriceSats: 120, valueAtomic: "100000000000000000" }],
  });
  const privateList = previewFees({
    operation: "LIST",
    ...fees,
    privacyMode: "full_private",
    availableCredits: 1,
    relayQuote: makeRelayPreviewQuote("LIST", 405, 1.5, 1),
    statusView: { config: { market: { anchor_refund_sats_per_share: 330 } }, market: { currentPrice: 120 } },
    lots: [{ unitPriceSats: 120, valueAtomic: "100000000000000000" }],
  });
  assert.equal(buy.networkFeeSats, 608);
  assert.equal(claim.networkFeeSats, 608);
  assert.equal(list.networkFeeSats, 608);
  assert.equal("requiredVouchers" in list, false);
  assert.equal(privateList.requiredVouchers, 1);
  const quotedPrivateList = previewFees({
    operation: "LIST",
    feeRateSatVb: 10,
    estimatedVsize: 400,
    privacyMode: "full_private",
    availableCredits: 2,
    relayQuote: makeRelayPreviewQuote("LIST", 400, 10, 2),
    statusView: { config: { market: { anchor_refund_sats_per_share: 330 } }, market: { currentPrice: 120 } },
    lots: [
      { unitPriceSats: 120, valueAtomic: "100000000000000000" },
      { unitPriceSats: 120, valueAtomic: "100000000000000000" },
    ],
  });
  assert.equal(quotedPrivateList.requiredVouchers, 2);
  assert.equal(quotedPrivateList.nodeFeeSats, 4000);
  assert.equal(quotedPrivateList.nodeFundedAnchorSats, 660);
  assert.doesNotThrow(() => JSON.stringify({ buy, claim, list, privateList }));
});

test("requiredVouchers accepts decimal rates, bigint inputs, and rejects nonpositive values", () => {
  assert.equal(requiredVouchers(399, 10), 1n);
  assert.equal(requiredVouchers(401, 10), 2n);
  assert.equal(requiredVouchers(405n, 20n), 3n);
  assert.equal(requiredVouchers(405, 1.5), 1n);
  assert.equal(requiredVouchers(405n, "1.5"), 1n);
  assert.throws(() => requiredVouchers(0, 1), RangeError);
  assert.throws(() => requiredVouchers(1, 0), RangeError);
  assert.throws(() => requiredVouchers(1, -1.5), RangeError);
});

test("full-private LIST voucher quote covers both transaction fees and each node-funded anchor", () => {
  assert.equal(FULL_PRIVACY_LIST_ENABLED, true);
  assert.equal(FULL_PRIVACY_LIST_COVERS_ANCHORS, true);
  assert.equal(requiredFullPrivateListVouchers(400, 10, 1), 2n);
  assert.equal(requiredFullPrivateListVouchers(400, 10, 2), 2n);
  assert.equal(requiredFullPrivateListVouchers(400, 1, 2), 1n);
  assert.throws(() => requiredFullPrivateListVouchers(400, 10, 0), RangeError);
});

test("TRANSFER hbody commits relayNodePayoutScriptHex and rejects a changed script", () => {
  const outputs = [{ sats: 0, scriptHex: `5120${"11".repeat(32)}` }];
  const envelopeHex = "010203";
  const ciphertextsHex = ["22".repeat(176), "33".repeat(176)];
  const relayNodePayoutScriptHex = `5120${"44".repeat(32)}`;
  const hbody = computeHbody({
    outputs: outputs.map(({ sats, scriptHex }) => ({ valueSats: sats, script: Bytes.from(scriptHex, "hex") })),
    envelope: Bytes.from(envelopeHex, "hex"),
    noteCiphertext: Bytes.concat(ciphertextsHex.map((ciphertext) => Bytes.from(ciphertext, "hex"))),
    relayNodePayoutScriptHex,
  });
  const payload = { type: "TRANSFER", envelopeHex, ciphertextsHex, relayNodePayoutScriptHex, hbody: hbody.toString() };

  assert.equal(payloadHbodyMatches(payload, outputs), true);
  assert.equal(payloadHbodyMatches({ ...payload, relayNodePayoutScriptHex: `5120${"55".repeat(32)}` }, outputs), false);
  // One statement, one encoding: an uppercase spelling of the same script is refused.
  assert.throws(
    () =>
      computeHbody({
        outputs: outputs.map(({ sats, scriptHex }) => ({ valueSats: sats, script: Bytes.from(scriptHex, "hex") })),
        envelope: Bytes.from(envelopeHex, "hex"),
        noteCiphertext: Bytes.concat(ciphertextsHex.map((ciphertext) => Bytes.from(ciphertext, "hex"))),
        relayNodePayoutScriptHex: `5120${"AB".repeat(32)}`,
      }),
    /canonical lowercase hex/,
  );
});

test("voucher accounting excludes an OUTDATED but otherwise active node", () => {
  const stakeTxid = "77".repeat(32);
  const payoutScriptHex = `5120${"66".repeat(32)}`;
  const stake = {
    stakeTxid,
    nodePayoutScriptHex: payoutScriptHex,
    stakedAtHeight: 1,
    runningVersion: 1,
    unstakeRequestedHeight: null,
    unstakeCompleted: false,
    vouchersOwed: "0",
  };
  const nodeLedger = {
    ruleVersions: RULE_VERSIONS,
    stakes: new Map([[stakeTxid, stake]]),
    digests: [{ stakeTxid, height: 10 }],
    params: { digestIntervalBlocks: 144 },
    upgradeRequired: { H: 5, V: 2 },
    deviantStakeTxids: [],
  };
  assert.equal(
    accountVoucherCredits({
      ledger: createMarketLedger(),
      nodeLedger,
      payoutScriptHex,
      height: 10,
      creditsSpent: 4,
    }),
    false,
  );
  assert.equal(stake.vouchersOwed, "0");
});

test("STAKE listing proof builder rejects any voucher spend before reading proof inputs", async () => {
  await assert.rejects(createListingSpendProof({ request: { operation: "STAKE", creditsSpent: 1 } }), {
    name: "RangeError",
    message: "STAKE creditsSpent must be zero",
  });
});

test("confirmed TRANSFER credits the active node, changes state root, and restores at reorg boundary", async () => {
  const ledger = createMarketLedger();
  const nodePayoutScriptHex = `5120${"66".repeat(32)}`;
  const stakeTxid = "77".repeat(32);
  const stake = {
    stakeTxid,
    nodePayoutScriptHex,
    stakedAtHeight: 1,
    unstakeRequestedHeight: null,
    unstakeCompleted: false,
    vouchersOwed: "0",
  };
  const nodeLedger = {
    ruleVersions: RULE_VERSIONS,
    stakes: new Map([[stakeTxid, stake]]),
    digests: [{ stakeTxid, height: 1 }],
    digestIntervalBlocks: 144,
    params: { digestIntervalBlocks: 144 },
    deviantStakeTxidSet: new Set(),
    deviantStakeTxids: [],
    firstDigestDivergence: null,
    digestConsensusByHeight: [],
    upgradeVoting: { proposals: [], latestSignals: [], failureCooldowns: [] },
    upgradeRequired: null,
    upgradeStatus: "CURRENT",
    marketOpenedAtHeight: null,
    marketCandidateSinceHeight: null,
  };
  ledger.knownNoteRoots.add("note-root");
  associateNodeLedgerRootCache(ledger, nodeLedger);
  const output = { sats: 0, scriptHex: `5120${"11".repeat(32)}` };
  const envelopeHex = "010203";
  const ciphertextsHex = ["22".repeat(176), "33".repeat(176)];
  const hbody = computeHbody({
    outputs: [{ valueSats: output.sats, script: Bytes.from(output.scriptHex, "hex") }],
    envelope: Bytes.from(envelopeHex, "hex"),
    noteCiphertext: Bytes.concat(ciphertextsHex.map((ciphertext) => Bytes.from(ciphertext, "hex"))),
    relayNodePayoutScriptHex: nodePayoutScriptHex,
  });
  const record = beginMarketBlockUndoScope(ledger, nodeLedger, 1);
  const rootBefore = stateDigest(ledger, nodeLedger).stateRoot;
  assert.equal(rootBefore, "1ecb2441c074ce6e7aac1d5956c6be52a88eaad0b3785b1f1e365697a4f39fc8");
  const events = [];
  await processTransferTransaction({
    tx: { txid: "88".repeat(32), outputs: [output] },
    payload: {
      type: "TRANSFER",
      root: "note-root",
      creditsSpent: 3,
      hbody: hbody.toString(),
      envelopeHex,
      ciphertextsHex,
      relayNodePayoutScriptHex: nodePayoutScriptHex,
    },
    block: { height: 1 },
    txIndex: 0,
    config: {},
    ledger,
    nodeLedger,
    verifyTransfer: async () => ({ valid: true, root: "note-root", nullifiers: [], outputCommitments: ["123"] }),
    events,
  });
  finishMarketBlockUndo(ledger);

  assert.equal(events[0].accepted, true, JSON.stringify(events[0]));
  assert.equal(stake.vouchersOwed, "3");
  const rootAfter = stateDigest(ledger, nodeLedger).stateRoot;
  assert.equal(rootAfter, "7411c97381658504564882c950be3953d553e3fcd4621f92ae524e615af52f1d");
  restoreMarketUndoRecord(ledger, nodeLedger, record);
  assert.equal(nodeLedger.stakes.get(stakeTxid).vouchersOwed, "0");
  assert.equal(stateDigest(ledger, nodeLedger).stateRoot, rootBefore);
});

test("confirmed LIST credits its relay node and restores the voucher leaf at reorg boundary", async () => {
  const ledger = createMarketLedger();
  ledger.knownNoteRoots.add("1");
  ledger.circulatingAtomic = 1_000_000_000_000n;
  ledger.burnedAtomic = 0n;
  ledger.shieldedPoolAtomic = 1_000_000_000_000n;
  const payoutScriptHex = `5120${"91".repeat(32)}`;
  const stakeTxid = "92".repeat(32);
  const stake = {
    stakeTxid,
    nodePayoutScriptHex: payoutScriptHex,
    stakedAtHeight: 0,
    unstakeRequestedHeight: null,
    unstakeCompleted: false,
    vouchersOwed: "0",
  };
  const nodeLedger = {
    ruleVersions: RULE_VERSIONS,
    stakes: new Map([[stakeTxid, stake]]),
    digests: [{ stakeTxid, height: 1 }],
    digestIntervalBlocks: 144,
    params: { digestIntervalBlocks: 144 },
    deviantStakeTxidSet: new Set(),
    deviantStakeTxids: [],
    firstDigestDivergence: null,
    digestConsensusByHeight: [],
    upgradeVoting: { proposals: [], latestSignals: [], failureCooldowns: [] },
    upgradeRequired: null,
    upgradeStatus: "CURRENT",
    marketOpenedAtHeight: null,
    marketCandidateSinceHeight: null,
  };
  associateNodeLedgerRootCache(ledger, nodeLedger);
  const outputs = [{ sats: 330, scriptHex: `5120${"93".repeat(32)}` }];
  const payloadEncoding = createListingPayload({
    shareTableAtomic: ["100000000000"],
    sharePricesSats: [120],
    anchorOutputIndexes: [0],
    outputs,
    sellerRefundPk: "123",
    sellerRefundViewPkHex: "94".repeat(32),
    sellerRecognitionCiphertextHex: "95".repeat(176),
    relayNodePayoutScriptHex: payoutScriptHex,
    noteRoot: "1",
    currentPrice: 120,
    creditsSpent: 2,
  });
  const payload = decodeMarketPayload(payloadEncoding.payload);
  const record = beginMarketBlockUndoScope(ledger, nodeLedger, 1);
  const rootBefore = stateDigest(ledger, nodeLedger).stateRoot;
  assert.equal(rootBefore, "5943bf38b60f12afac9eb6a94b8a2d83509fca55b5e1513c6f26166277fd8942");
  const events = [];
  await processListingTransaction({
    tx: { txid: "96".repeat(32), outputs },
    payload,
    block: { height: 1 },
    txIndex: 0,
    config: {},
    ledger,
    nodeLedger,
    verifyListing: async () => ({ valid: true, nullifiers: [], outputCommitments: [] }),
    events,
    blockHash: "97".repeat(32),
    listingNodeCandidates: [],
    noNodePayoutScriptHex: `5120${"98".repeat(32)}`,
  });
  finishMarketBlockUndo(ledger);

  assert.equal(events[0].accepted, true, JSON.stringify(events[0]));
  assert.equal(ledger.listings.get("96".repeat(32)).assignedStakeTxid, null);
  assert.equal(stake.vouchersOwed, "2");
  const rootAfter = stateDigest(ledger, nodeLedger).stateRoot;
  assert.equal(rootAfter, "7bcbedd639d9f91be5a6308fb9b91bc2b93829ad6c97624e351b49e168191730");
  restoreMarketUndoRecord(ledger, nodeLedger, record);
  assert.equal(nodeLedger.stakes.get(stakeTxid).vouchersOwed, "0");
  assert.equal(stateDigest(ledger, nodeLedger).stateRoot, rootBefore);
});

test("confirmed TRANSFER spends vouchers without accounting them to inactive or DEVIANT nodes", async (t) => {
  for (const scenario of ["missing-node", "deviant-node"]) {
    await t.test(scenario, async () => {
      const ledger = createMarketLedger();
      ledger.knownNoteRoots.add("note-root");
      const payoutScriptHex = `5120${"77".repeat(32)}`;
      const stakeTxid = "78".repeat(32);
      const stake = {
        stakeTxid,
        nodePayoutScriptHex: payoutScriptHex,
        stakedAtHeight: 0,
        unstakeRequestedHeight: null,
        unstakeCompleted: false,
        vouchersOwed: "0",
      };
      const nodeLedger = {
        ruleVersions: RULE_VERSIONS,
        stakes: new Map([[stakeTxid, stake]]),
        digests: [{ stakeTxid, height: 1 }],
        digestIntervalBlocks: 144,
        params: { digestIntervalBlocks: 144 },
        deviantStakeTxidSet: new Set(scenario === "deviant-node" ? [stakeTxid] : []),
        deviantStakeTxids: [],
        firstDigestDivergence: null,
        digestConsensusByHeight: [],
        upgradeVoting: { proposals: [], latestSignals: [], failureCooldowns: [] },
        upgradeRequired: null,
        upgradeStatus: "CURRENT",
        marketOpenedAtHeight: null,
        marketCandidateSinceHeight: null,
      };
      associateNodeLedgerRootCache(ledger, nodeLedger);
      const output = { sats: 0, scriptHex: `5120${"11".repeat(32)}` };
      const envelopeHex = "010203";
      const ciphertextsHex = ["22".repeat(176), "33".repeat(176)];
      const relayScript = scenario === "missing-node" ? `5120${"79".repeat(32)}` : payoutScriptHex;
      const hbody = computeHbody({
        outputs: [{ valueSats: output.sats, script: Bytes.from(output.scriptHex, "hex") }],
        envelope: Bytes.from(envelopeHex, "hex"),
        noteCiphertext: Bytes.concat(ciphertextsHex.map((ciphertext) => Bytes.from(ciphertext, "hex"))),
        relayNodePayoutScriptHex: relayScript,
      });
      const events = [];
      await processTransferTransaction({
        tx: { txid: "89".repeat(32), outputs: [output] },
        payload: {
          type: "TRANSFER",
          root: "note-root",
          creditsSpent: 2,
          hbody: hbody.toString(),
          envelopeHex,
          ciphertextsHex,
          relayNodePayoutScriptHex: relayScript,
        },
        block: { height: 1 },
        txIndex: 0,
        config: {},
        ledger,
        nodeLedger,
        verifyTransfer: async () => ({ valid: true, root: "note-root", nullifiers: [], outputCommitments: ["123"] }),
        events,
      });

      assert.equal(events[0].accepted, true);
      assert.equal(stake.vouchersOwed, "0");
    });
  }
});

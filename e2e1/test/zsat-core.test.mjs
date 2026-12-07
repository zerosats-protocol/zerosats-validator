import test from "node:test";
import fullConfig from "../config.json" with { type: "json" };
import assert from "node:assert/strict";
import {
  createStatusViewFromConsensusState,
  getMintStageView,
  getStatusViewCoreAddresses,
  replayMintBlocks,
  validateTransferProofStatement,
  validateListingProofStatement,
  validateStakeProofStatement,
  validateListingTerms,
  validateMarketBuyPayment,
  validateMultiListingBuyPayment,
  serializeState,
  hashState,
} from "../../packages/zsat-core/src/index.mjs";
import {
  replayMarketBlocksForTesting,
  applyMarketBlockForTesting,
  rollbackMarketBlocksForTesting,
} from "./helpers/market-replay-testing.mjs";
import { replayMarketBlocks as formalReplayMarketBlocks } from "../src/market-chain-replay.mjs";
import { payloadFor } from "../../packages/zsat-core/src/state/market-state.mjs";
import { getMintStageView as getMintStageViewFromE2e } from "../src/mint-pricing.mjs";
import { same } from "../../packages/zsat-core/src/rules/market-validation-utils.mjs";
import { NETWORK_MINT_PARAMETERS } from "../../packages/zsat-core/src/params/consensus.mjs";
import { createMintStatusView } from "../../packages/zsat-core/src/status-view.mjs";
import { createMarketLedger } from "../../packages/zsat-core/src/state/market-ledger.mjs";
import { createNodeLedger } from "../../packages/zsat-core/src/state/node-ledger.mjs";
import {
  assertSupplyBalance,
  rememberNoteRoot,
  stateDigest,
} from "../../packages/zsat-core/src/state/market-state.mjs";
import { MAX_KNOWN_NOTE_ROOT_AGE_BLOCKS } from "../../packages/zsat-core/src/params/consensus.mjs";
import { processTransferTransaction } from "../../packages/zsat-core/src/state/market-replay-transfer.mjs";
import { Bytes } from "../../packages/zsat-core/src/encoding/bytes.mjs";
import { computeHbody } from "../../packages/zsat-core/src/encoding/hbody.mjs";
import { computeNoteTreeRoot } from "../../packages/zsat-core/src/rules/note-tree.mjs";
import {
  getStatusViewCoreAddresses as getE2eCoreAddresses,
  createStatusViewFromConsensusState as createE2eStatusView,
} from "../src/status-view.mjs";
import {
  getStatusViewCoreAddresses as getWalletApiCoreAddresses,
  createStatusViewFromConsensusState as createWalletApiStatusView,
} from "../wallet-api/index.mjs";
import { createStatusViewFromConsensusState as createBrowserStatusView } from "../src/consensus-browser.mjs";

test("core transfer proof statement binds every public policy signal", () => {
  const payload = {
    hbody: "2",
    root: "7",
    creditsSpent: 1,
    ciphertextsHex: ["00".repeat(176), "11".repeat(176)],
  };
  const signals = ["1", "2", "3", "4", "4", "7", "0", "0", "1", "0", "0", "2"];

  assert.deepEqual(validateTransferProofStatement({ payload, signals }), {
    root: "7",
    nullifiers: ["1", "2"],
    outputCommitments: ["3", "4"],
  });
  assert.throws(
    () =>
      validateTransferProofStatement({
        payload,
        signals: [...signals.slice(0, 5), "8", ...signals.slice(6)],
      }),
    /TRANSFER proof root mismatch/,
  );
});

test("core listing and stake statements bind their protocol-specific signals", () => {
  const common = {
    hbody: "2",
    noteRoot: "7",
    changeCiphertextHex: "ab".repeat(176),
  };
  const listing = validateListingProofStatement({
    payload: { ...common, vPubOutAtomic: "9" },
    signals: ["1", "2", "3", "4", "4", "7", "0", "9", "0", "1", "9", "2"],
  });
  const stake = validateStakeProofStatement({
    payload: { ...common, stakeAtomic: "9", vPubOutAtomic: "9" },
    signals: ["1", "2", "3", "4", "4", "7", "0", "9", "0", "1", "9", "2"],
  });

  assert.equal(listing.publicBurnAtomic, "9");
  assert.equal(stake.noteRoot, "7");
  assert.throws(
    () =>
      validateStakeProofStatement({
        payload: { ...common, stakeAtomic: "9", vPubOutAtomic: "0" },
        signals: ["1", "2", "3", "4", "4", "7", "0", "9", "0", "1", "9", "2"],
      }),
    /STAKE vPubOutAtomic does not match the proven stake amount/,
  );
  assert.throws(
    () =>
      validateStakeProofStatement({
        payload: { ...common, stakeAtomic: "9" },
        signals: ["1", "2", "3", "4", "4", "7", "0", "8", "0", "1", "9", "2"],
      }),
    /STAKE proof asset or vPub mismatch/,
  );
});

test("core owns listing and BUY rejection decisions", () => {
  const listing = validateListingTerms({
    payload: {},
    outputs: [],
    config: { market: {} },
    ruleVersion: 1,
  });
  const buy = validateMarketBuyPayment({
    payload: {},
    tx: { outputs: [] },
    listing: { id: "ab", lots: [] },
    config: { market: {} },
  });
  const multiBuy = validateMultiListingBuyPayment({
    payload: {},
    tx: { outputs: [] },
    listings: new Map(),
    config: { market: {} },
  });

  assert.deepEqual(listing, {
    valid: false,
    reason: "LIST lot count must be in [1, 20]",
  });
  assert.match(buy.reason, /BUY anchor count must be between 1 and 20/);
  assert.match(multiBuy.reason, /BUY anchor count must be between 1 and 20/);
});

test("core mint stage view reports canonical production segments and current sales", () => {
  const regtestMintParameters = NETWORK_MINT_PARAMETERS.regtest;
  const firstAtomicPastBoundary = regtestMintParameters.stageShares + 1;
  const view = getMintStageView(firstAtomicPastBoundary, {
    stage_shares: regtestMintParameters.stageShares,
    max_shares: regtestMintParameters.totalShares,
  });

  assert.equal(view.stages.length, 21);
  assert.deepEqual(view.stages[0], {
    stage: 1,
    priceSatsPerZsat: 10,
    priceSatsPerShare: 90_000,
  });
  assert.deepEqual(view.stages[1], {
    stage: 2,
    priceSatsPerZsat: 11,
    priceSatsPerShare: 99_000,
  });
  assert.equal(view.currentStage, 2);
  assert.equal(view.soldInCurrentStage, 1);
  assert.equal(view.totalSold, firstAtomicPastBoundary);
  assert.deepEqual(
    getMintStageViewFromE2e(firstAtomicPastBoundary, {
      stage_shares: regtestMintParameters.stageShares,
      max_shares: regtestMintParameters.totalShares,
    }),
    view,
  );
});

test("core status view reads designated addresses from production parameters", () => {
  const addresses = getStatusViewCoreAddresses("regtest");

  assert.deepEqual(addresses, {
    privacyAddress: "bcrt1pnc76necrfu5jjv786mmf60aj6ydxspr8tls8kdy0uue4naup3dsqrm5ccz",
    voucherWalletAddress: "bcrt1q0npz79flyaq4s5pgny9r0al3vhm4c7zftvar8r",
  });
  assert.deepEqual(getE2eCoreAddresses("regtest"), addresses);
  assert.deepEqual(getWalletApiCoreAddresses("regtest"), addresses);
  assert.throws(() => getStatusViewCoreAddresses(), /config\.protocol\.network must name a supported network/);
  assert.throws(() => getStatusViewCoreAddresses("mainnet"), /not configured/);
  assert.deepEqual(getStatusViewCoreAddresses("signet"), {
    privacyAddress: "tb1pkzvqu3tgz38ztkxefq4cumr599e2uqn8r8vtsda3fzhunnq66fqqv0c30u",
    voucherWalletAddress: "tb1q4cem8nq7dpd00txr8u54q69ne3jgayeh33zy9slhxscgzwxwu5vsm6nlk0",
  });
  assert.throws(
    () =>
      createStatusViewFromConsensusState({
        state: {},
        config: { protocol: {}, mint: {} },
        height: 0,
      }),
    /config\.protocol\.network must name a supported network/,
  );
  assert.throws(
    () =>
      createStatusViewFromConsensusState({
        state: {},
        config: { mint: {} },
        height: 0,
      }),
    /config\.protocol\.network must name a supported network/,
  );
  assert.throws(
    () =>
      createStatusViewFromConsensusState({
        state: {},
        config: { protocol: { network: "mainnet" }, mint: {} },
        height: 0,
      }),
    /mint start height is not frozen for mainnet/,
  );
  assert.deepEqual(NETWORK_MINT_PARAMETERS.mainnet, {
    ...NETWORK_MINT_PARAMETERS.mainnet,
    treasuryAddress: "",
    voucherPoolAddress: "",
  });
});

test("status view rejects an unfrozen mainnet MINT start", () => {
  assert.throws(() => createMintStatusView({ state: {}, height: 0, network: "mainnet" }), {
    name: "TypeError",
    message: "mint start height is not frozen for mainnet",
  });
});

test("typed consensus equality compares values independent of object key insertion order", () => {
  assert.equal(same({ a: 1, b: [2n, "3"] }, { b: [2n, "3"], a: 1 }), true);
  assert.equal(same([1, "1"], ["1", 1]), false);
  assert.equal(same({ n: 1 }, { n: "1" }), false);
});

test("core status view derives stage totals from consensus state", () => {
  const view = createStatusViewFromConsensusState({
    state: { mintedShares: 901, mintCloseHeight: 1039 },
    config: { protocol: { network: "regtest" }, mint: {} },
    height: 1042,
  });

  assert.equal(view.height, 1042);
  assert.equal(view.mint.closeHeight, 1039);
  // 100 shares per stage: share 901 is the second share of stage 10.
  assert.equal(view.mint.currentStage, 10);
  assert.equal(view.mint.soldInCurrentStage, 1);
  assert.equal(view.mint.totalSold, 901);
  assert.equal(view.voucherWalletAddress, getStatusViewCoreAddresses("regtest").voucherWalletAddress);
  assert.equal(view.privacyAddress, "bcrt1pnc76necrfu5jjv786mmf60aj6ydxspr8tls8kdy0uue4naup3dsqrm5ccz");
  assert.equal(view.voucherWalletAddress, "bcrt1q0npz79flyaq4s5pgny9r0al3vhm4c7zftvar8r");
  assert.deepEqual(
    createE2eStatusView({
      state: { mintedShares: 901, mintCloseHeight: 1039 },
      config: { protocol: { network: "regtest" }, mint: {} },
      height: 1042,
    }),
    view,
  );
  assert.deepEqual(
    createWalletApiStatusView({
      state: { mintedShares: 901, mintCloseHeight: 1039 },
      config: { protocol: { network: "regtest" }, mint: {} },
      height: 1042,
    }),
    view,
  );
  assert.deepEqual(
    createBrowserStatusView({
      state: { mintedShares: 901, mintCloseHeight: 1039 },
      config: { protocol: { network: "regtest" }, mint: {} },
      height: 1042,
    }),
    view,
  );
});

test("core applies one block and rolls a multi-block replay back to the exact prior root", async () => {
  const config = {
    mint: {},
    market: { opening_price_fallback_unit_price: 10 },
  };
  const blocks = [
    { height: 0, transactions: [] },
    { height: 1, transactions: [] },
  ];
  const fullReplay = await replayMarketBlocksForTesting({ blocks, config });
  const applied = await applyMarketBlockForTesting({ block: blocks[0], config });
  const rolledBack = await rollbackMarketBlocksForTesting({
    blocks,
    rollbackToHeight: 0,
    config,
  });

  assert.equal(applied.stateRoot, fullReplay.stateRoots[0].stateRoot);
  assert.equal(rolledBack.stateRoot, fullReplay.stateRoots[0].stateRoot);
});

test("incremental replay clones caller ledgers and rollback then reapply matches a fresh replay", async () => {
  const config = {
    mint: {},
    market: { opening_price_fallback_unit_price: 10 },
  };
  const baseline = await replayMarketBlocksForTesting({ blocks: [], config });
  const initialLedger = baseline.ledger;
  const initialNodeLedger = baseline.nodeLedger;
  const ledgerSnapshot = structuredClone(initialLedger);
  const nodeLedgerSnapshot = structuredClone(initialNodeLedger);
  const block = { height: 0, transactions: [] };
  const applied = await applyMarketBlockForTesting({
    block,
    config,
    initialLedger,
    initialNodeLedger,
  });
  const rolledBack = await rollbackMarketBlocksForTesting({
    blocks: [block],
    rollbackToHeight: -1,
    config,
    initialLedger,
    initialNodeLedger,
  });
  const reapplied = await applyMarketBlockForTesting({
    block,
    config,
    initialLedger: rolledBack.ledger,
    initialNodeLedger: rolledBack.nodeLedger,
  });
  const fromScratch = await replayMarketBlocksForTesting({ blocks: [block], config });

  assert.equal(reapplied.stateRoot, fromScratch.stateRoot);
  assert.equal(applied.stateRoot, fromScratch.stateRoot);
  assert.deepEqual(initialLedger, ledgerSnapshot);
  assert.deepEqual(initialNodeLedger, nodeLedgerSnapshot);
});

test("incremental apply reuses immutable prior undo records without mutating the caller history", async () => {
  const config = {
    mint: {},
    market: { opening_price_fallback_unit_price: 10 },
  };
  const firstBlock = await applyMarketBlockForTesting({
    block: { height: 0, transactions: [] },
    config,
  });
  const firstUndoRecord = firstBlock.ledger.__marketUndoHistory[0];
  const nextBlock = await applyMarketBlockForTesting({
    block: { height: 1, transactions: [] },
    config,
    initialLedger: firstBlock.ledger,
    initialNodeLedger: firstBlock.nodeLedger,
  });

  assert.equal(firstBlock.ledger.__marketUndoHistory.length, 1);
  assert.equal(nextBlock.ledger.__marketUndoHistory.length, 2);
  assert.strictEqual(nextBlock.ledger.__marketUndoHistory[0], firstUndoRecord);
});

test("market undo restores block-start state and root in reverse block order", async () => {
  const config = {
    mint: {},
    market: { opening_price_fallback_unit_price: 10 },
  };
  const blocks = [
    { height: 0, transactions: [] },
    { height: 1, transactions: [] },
  ];
  const emptyReplay = await replayMarketBlocksForTesting({ blocks: [], config });
  const applied = await replayMarketBlocksForTesting({ blocks, config });
  const firstBlockReplay = await replayMarketBlocksForTesting({
    blocks: [blocks[0]],
    config,
  });
  const rolledBack = await rollbackMarketBlocksForTesting({
    blocks,
    rollbackToHeight: -1,
    config,
    initialLedger: applied.ledger,
    initialNodeLedger: applied.nodeLedger,
  });
  const reapplied = await applyMarketBlockForTesting({
    block: blocks[1],
    config,
    initialLedger: firstBlockReplay.ledger,
    initialNodeLedger: firstBlockReplay.nodeLedger,
  });
  const rolledBackOne = await rollbackMarketBlocksForTesting({
    blocks,
    rollbackToHeight: 0,
    config,
    initialLedger: applied.ledger,
    initialNodeLedger: applied.nodeLedger,
  });
  const reappliedAfterUndo = await applyMarketBlockForTesting({
    block: blocks[1],
    config,
    initialLedger: rolledBackOne.ledger,
    initialNodeLedger: rolledBackOne.nodeLedger,
  });

  assert.equal(rolledBack.stateRoot, emptyReplay.stateRoot);
  // The undo baseline is replay bookkeeping (absent when no block was replayed), not ledger state.
  const { __marketUndoBase: rolledBackUndoBase, ...rolledBackLedger } = rolledBack.ledger;
  assert.equal(rolledBackUndoBase.firstHeight, 0);
  assert.deepEqual(rolledBackLedger, emptyReplay.ledger);
  assert.deepEqual(rolledBack.nodeLedger, emptyReplay.nodeLedger);
  assert.equal(reapplied.stateRoot, applied.stateRoot);
  assert.equal(reappliedAfterUndo.stateRoot, applied.stateRoot);
});

test("canonical state roots sort keys, encode BigInt, and match the golden vector", () => {
  const first = { z: 2, a: 1n, flag: true, none: null };
  const second = { none: null, flag: true, a: 1n, z: 2 };
  assert.equal(
    Buffer.from(serializeState(first)).toString("hex"),
    "08040000000501000000610401000000310504000000666c61670205040000006e6f6e650005010000007a030100000032",
  );
  assert.equal(hashState(first), "118104bd09b500c17f78556caf481049fd39757d7038626d349dbb93c062537d");
  assert.equal(hashState(first), hashState(second));
  assert.throws(() => serializeState({ omitted: undefined }), /undefined is not valid/);
  assert.throws(() => serializeState({ café: 1 }), /object keys must be ASCII/);
});

test("market state roots commit node payout script and lot confirmation position", () => {
  const ledger = createMarketLedger();
  ledger.noteTreeRoot = "0";
  ledger.listings.set("aa", {
    id: "aa",
    sellerRefundPk: "1",
    sellerRefundViewPkHex: "11".repeat(32),
    nodePayoutScriptHex: "51",
    rulesVersion: 1,
    ruleSnapshot: null,
    lots: [
      {
        lotIndex: 0,
        valueAtomic: "1",
        priceSats: 100_000n,
        unitPriceSats: 10,
        anchorScriptHex: "51",
        anchorOutpoint: { txid: "bb", vout: 0 },
        status: "open",
        spendingTxid: null,
        noteCommitment: null,
        refundCause: null,
        confirmedHeight: 7,
        confirmedTxIndex: 3,
      },
    ],
  });
  const nodeLedger = {
    stakes: new Map(),
    digests: [],
    firstDigestDivergence: null,
    marketOpenedAtHeight: null,
    marketCandidateSinceHeight: null,
    upgradeVoting: {
      proposals: [],
      activeByChannel: { normal: null, emergency: null },
    },
  };
  const baseline = stateDigest(ledger, nodeLedger).stateRoot;
  const withDifferentNode = structuredClone(ledger);
  withDifferentNode.listings.get("aa").nodePayoutScriptHex = "52";
  assert.notEqual(stateDigest(withDifferentNode, nodeLedger).stateRoot, baseline);
  const withDifferentHeight = structuredClone(ledger);
  withDifferentHeight.listings.get("aa").lots[0].confirmedHeight = 8;
  assert.notEqual(stateDigest(withDifferentHeight, nodeLedger).stateRoot, baseline);
  const withDifferentIndex = structuredClone(ledger);
  withDifferentIndex.listings.get("aa").lots[0].confirmedTxIndex = 4;
  assert.notEqual(stateDigest(withDifferentIndex, nodeLedger).stateRoot, baseline);
});

test("stake sparse leaves ignore embedded DIGEST history because digests have their own MMR", () => {
  const ledger = createMarketLedger();
  ledger.noteTreeRoot = "0";
  const stakeTxid = "ab".repeat(32);
  const stake = {
    stakeTxid,
    stakeAtomic: "1000",
    stakedAtHeight: 1,
    unstakeRequestedHeight: null,
    unstakeCompleted: false,
    digests: [{ stakeTxid, height: 1, stateRoot: "11".repeat(32) }],
  };
  const nodeLedger = {
    stakes: new Map([[stakeTxid, stake]]),
    digests: [{ stakeTxid, height: 1, stateRoot: "11".repeat(32) }],
    firstDigestDivergence: null,
    marketOpenedAtHeight: null,
    marketCandidateSinceHeight: null,
    upgradeVoting: { proposals: [], activeByChannel: { normal: null, emergency: null } },
  };
  const rootWithOneEmbeddedDigest = stateDigest(ledger, nodeLedger).stateRoot;
  stake.digests.push({ stakeTxid, height: 2, stateRoot: "22".repeat(32) });
  assert.equal(stateDigest(ledger, nodeLedger).stateRoot, rootWithOneEmbeddedDigest);
});

test("known note roots age from their last current block and current root remains usable", async () => {
  const ledger = createMarketLedger();
  const nodeLedger = {
    stakes: new Map(),
    digests: [],
    firstDigestDivergence: null,
  };
  ledger.noteCommitments.push("101");
  ledger.noteTreeRoot = await computeNoteTreeRoot(ledger.noteCommitments);
  const oldRoot = ledger.noteTreeRoot;
  rememberNoteRoot(ledger, 1);
  const rootWithKnownHistory = stateDigest(ledger, nodeLedger);
  const knownRootSet = ledger.knownNoteRoots;
  const knownRootHeightMap = ledger.knownNoteRootHeights;
  assert.deepEqual([...ledger.knownNoteRoots], [oldRoot]);

  const replacementHeight = 10;
  ledger.noteCommitments.push("102");
  ledger.noteTreeRoot = await computeNoteTreeRoot(ledger.noteCommitments);
  const newRoot = ledger.noteTreeRoot;
  rememberNoteRoot(ledger, replacementHeight);
  assert.strictEqual(ledger.knownNoteRoots, knownRootSet);
  assert.strictEqual(ledger.knownNoteRootHeights, knownRootHeightMap);
  assert.deepEqual([...ledger.knownNoteRoots], [oldRoot, newRoot]);
  assert.notEqual(stateDigest(ledger, nodeLedger).stateRoot, rootWithKnownHistory.stateRoot);
  for (let height = replacementHeight + 1; height <= replacementHeight + MAX_KNOWN_NOTE_ROOT_AGE_BLOCKS + 1; height++) {
    rememberNoteRoot(ledger, height);
    if (height === replacementHeight + MAX_KNOWN_NOTE_ROOT_AGE_BLOCKS) {
      assert.equal(ledger.knownNoteRoots.has(oldRoot), true);
      assert.equal(ledger.knownNoteRoots.has(newRoot), true);
    }
    if (height === replacementHeight + MAX_KNOWN_NOTE_ROOT_AGE_BLOCKS + 1) {
      assert.equal(ledger.knownNoteRoots.has(oldRoot), false);
      assert.equal(ledger.knownNoteRoots.has(newRoot), true);
    }
  }
  assert.equal(ledger.knownNoteRoots.has(oldRoot), false);
  assert.equal(ledger.knownNoteRoots.has(newRoot), true);

  const outputs = [{ sats: 0, scriptHex: "51" }];
  const envelopeHex = "";
  const ciphertextsHex = ["00".repeat(176), "11".repeat(176)];
  const hbody = computeHbody({
    outputs: [{ valueSats: 0, script: Bytes.from("51", "hex") }],
    envelope: Bytes.from(envelopeHex, "hex"),
    noteCiphertext: Bytes.concat(ciphertextsHex.map((hex) => Bytes.from(hex, "hex"))),
  });
  const events = [];
  const result = await processTransferTransaction({
    tx: { txid: "transfer", outputs },
    payload: {
      type: "TRANSFER",
      root: newRoot,
      hbody: hbody.toString(),
      envelopeHex,
      ciphertextsHex,
    },
    block: { height: replacementHeight + MAX_KNOWN_NOTE_ROOT_AGE_BLOCKS + 1 },
    txIndex: 0,
    config: {},
    ledger,
    verifyTransfer: async () => ({
      valid: true,
      root: newRoot,
      nullifiers: [],
      outputCommitments: ["123"],
    }),
    events,
  });
  assert.equal(result, true);
  assert.equal(events[0].accepted, true);
  assert.equal(events[0].root, newRoot);
  const staleRootEvents = [];
  await processTransferTransaction({
    tx: { txid: "stale-transfer", outputs },
    payload: {
      type: "TRANSFER",
      root: oldRoot,
      hbody: hbody.toString(),
      envelopeHex,
      ciphertextsHex,
    },
    block: { height: replacementHeight + MAX_KNOWN_NOTE_ROOT_AGE_BLOCKS + 1 },
    txIndex: 1,
    config: {},
    ledger,
    verifyTransfer: async () => {
      throw new Error("stale root must be rejected before proof verification");
    },
    events: staleRootEvents,
  });
  assert.equal(staleRootEvents[0].accepted, false);
  assert.equal(staleRootEvents[0].reason, "TRANSFER uses an unknown note root");
  ledger.noteTreeRoot = "later-root";
  rememberNoteRoot(ledger, replacementHeight + MAX_KNOWN_NOTE_ROOT_AGE_BLOCKS + 2);
  for (
    let height = replacementHeight + MAX_KNOWN_NOTE_ROOT_AGE_BLOCKS + 3;
    height <= replacementHeight + MAX_KNOWN_NOTE_ROOT_AGE_BLOCKS * 2 + 3;
    height++
  ) {
    rememberNoteRoot(ledger, height);
  }
  assert.equal(ledger.knownNoteRoots.has("new-root"), false);

  const config = {
    mint: {},
    market: { opening_price_fallback_unit_price: 10 },
  };
  const baseline = await replayMarketBlocksForTesting({ blocks: [], config });
  const orphanBranch = await replayMarketBlocksForTesting({
    blocks: [],
    config,
    initialNoteCommitments: ["1234567"],
  });
  const orphanRoot = orphanBranch.ledger.noteTreeRoot;
  assert.equal(orphanBranch.ledger.knownNoteRoots.has(orphanRoot), true);
  const rolledBack = await rollbackMarketBlocksForTesting({
    blocks: [],
    rollbackToHeight: 0,
    config,
    initialLedger: baseline.ledger,
    initialNodeLedger: baseline.nodeLedger,
  });
  assert.equal(rolledBack.ledger.knownNoteRoots.has(orphanRoot), false);
});

test("supply invariant requires every atomic unit to be pending, circulating, burned, or locked", () => {
  const balanced = {
    mintedAtomic: 100n,
    pendingClaimAtomic: 20n,
    circulatingAtomic: 30n,
    burnedAtomic: 10n,
    lockedAtomic: 40n,
  };
  assert.doesNotThrow(() => assertSupplyBalance(balanced, 7));
  assert.throws(() => assertSupplyBalance({ ...balanced, lockedAtomic: 39n }, 7), /invariant failed at block 7/);
  assert.throws(
    () => assertSupplyBalance({ ...balanced, shieldedPoolAtomic: 31n }, 7),
    /shielded pool invariant failed/,
  );
  assert.doesNotThrow(() => assertSupplyBalance({ ...balanced, shieldedPoolAtomic: 30n }, 7));
});

test("shielded pool balance is committed to the consensus state root", async () => {
  const replay = await replayMarketBlocksForTesting({
    blocks: [],
    config: { mint: {}, market: { opening_price_fallback_unit_price: 10 } },
  });
  const ledger = replay.ledger;
  ledger.mintedAtomic = 100n;
  ledger.circulatingAtomic = 100n;
  ledger.shieldedPoolAtomic = 40n;
  ledger.noteTreeRoot = "0";
  const nodeLedger = replay.nodeLedger;
  const firstRoot = stateDigest(ledger, nodeLedger).stateRoot;
  ledger.shieldedPoolAtomic = 41n;
  assert.notEqual(stateDigest(ledger, nodeLedger).stateRoot, firstRoot);
});

test("formal replay engines accept empty current-format input", async () => {
  const marketReplay = await formalReplayMarketBlocks({ blocks: [], config: fullConfig });
  const mintReplay = await replayMintBlocks({ blocks: [], config: fullConfig });
  assert.deepEqual(marketReplay.events, []);
  assert.deepEqual(mintReplay.transactions, []);
});

test("mint-only and full replay entry points share one state machine and roots", async () => {
  const blocks = [
    { height: 0, blockHash: "00".repeat(32), transactions: [] },
    { height: 1, blockHash: "11".repeat(32), transactions: [] },
  ];
  const full = await formalReplayMarketBlocks({ blocks, config: fullConfig, claimAware: true });
  const mintOnly = await replayMintBlocks({ blocks, config: fullConfig });
  assert.equal(mintOnly.stateRoot, full.stateRoot);
  assert.deepEqual(mintOnly.stateRoots, full.stateRoots);
});

test("opening market price rejects a missing configured fallback", async () => {
  await assert.rejects(
    formalReplayMarketBlocks({
      blocks: [],
      config: { ...fullConfig, market: { ...fullConfig.market, opening_price_fallback_unit_price: undefined } },
    }),
    /opening_price_fallback_unit_price is required by formal consensus parameters/,
  );
});

test("formal decoder records malformed ZSAT payloads", () => {
  const decoded = payloadFor({ zsat_payload_hex: "5a53415401010003", carrierInputIndex: 0 }, [
    { prevout: { scriptHex: `5120${"11".repeat(32)}` } },
  ]);
  assert.equal(decoded.type, "LIST");
  assert.match(decoded.invalidReason, /invalid ZSAT payload/);
});

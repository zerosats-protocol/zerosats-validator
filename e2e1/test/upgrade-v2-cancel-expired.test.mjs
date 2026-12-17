// A lot listed before rule version 2 activates becomes upgrade_expired at H (docs/rules/zsat-rules-v2.md, "Listings
// made before H"), and its seller cancels it after H for the full value. Everything runs through the real code: the
// real LIST builder with a real listing proof before H, replay with the real proof verifier across H, the node's real
// /status-view and the wallet's buildStatusView, and the real CANCEL builders after H. Live bug of 2026-11-25: the
// status view dropped upgrade_expired lots and buildCancel refused them, so sellers could neither see nor cancel them.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { TaprootControlBlock, Transaction } from "@scure/btc-signer";
import { pubSchnorr } from "@scure/btc-signer/utils.js";
import { buildPoseidon } from "circomlibjs";
import { ANCHOR_REFUND_SATS_PER_SHARE, REFUND_RHO_DOMAIN } from "../../packages/zsat-core/src/params/consensus.mjs";
import { implementedUpgradeRuleHash } from "../../packages/zsat-core/src/params/upgrade-rule-hashes.mjs";
import { createMarketLedger } from "../../packages/zsat-core/src/state/market-ledger.mjs";
import { deriveMarketNote } from "../../packages/zsat-core/src/rules/market-note.mjs";
import { buildStatusView } from "../../packages/zsat-core/src/status-view-raw.mjs";
import { inlineCarrierPayloadOfWitness } from "../../packages/zsat-core/src/encoding/script-validation.mjs";
import {
  advanceUpgradeVoting,
  createUpgradeVotingState,
  observeUpgradeDigest,
} from "../../packages/zsat-core/src/state/upgrade-voting.mjs";
import { computeNoteCommitment } from "../src/exp2/note-encryption.mjs";
import { createListingSpendProof } from "../src/listing-proof.mjs";
import { createFormalReplayCallbacks } from "../src/formal-replay-callbacks.mjs";
import { buildCancel, buildList, prepareList, setWalletNetwork } from "../wallet-api/index.mjs";
import { buildBrowserCancel } from "../wallet-api/market-cancel.mjs";
import { statusViewRawView } from "../node-api/views.mjs";
import { replayMarketBlocksForTesting } from "./helpers/market-replay-testing.mjs";
import { withSyntheticPayloadCarriers } from "./helpers/payload-carrier-fixture.mjs";
import { ruleVersionsFor } from "../../packages/zsat-core/src/params/rule-versions.mjs";

const RULE_VERSIONS = ruleVersionsFor("regtest");

setWalletNetwork("regtest");

const H = 2_116;
const LIST_HEIGHT = H - 20; // before the wallet quiet period [H - 12, H), in which wallets build no LIST
const CANCEL_HEIGHT = H + 3;
const REF_HEIGHT = LIST_HEIGHT - 10;
const PRICE = 120;
const INPUT_VALUE_ATOMIC = 200_000_000_000_000_000n;
const LOT_VALUE_ATOMIC = "100000000000000000";
const SOURCE_SCRIPT_HEX = `0014${"44".repeat(20)}`;
const secret = (byte) => Uint8Array.from({ length: 32 }, (_, index) => (index === 31 ? byte : 0));
const CARRIER_KEY_HEX = Buffer.from(pubSchnorr(secret(32))).toString("hex");
const ANCHOR_KEY_HEX = Buffer.from(pubSchnorr(secret(31))).toString("hex");

// Upgrade voting with this release's v2 locked in for activation at H (9 of 10 stakes signalled at height 100).
function lockedV2NodeLedger() {
  const stakes = new Map();
  const digests = [];
  for (let index = 0; index < 10; index += 1) {
    const stakeTxid = index.toString(16).padStart(64, "0");
    stakes.set(stakeTxid, { stakeTxid, stakedAtHeight: 0, unstakeRequestedHeight: null, unstakeCompleted: false });
    digests.push({ stakeTxid, height: 100 });
  }
  const voting = {
    stakes,
    params: { digestIntervalBlocks: 100_000 },
    digests,
    deviantStakeTxids: [],
    ruleVersions: RULE_VERSIONS,
    upgradeVoting: createUpgradeVotingState(),
    network: "regtest",
  };
  const signal = { V: 2, H, rule_hash: implementedUpgradeRuleHash(2) };
  for (let index = 0; index < 9; index += 1) {
    observeUpgradeDigest(voting, { stakeTxid: index.toString(16).padStart(64, "0"), height: 100, signal });
  }
  advanceUpgradeVoting(voting, 100 + 1_007);
  assert.equal(voting.upgradeVoting.proposals[0].status, "LOCKED_IN");
  return {
    ruleVersions: RULE_VERSIONS,
    stakes: new Map(),
    params: { digestIntervalBlocks: 100_000 },
    digests: [],
    digestConsensusByHeight: [],
    deviantStakeTxids: [],
    firstDigestDivergence: null,
    marketOpenedAtHeight: null,
    marketCandidateSinceHeight: null,
    upgradeVoting: voting.upgradeVoting,
    upgradeRequired: voting.upgradeRequired,
    upgradeStatus: voting.upgradeStatus,
    network: "regtest",
  };
}

// The seller's real LIST: one lot at PRICE, proved with the local test proving key and built by buildList for a
// confirmation at LIST_HEIGHT under rule version 1.
async function sellerList(config) {
  const verificationKey = JSON.parse(
    await readFile(new URL("../build/transfer2x2-referral/verification_key.json", import.meta.url), "utf8"),
  );
  const poseidon = await buildPoseidon();
  const spendSecret = "12345";
  const ownerPk = poseidon.F.toObject(poseidon([BigInt(spendSecret)])).toString();
  const inputNote = { assetId: "0", value: INPUT_VALUE_ATOMIC.toString(), credits: "2", rho: "777", s: "888" };
  const inputCommitment = await computeNoteCommitment(poseidon, inputNote, ownerPk);
  const lots = [{ valueAtomic: LOT_VALUE_ATOMIC, unitPriceSats: PRICE }];
  const args = {
    lots,
    noteRoot: "1",
    changeCiphertextHex: "01".repeat(176),
    sellerRefundPk: "123",
    sellerRefundViewPkHex: "02".repeat(32),
    sellerRecognitionCiphertextHex: "03".repeat(176),
    fundingUtxos: [{ txid: "51".repeat(32), index: 0, scriptHex: SOURCE_SCRIPT_HEX, amountSats: "1000000" }],
    carrierFundingUtxo: { txid: "52".repeat(32), index: 0, scriptHex: SOURCE_SCRIPT_HEX, amountSats: "100000" },
    carrierSigningPubKeyHex: CARRIER_KEY_HEX,
    anchorSigningPubKeyHex: ANCHOR_KEY_HEX,
    feeRateSatVb: 1,
    feeMode: "self",
    refHeight: REF_HEIGHT,
    statusView: {
      ruleVersion: 1,
      upgrade: { status: "CURRENT", quietPeriod: false },
      height: LIST_HEIGHT - 2,
      config,
      proofKeys: { listing: verificationKey },
      market: {
        open: true,
        currentPrice: PRICE,
        priceHistory: [{ height: REF_HEIGHT, price: PRICE }],
        allowedRefHeights: [REF_HEIGHT],
      },
    },
  };
  const prepared = await prepareList(args);
  const fixtureRoot = new URL("./fixtures/wallet-view-scan/", import.meta.url);
  const proof = await createListingSpendProof({
    request: {
      spendNoteOverride: { ...inputNote, commitment: inputCommitment },
      spendOwnerPkOverride: ownerPk,
      spendSecretOverride: spendSecret,
      spendAdditionalIndex: 0,
      seedHex: "51".repeat(32),
      changeViewKeyIndex: 1,
      refundViewKeyIndex: 2,
      usedViewKeyIndexes: [],
      shareTableAtomic: lots.map((lot) => lot.valueAtomic),
      sharePricesSats: lots.map((lot) => lot.unitPriceSats),
      currentPrice: PRICE,
      refHeight: REF_HEIGHT,
      outputs: prepared.outputs.map((row) => ({ sats: row.amountSats, scriptHex: row.scriptHex })),
    },
    configPath: new URL("../config.json", import.meta.url).pathname,
    chainReportPath: new URL("listing-chain-report.json", fixtureRoot).pathname,
    fixtureDir: new URL("../fixtures/", import.meta.url).pathname,
    sourceMintKeysPath: new URL("listing-source-keys.json", fixtureRoot).pathname,
    priorTransferPaths: [],
    spendTransferPath: null,
    additionalPriorCommitments: [inputCommitment],
    wasmPath: new URL(
      "../build/transfer2x2-referral/transfer2x2-referral_js/transfer2x2-referral.wasm",
      import.meta.url,
    ).pathname,
    zkeyPath: new URL("../build/transfer2x2-referral/transfer2x2-referral-local-test.zkey", import.meta.url).pathname,
    verificationKeyPath: new URL("../build/transfer2x2-referral/verification_key.json", import.meta.url).pathname,
  });
  const draft = await buildList({
    ...args,
    noteRoot: proof.payload.noteRoot,
    changeCiphertextHex: proof.payload.changeCiphertextHex,
    sellerRefundPk: proof.payload.sellerRefundPk,
    sellerRefundViewPkHex: proof.payload.sellerRefundViewPkHex,
    sellerRecognitionCiphertextHex: proof.payload.sellerRecognitionCiphertextHex,
    listingProof: proof.payload.listingProof,
  });
  return { draft, noteRoot: String(proof.payload.noteRoot), sellerRefundPk: String(proof.payload.sellerRefundPk) };
}

// A replay transaction from a built reveal PSBT. The txid of a segwit transaction does not depend on its witnesses,
// so the unsigned reveal already has its final txid. Each input carries its prevout from the PSBT, and the payload
// carrier input gets its real script-path witness (leaf script and control block) with a placeholder signature,
// which replay does not check.
function revealTransaction(psbtBase64, payloadHex) {
  const tx = Transaction.fromPSBT(Buffer.from(psbtBase64, "base64"), { allowUnknownOutputs: true });
  const hex = (bytes) => Buffer.from(bytes).toString("hex");
  const inputs = [];
  for (let index = 0; index < tx.inputsLength; index += 1) {
    const input = tx.getInput(index);
    const row = {
      txid: hex(input.txid),
      vout: input.index,
      prevout: { sats: input.witnessUtxo.amount.toString(), scriptHex: hex(input.witnessUtxo.script) },
    };
    const leaf = input.tapLeafScript?.[0];
    if (leaf) {
      const [controlBlock, scriptWithVersion] = leaf;
      row.witness = [
        "01".repeat(64),
        hex(scriptWithVersion.slice(0, -1)),
        hex(TaprootControlBlock.encode(controlBlock)),
      ];
    }
    inputs.push(row);
  }
  const outputs = [];
  for (let index = 0; index < tx.outputsLength; index += 1) {
    const output = tx.getOutput(index);
    outputs.push({ sats: output.amount, scriptHex: Buffer.from(output.script).toString("hex") });
  }
  return { txid: tx.id, inputs, outputs, marketPayloadHex: payloadHex };
}

function emptyBlocks(from, to) {
  return Array.from({ length: to - from + 1 }, (_, offset) => ({ height: from + offset, transactions: [] }));
}

test("a seller cancels a lot an upgrade expired through the real builders, and replay refunds it in full", async () => {
  const config = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));
  const { draft: listDraft, noteRoot, sellerRefundPk } = await sellerList(config);
  assert.equal(Buffer.from(listDraft.payloadHex, "hex").readUInt16LE(5), 1);
  const listTx = revealTransaction(listDraft.revealPsbt, listDraft.payloadHex);
  const listingTxid = listTx.txid;

  const initialLedger = () => {
    const ledger = createMarketLedger();
    ledger.mintedAtomic = INPUT_VALUE_ATOMIC;
    ledger.circulatingAtomic = INPUT_VALUE_ATOMIC;
    ledger.shieldedPoolAtomic = INPUT_VALUE_ATOMIC;
    ledger.currentPrice = PRICE;
    ledger.priceHistory = [{ height: REF_HEIGHT, price: PRICE }];
    ledger.knownNoteRootHistory = [{ root: noteRoot, height: REF_HEIGHT }];
    ledger.knownNoteRoots = new Set([noteRoot]);
    ledger.knownNoteRootHeights = new Map([[noteRoot, REF_HEIGHT]]);
    return ledger;
  };
  const callbacks = createFormalReplayCallbacks(config);
  const replayOptions = (overrides = {}) => ({
    initialLedger: initialLedger(),
    initialNodeLedger: lockedV2NodeLedger(),
    verifyListing: callbacks.verifyListing,
    ...overrides,
  });
  const rootAt = (result, height) => result.stateRoots.find((row) => row.height === height)?.stateRoot;

  // Replay from the LIST to H: the LIST is accepted under rule version 1, and at H its open lot expires.
  const throughH = await replayMarketBlocksForTesting(
    replayOptions({ blocks: [{ height: LIST_HEIGHT, transactions: [listTx] }, ...emptyBlocks(LIST_HEIGHT + 1, H)] }),
  );
  const listEvent = throughH.events.find((event) => event.type === "LIST");
  assert.equal(listEvent?.accepted, true, listEvent?.reason);
  const lotAtH = throughH.ledger.listings.get(listingTxid).lots[0];
  assert.equal(lotAtH.status, "upgrade_expired");
  assert.equal(throughH.nodeLedger.upgradeVoting.proposals[0].status, "ACTIVE");

  // The node's /status-view still shows the expired lot to its seller, and the wallet's statusView keeps it.
  const tip = CANCEL_HEIGHT - 1;
  const atTip = await replayMarketBlocksForTesting(
    replayOptions({
      blocks: [{ height: LIST_HEIGHT, transactions: [listTx] }, ...emptyBlocks(LIST_HEIGHT + 1, tip)],
    }),
  );
  const raw = statusViewRawView(
    { ledger: atTip.ledger, nodeLedger: atTip.nodeLedger, height: tip, stateRoot: atTip.stateRoot },
    { network: "regtest" },
  );
  assert.equal(raw.ruleVersion, 2);
  const wallet = buildStatusView(JSON.parse(JSON.stringify(raw)), { network: "regtest", config });
  const shown = wallet.market.listings.find((listing) => listing.id === listingTxid);
  assert.deepEqual(
    shown?.lots.map((lot) => [lot.lotIndex, lot.status]),
    [[0, "upgrade_expired"]],
  );

  // The seller cancels after H with the real builders; the browser builder makes the same transaction.
  const cancelArgs = {
    selectedLots: [{ listingTxid, lotIndex: 0 }],
    fundingUtxo: { txid: "53".repeat(32), index: 0, scriptHex: SOURCE_SCRIPT_HEX, amountSats: "100000" },
    carrierSigningPubKeyHex: CARRIER_KEY_HEX,
    anchorSigningPubKeyHex: ANCHOR_KEY_HEX,
    feeRateSatVb: 1,
    statusView: wallet,
  };
  const cancelDraft = buildCancel(cancelArgs);
  assert.equal(buildBrowserCancel(cancelArgs).revealPsbt, cancelDraft.revealPsbt);
  assert.equal(Buffer.from(cancelDraft.payloadHex, "hex").readUInt16LE(5), 2);
  const cancelTx = revealTransaction(cancelDraft.revealPsbt, cancelDraft.payloadHex);
  assert.deepEqual(
    { txid: cancelTx.inputs[0].txid, vout: cancelTx.inputs[0].vout },
    { txid: listingTxid, vout: lotAtH.anchorOutpoint.vout },
  );
  // The anchor's 330 sats go back to the seller's own anchor script.
  assert.deepEqual(cancelTx.outputs[0], { sats: ANCHOR_REFUND_SATS_PER_SHARE, scriptHex: lotAtH.anchorScriptHex });

  // Replay takes each builder's own carrier input as the carrier (no synthetic one is appended), and the inline
  // payload in that input's witness is exactly the payload the builder returned.
  const [carried] = withSyntheticPayloadCarriers([{ height: CANCEL_HEIGHT, transactions: [listTx, cancelTx] }]);
  assert.deepEqual(
    carried.transactions.map((tx) => [tx.inputs.length, tx.carrierInputIndex]),
    [
      [1, 0],
      [2, 1],
    ],
  );
  for (const [tx, payloadHex] of [
    [carried.transactions[0], listDraft.payloadHex],
    [carried.transactions[1], cancelDraft.payloadHex],
  ]) {
    const stack = tx.inputs[tx.carrierInputIndex].witness.map((item) => Uint8Array.from(Buffer.from(item, "hex")));
    const carriedPayload = inlineCarrierPayloadOfWitness(stack);
    assert.ok(carriedPayload, "the carrier witness holds an inline payload");
    assert.equal(Buffer.from(carriedPayload).toString("hex"), payloadHex);
  }

  const blocks = [
    { height: LIST_HEIGHT, transactions: [listTx] },
    ...emptyBlocks(LIST_HEIGHT + 1, CANCEL_HEIGHT - 1),
    { height: CANCEL_HEIGHT, transactions: [cancelTx] },
    { height: CANCEL_HEIGHT + 1, transactions: [] },
  ];
  const whole = await replayMarketBlocksForTesting(replayOptions({ blocks }));
  const cancelEvent = whole.events.find((event) => event.txid === cancelTx.txid);
  assert.equal(cancelEvent?.type, "CANCEL");
  assert.equal(cancelEvent.accepted, true, cancelEvent.reason);
  assert.equal(cancelEvent.outcome, "refunded");
  const lot = whole.ledger.listings.get(listingTxid).lots[0];
  assert.deepEqual([lot.status, lot.refundCause, lot.spendingTxid], ["refunded", "CANCEL", cancelTx.txid]);
  // The full lot value comes back to the seller as a new note: the CANCEL refund note of the whole lot.
  const refundNote = await deriveMarketNote({
    txid: cancelTx.txid,
    lotIndex: 0,
    valueAtomic: LOT_VALUE_ATOMIC,
    ownerPk: sellerRefundPk,
    domain: REFUND_RHO_DOMAIN.toString(),
    listingTxid,
  });
  assert.equal(lot.noteCommitment, refundNote.commitment);
  assert.ok(whole.ledger.noteCommitments.map(String).includes(String(refundNote.commitment)));
  assert.equal(whole.ledger.shieldedPoolAtomic - throughH.ledger.shieldedPoolAtomic, BigInt(LOT_VALUE_ATOMIC));

  // After the CANCEL the listing has nothing left to act on, so the status view omits it.
  const after = statusViewRawView(
    { ledger: whole.ledger, nodeLedger: whole.nodeLedger, height: CANCEL_HEIGHT + 1, stateRoot: whole.stateRoot },
    { network: "regtest" },
  );
  assert.equal(
    after.market.listings.find((listing) => listing.id === listingTxid),
    undefined,
  );

  // The roots of the one-shot replay are the roots of a replay resumed block by block from its own state.
  let state = { ledger: initialLedger(), nodeLedger: lockedV2NodeLedger() };
  for (const block of blocks) {
    const step = await replayMarketBlocksForTesting(
      replayOptions({
        initialLedger: state.ledger,
        initialNodeLedger: state.nodeLedger,
        blocks: [block],
      }),
    );
    assert.match(rootAt(step, block.height), /^[0-9a-f]{64}$/);
    assert.equal(rootAt(step, block.height), rootAt(whole, block.height), `root at ${block.height}`);
    state = { ledger: structuredClone(step.ledger), nodeLedger: structuredClone(step.nodeLedger) };
  }
  assert.equal(rootAt(whole, CANCEL_HEIGHT + 1), whole.stateRoot);
});

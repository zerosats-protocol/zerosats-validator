import test from "node:test";
import { assertSigningPlanMatchesPsbts } from "./helpers/signing-plan-check.mjs";
import assert from "node:assert/strict";
import { x25519 } from "@noble/curves/ed25519.js";
import { pubSchnorr } from "@scure/btc-signer/utils.js";
import { Transaction } from "@scure/btc-signer";
import { createVoucherBuyPayload, decodeMarketPayload } from "../../packages/zsat-core/src/encoding/market-payload.mjs";
import { computeNoteCommitment } from "../../packages/zsat-core/src/rules/note-commitment.mjs";
import { deriveVoucherBuyRho } from "../../packages/zsat-core/src/rules/voucher-buy.mjs";
import { deriveTransferNullifier } from "../../packages/zsat-core/src/rules/transfer-rho.mjs";
import { poseidonHash } from "../../packages/zsat-core/src/rules/note-primitives.mjs";
import { MAX_VOUCHERS_PER_BUY, VOUCHER_PRICE_SATS } from "../../packages/zsat-core/src/params/consensus.mjs";
import { MINT_DURATION_BLOCKS } from "../../packages/zsat-core/src/params/consensus.mjs";
import { computeMintCloseHeight } from "../../packages/zsat-core/src/rules/mint-claim.mjs";
import { deriveVoucherBuyOneTimeKeyFromSeed } from "../src/market-settlement-browser.mjs";
import { deriveViewSecretFromSeed } from "../src/market-key-derivation-browser.mjs";
import { encryptNote } from "../src/exp2/note-encryption.mjs";
import { scanEncryptedNoteFromSeed } from "../src/seed-note-scanning.mjs";
import { bytesHex, hexBytes } from "../src/market-payload-browser.mjs";
import { replayMarketBlocks as replayMarketBlocksWithoutFixture } from "../src/market-chain-replay.mjs";
import { withSyntheticPayloadCarriers } from "./helpers/payload-carrier-fixture.mjs";
// Rule state a node reports for the next block (statusView.ruleVersion / upgrade), required by every wallet builder.
const RULE_STATE = { ruleVersion: 1, upgrade: { status: "CURRENT", quietPeriod: false } };
const replayWithCarriers = (options) =>
  replayMarketBlocksWithoutFixture({ ...options, blocks: withSyntheticPayloadCarriers(options.blocks ?? []) });
import { createMarketLedger } from "../../packages/zsat-core/src/state/market-ledger.mjs";
import { createMarketChainState } from "../../packages/zsat-core/src/state/market-chain-state.mjs";
import { processVoucherBuyTransaction } from "../../packages/zsat-core/src/state/market-replay-voucher-buy.mjs";
import { protocolDestinations } from "../../packages/zsat-core/src/rules/protocol-destinations.mjs";
import config from "../config.json" with { type: "json" };
import { buildVoucherBuy, scanVoucherBuyKeys, setWalletNetwork } from "../wallet-api/index.mjs";
import testSecrets from "../fixtures/m5-voucher-buy/test-secrets.json" with { type: "json" };

setWalletNetwork("regtest");

const outputs = [
  { sats: 240n, scriptHex: "51024e73" },
  { sats: 25_000n, scriptHex: `5120${"11".repeat(32)}` },
];
const validFields = {
  count: 5,
  paymentSats: 25_000n,
  paymentOutputIndex: 1,
  buyerPk: "1",
  buyerViewPkHex: "22".repeat(32),
  buyerCiphertextHex: "33".repeat(176),
  outputs,
};

test("VOUCHER_BUY codec binds fields and accepts counts 1 through 100", () => {
  const minimum = createVoucherBuyPayload({ ...validFields, count: 1, paymentSats: VOUCHER_PRICE_SATS });
  const maximum = createVoucherBuyPayload({
    ...validFields,
    count: MAX_VOUCHERS_PER_BUY,
    paymentSats: BigInt(MAX_VOUCHERS_PER_BUY) * VOUCHER_PRICE_SATS,
  });
  assert.equal(decodeMarketPayload(minimum.payload).count, 1);
  assert.equal(decodeMarketPayload(maximum.payload).count, 100);
  assert.throws(() => createVoucherBuyPayload({ ...validFields, count: 0 }), /between 1 and 100/);
  assert.throws(() => createVoucherBuyPayload({ ...validFields, count: 101 }), /between 1 and 100/);
  const altered = decodeMarketPayload(minimum.payload);
  assert.notEqual(altered.hbody, maximum.hbody);
});

test("voucher note recovery scans only seed-derived viewing keys", async () => {
  const seedHex = testSecrets.walletSeedHex;
  const voucherKey = await deriveVoucherBuyOneTimeKeyFromSeed({ seedHex, keyIndex: 7 });
  const viewKeyIndex = 3;
  const viewSecret = hexBytes(deriveViewSecretFromSeed({ seedHex, keyIndex: viewKeyIndex }));
  const ephemeralSecret = hexBytes(testSecrets.noteEphemeralSecretHex);
  const txid = "ad".repeat(32);
  const rho = await deriveVoucherBuyRho(txid, 0);
  const ciphertext = encryptNote(
    x25519.getPublicKey(viewSecret),
    { assetId: 0, value: "0", credits: "5", rho, s: "0", memoHash: new Uint8Array(32) },
    { ephemeralSecret, nonce: new Uint8Array(12) },
  );
  const commitment = await computeNoteCommitment(
    { assetId: "0", value: "0", credits: "5", rho, s: "0" },
    voucherKey.buyerPk,
    poseidonHash,
  );
  const found = await scanEncryptedNoteFromSeed({
    seedHex,
    firstViewKeyIndex: 1,
    lastViewKeyIndex: 4,
    ciphertextHex: bytesHex(ciphertext),
    ownerPk: voucherKey.buyerPk,
    commitment,
    voucherBuyTxid: txid,
  });
  assert.equal(found.ok, true);
  assert.equal(found.viewKeyIndex, viewKeyIndex);
  assert.equal(found.note.value, "0");
  assert.equal(found.note.credits, "5");
});

test("wallet buildVoucherBuy defaults to five and the produced note is seed recoverable", async () => {
  const signerSecret = hexBytes(testSecrets.carrierSigningSecretHex);
  const inputScript = `0014${"66".repeat(20)}`;
  const seedHex = testSecrets.walletSeedHex;
  const built = await buildVoucherBuy({
    fundingUtxos: [{ txid: "11".repeat(32), index: 0, scriptHex: inputScript, amountSats: "1000000" }],
    carrierFundingUtxo: { txid: "22".repeat(32), index: 1, scriptHex: inputScript, amountSats: "100000" },
    carrierSigningPubKeyHex: bytesHex(pubSchnorr(signerSecret)),
    feeRateSatVb: 2,
    statusView: { ...RULE_STATE, config, mint: { closeHeight: 10 }, chain: { height: 11 } },
    walletSeedHex: seedHex,
    voucherKeyIndex: 9,
    usedVoucherKeyIndexes: Array.from({ length: 9 }, (_, index) => index),
    usedViewKeyIndexes: [],
  });
  assert.equal(built.operation, "VOUCHER_BUY");
  assert.deepEqual(
    Transaction.fromPSBT(Buffer.from(built.commitPsbt, "base64")).inputs.map((x) => x.sequence),
    [0xfffffffd],
  );
  assert.deepEqual(
    Transaction.fromPSBT(Buffer.from(built.revealPsbt, "base64")).inputs.map((x) => x.sequence),
    [0xffffffff],
  );
  assertSigningPlanMatchesPsbts(built);
  assert.equal(built.payload.count, 5);
  assert.equal(built.voucherPaymentSats, "25000");
  const baseArgs = {
    fundingUtxos: [{ txid: "11".repeat(32), index: 0, scriptHex: inputScript, amountSats: "1000000" }],
    carrierFundingUtxo: { txid: "22".repeat(32), index: 1, scriptHex: inputScript, amountSats: "100000" },
    carrierSigningPubKeyHex: bytesHex(pubSchnorr(signerSecret)),
    feeRateSatVb: 2,
    statusView: { ...RULE_STATE, config, mint: { closeHeight: 10 }, chain: { height: 11 } },
    walletSeedHex: seedHex,
    usedViewKeyIndexes: [],
  };
  // The used voucher key indexes are required, and an explicit index must stay where a seed scan finds it.
  await assert.rejects(buildVoucherBuy(baseArgs), /usedVoucherKeyIndexes .* is required/);
  await assert.rejects(
    buildVoucherBuy({ ...baseArgs, usedVoucherKeyIndexes: [0, 1], voucherKeyIndex: 22 }),
    /voucherKeyIndex must be at most 21/,
  );
  // Recovery from the seed and the chain: the note's rho follows from the reveal txid, which carries the payload.
  const revealTxid = Transaction.fromPSBT(Uint8Array.from(Buffer.from(built.revealPsbt, "base64"))).id;
  const rho = await deriveVoucherBuyRho(revealTxid, 0);
  const commitment = await computeNoteCommitment(
    { assetId: "0", value: "0", credits: "5", rho, s: "0" },
    built.payload.buyerPk,
    poseidonHash,
  );
  const found = await scanEncryptedNoteFromSeed({
    seedHex,
    firstViewKeyIndex: 1,
    lastViewKeyIndex: built.viewKeyIndex,
    ciphertextHex: built.payload.buyerCiphertextHex,
    ownerPk: built.payload.buyerPk,
    commitment,
    voucherBuyTxid: revealTxid,
  });
  assert.equal(found.note.commitment, commitment);
  assert.equal(found.ok, true);
  assert.equal(found.viewKeyIndex, built.viewKeyIndex);
  assert.equal(found.note.value, "0");
  assert.equal(found.note.credits, "5");
});

test("VOUCHER_BUY close, payment, hot destination and market undo are enforced", async () => {
  const initialLedger = createMarketLedger();
  initialLedger.mintStartHeight = 1;
  initialLedger.mintCloseHeight = 10;
  const replayConfig = structuredClone(config);
  const tx = createVoucherBuyTx({
    scriptHex: protocolDestinations("regtest").voucherHotPayoutScriptHex,
    sats: 26_000n,
  });
  const block = { height: 11, transactions: [tx] };
  const rejectedBeforeClose = await replayWithCarriers({
    blocks: [{ height: 9, transactions: [tx] }],
    config: replayConfig,
    initialLedger: structuredClone(initialLedger),
  });
  assert.equal(rejectedBeforeClose.events[0].accepted, false);
  assert.equal(rejectedBeforeClose.events[0].reason, "VOUCHER_BUY is before mint close");
  const rejectedAtClose = await replayWithCarriers({
    blocks: [{ height: 10, transactions: [tx] }],
    config: replayConfig,
    initialLedger: structuredClone(initialLedger),
  });
  assert.equal(rejectedAtClose.events[0].accepted, false);
  assert.equal(rejectedAtClose.events[0].reason, "VOUCHER_BUY is before mint close");

  const baseline = await replayWithCarriers({
    blocks: [{ height: 11, transactions: [] }],
    config: replayConfig,
    initialLedger: structuredClone(initialLedger),
  });
  const accepted = await replayWithCarriers({
    blocks: [block],
    config: replayConfig,
    initialLedger: structuredClone(initialLedger),
  });
  assert.equal(accepted.events[0].accepted, true);
  assert.equal(accepted.events[0].count, 5);
  assert.equal(accepted.events[0].paidSats, "26000");
  assert.notEqual(accepted.stateRoot, baseline.stateRoot);
  assert.equal(accepted.ledger.noteCommitments.length, baseline.ledger.noteCommitments.length + 1);

  const coldTx = createVoucherBuyTx({
    scriptHex: protocolDestinations("regtest").voucherPayoutScriptHex,
    sats: 25_000n,
    txid: "ef".repeat(32),
  });
  const coldReplay = await replayWithCarriers({
    blocks: [{ height: 11, transactions: [coldTx] }],
    config: replayConfig,
    initialLedger: structuredClone(initialLedger),
  });
  assert.equal(coldReplay.events[0].accepted, true);

  const configWithoutPayoutScripts = structuredClone(replayConfig);
  delete configWithoutPayoutScripts.mint.voucher_payout_script;
  delete configWithoutPayoutScripts.mint.voucher_hot_payout_script;
  const withoutPayoutConfig = await replayWithCarriers({
    blocks: [block],
    config: configWithoutPayoutScripts,
    initialLedger: structuredClone(initialLedger),
  });
  assert.deepEqual(withoutPayoutConfig.events, accepted.events);
  assert.equal(withoutPayoutConfig.stateRoot, accepted.stateRoot);
  const unsetEvents = [];
  await processVoucherBuyTransaction({
    tx: { ...tx, payload: decodeMarketPayload(Buffer.from(tx.marketPayloadHex, "hex")) },
    payload: decodeMarketPayload(Buffer.from(tx.marketPayloadHex, "hex")),
    block: { height: 11 },
    txIndex: 0,
    config: { ...replayConfig, protocol: { ...replayConfig.protocol, network: "mainnet" } },
    ledger: structuredClone(initialLedger),
    events: unsetEvents,
  });
  assert.equal(unsetEvents[0].accepted, false);

  const underpaidTx = createVoucherBuyTx({
    scriptHex: protocolDestinations("regtest").voucherHotPayoutScriptHex,
    sats: 25_000n,
    txid: "de".repeat(32),
  });
  underpaidTx.outputs[1].sats = 24_999n;
  const underpaidReplay = await replayWithCarriers({
    blocks: [{ height: 11, transactions: [underpaidTx] }],
    config: replayConfig,
    initialLedger: structuredClone(initialLedger),
  });
  assert.equal(underpaidReplay.events[0].accepted, false);
  assert.equal(underpaidReplay.events[0].reason, "VOUCHER_BUY payment output is below the required amount");

  const chain = await createMarketChainState({
    config: replayConfig,
    initialLedger: structuredClone(initialLedger),
    startHeight: 11,
  });
  const rootBefore = chain.stateRoot;
  await chain.apply(block);
  assert.notEqual(chain.stateRoot, rootBefore);
  await chain.rollbackTo(10);
  assert.equal(chain.stateRoot, rootBefore);
});

test("VOUCHER_BUY uses the MINT-recorded sellout or expiry close height", async () => {
  const soldOutCloseHeight = computeMintCloseHeight({
    startHeight: 1,
    soldOutHeight: 5,
    durationBlocks: MINT_DURATION_BLOCKS,
  });
  const expiryCloseHeight = computeMintCloseHeight({ startHeight: 1, durationBlocks: MINT_DURATION_BLOCKS });
  assert.equal(soldOutCloseHeight, 5);
  assert.equal(expiryCloseHeight, 1 + MINT_DURATION_BLOCKS);
  const tx = createVoucherBuyTx({
    scriptHex: protocolDestinations("regtest").voucherPayoutScriptHex,
    sats: 25_000n,
  });
  for (const closeHeight of [soldOutCloseHeight, expiryCloseHeight]) {
    const closedLedger = createMarketLedger();
    closedLedger.mintCloseHeight = closeHeight;
    const atClose = await replayWithCarriers({
      blocks: [{ height: closeHeight, transactions: [tx] }],
      config: structuredClone(config),
      initialLedger: structuredClone(closedLedger),
    });
    const afterClose = await replayWithCarriers({
      blocks: [{ height: closeHeight + 1, transactions: [tx] }],
      config: structuredClone(config),
      initialLedger: structuredClone(closedLedger),
    });
    assert.equal(atClose.events[0].accepted, false);
    assert.equal(afterClose.events[0].accepted, true);
  }
  const unknownClose = await replayWithCarriers({
    blocks: [{ height: 1, transactions: [tx] }],
    config: structuredClone(config),
    initialLedger: createMarketLedger(),
  });
  assert.equal(unknownClose.events[0].accepted, false);
});

test("VOUCHER_BUY payout is selected by the hbody-bound output index", async () => {
  const initialLedger = createMarketLedger();
  initialLedger.mintCloseHeight = 10;
  const tx = createVoucherBuyTx({
    scriptHex: protocolDestinations("regtest").voucherHotPayoutScriptHex,
    sats: 26_000n,
    paymentOutputIndex: 2,
    precedingPayment: 1n,
    declaredPaymentSats: 25_000n,
  });
  const replay = await replayWithCarriers({
    blocks: [{ height: 11, transactions: [tx] }],
    config: structuredClone(config),
    initialLedger,
  });
  assert.equal(replay.events[0].accepted, true);
  const changedIndex = structuredClone(tx);
  const decoded = decodeMarketPayload(Buffer.from(changedIndex.marketPayloadHex, "hex"));
  const wrongIndexPayload = createVoucherBuyPayload({
    ...decoded,
    outputs: changedIndex.outputs,
    paymentOutputIndex: 1,
  });
  changedIndex.marketPayloadHex = wrongIndexPayload.payloadHex;
  const rejected = await replayWithCarriers({
    blocks: [{ height: 11, transactions: [changedIndex] }],
    config: structuredClone(config),
    initialLedger: Object.assign(createMarketLedger(), { mintCloseHeight: 10 }),
  });
  assert.equal(rejected.events[0].accepted, false);
});

test("VOUCHER_BUY rho binds transaction id and output index", async () => {
  const base = createVoucherBuyTx({
    scriptHex: protocolDestinations("regtest").voucherPayoutScriptHex,
    sats: 25_000n,
  });
  const second = { ...base, txid: "bc".repeat(32) };
  const ledger = createMarketLedger();
  ledger.mintCloseHeight = 10;
  const firstReplay = await replayWithCarriers({
    blocks: [{ height: 11, transactions: [base] }],
    config: structuredClone(config),
    initialLedger: structuredClone(ledger),
  });
  const secondReplay = await replayWithCarriers({
    blocks: [{ height: 11, transactions: [second] }],
    config: structuredClone(config),
    initialLedger: structuredClone(ledger),
  });
  const firstRho = await deriveVoucherBuyRho(base.txid, 0);
  const secondRho = await deriveVoucherBuyRho(second.txid, 0);
  assert.notEqual(firstRho, secondRho);
  assert.notEqual(firstReplay.events[0].buyerNoteCommitment, secondReplay.events[0].buyerNoteCommitment);
  assert.notEqual(await deriveTransferNullifier("1", firstRho), await deriveTransferNullifier("1", secondRho));
});

test("VOUCHER_BUY seed scan recovers owner spend key from chain payload and txid", async () => {
  const txid = "ac".repeat(32);
  const seedHex = testSecrets.walletSeedHex;
  const keyIndex = 0;
  const owner = await deriveVoucherBuyOneTimeKeyFromSeed({ seedHex, keyIndex });
  const viewSecret = hexBytes(deriveViewSecretFromSeed({ seedHex, keyIndex: 1 }));
  const rho = await deriveVoucherBuyRho(txid, 0);
  const ciphertext = encryptNote(
    x25519.getPublicKey(viewSecret),
    { assetId: 0, value: "0", credits: "5", rho, s: "0", memoHash: new Uint8Array(32) },
    { ephemeralSecret: hexBytes(testSecrets.noteEphemeralSecretHex), nonce: new Uint8Array(12) },
  );
  const tx = createVoucherBuyTx({
    scriptHex: protocolDestinations("regtest").voucherPayoutScriptHex,
    sats: 25_000n,
    txid,
    buyerPk: owner.buyerPk,
    buyerViewPkHex: bytesHex(x25519.getPublicKey(viewSecret)),
    buyerCiphertextHex: bytesHex(ciphertext),
  });
  const ledger = createMarketLedger();
  ledger.mintCloseHeight = 10;
  const replay = await replayWithCarriers({
    blocks: [{ height: 11, transactions: [tx] }],
    config: structuredClone(config),
    initialLedger: ledger,
  });
  assert.equal(replay.events[0].accepted, true);
  const onChainPayload = decodeMarketPayload(Buffer.from(tx.marketPayloadHex, "hex"));
  const commitment = replay.events[0].buyerNoteCommitment;
  const scan = await scanVoucherBuyKeys({
    walletSeedHex: seedHex,
    isVoucherOwnerPk: (ownerPk) => ownerPk === onChainPayload.buyerPk,
  });
  assert.deepEqual(
    scan.keys.map((row) => row.keyIndex),
    [0],
  );
  const recovered = scan.keys[0];
  const note = await scanEncryptedNoteFromSeed({
    seedHex,
    firstViewKeyIndex: 1,
    lastViewKeyIndex: 1,
    ciphertextHex: onChainPayload.buyerCiphertextHex,
    ownerPk: onChainPayload.buyerPk,
    commitment,
    voucherBuyTxid: txid,
  });
  assert.equal(recovered.buyerPk, owner.buyerPk);
  assert.equal(recovered.buyerPk, "7215463581565266016076984714207216267738404684767342336371522233942217691502");
  assert.equal(note.note.commitment, commitment);
  assert.equal(note.note.commitment, "2865101253305060734758293242884609041140808278548435677398593770497806511928");
  assert.equal(note.note.rho, rho);
  assert.equal(
    await deriveTransferNullifier(recovered.buyerSpendSecret, note.note.rho),
    await deriveTransferNullifier(owner.buyerSpendSecret, rho),
  );
});

function createVoucherBuyTx({
  scriptHex,
  sats,
  txid = "ab".repeat(32),
  paymentOutputIndex = 1,
  precedingPayment,
  declaredPaymentSats = sats,
  buyerPk = "1",
  buyerViewPkHex = "22".repeat(32),
  buyerCiphertextHex = "aa".repeat(176),
}) {
  const outputRows = [
    { sats: 240n, scriptHex: "51024e73" },
    ...(precedingPayment === undefined ? [] : [{ sats: precedingPayment, scriptHex }]),
    { sats, scriptHex },
    { sats: 10_000n, scriptHex: `0014${"44".repeat(20)}` },
  ];
  const payload = createVoucherBuyPayload({
    count: 5,
    paymentSats: declaredPaymentSats,
    paymentOutputIndex,
    buyerPk,
    buyerViewPkHex,
    buyerCiphertextHex,
    outputs: outputRows,
  });
  return {
    txid,
    inputs: [
      {
        txid: "cd".repeat(32),
        vout: 0,
        prevout: { sats: 40_000n, scriptHex: `0014${"55".repeat(20)}` },
      },
    ],
    outputs: outputRows,
    marketPayloadHex: payload.payloadHex,
  };
}

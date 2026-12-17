import test from "node:test";
import { assertSigningPlanMatchesPsbts } from "./helpers/signing-plan-check.mjs";
import {
  BN254_SCALAR_MODULUS,
  requiredFullPrivateListVouchers,
  requiredVouchers,
  VERIFICATION_KEY_CANONICAL_SHA256,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { feeSatsForVsize } from "../../packages/zsat-core/src/rules/fee-rate.mjs";
import { protocolDestinations } from "../../packages/zsat-core/src/rules/protocol-destinations.mjs";
import { validateReferralPayment } from "../../packages/zsat-core/src/rules/market-buy-verifier.mjs";
import { validateMultiListingBuyPayment } from "../../packages/zsat-core/src/rules/market-multi-buy-verifier.mjs";
import { resolveReferral } from "../wallet-api/shared.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { serialize } from "node:v8";
import { SigHash, Transaction, p2tr, p2wpkh } from "@scure/btc-signer";
import { pubECDSA, pubSchnorr } from "@scure/btc-signer/utils.js";
import {
  buildBuy,
  planProofCarrierCommit,
  buildCancel,
  cancelAnchorInputs,
  buildClaim,
  buildReferrerRegistration,
  prepareReferrerRegistrations,
  buildReferrerRegistrations,
  MAX_REFERRER_REGISTRATIONS_PER_BATCH,
  buildList,
  buildMint,
  releaseUnsignedMintKeyIndex,
  markMintKeyIndexSigning,
  scanMintKeys,
  buildPsbt,
  buildStake,
  buildTransfer,
  buildVoucherBuy,
  claimChunkCount,
  createRandomBuyerKeyIndex,
  finalize,
  prepareClaim,
  prepareList,
  prepareListRelayQuoteRequest,
  prepareStake,
  prepareTransfer,
  previewFees,
  readAgreedReferrerPayoutSeq,
} from "../wallet-api/index.mjs";
import { buildBrowserCancel } from "../wallet-api/market-cancel.mjs";
import { releaseFailedMintDraft } from "../wallet-api/mint.mjs";
import {
  currentPayloadRuleVersion,
  setPayloadRuleVersion,
} from "../../packages/zsat-core/src/encoding/payload-envelope.mjs";
import { createListingPayload, createMultiListingBuyPayload } from "../src/market-payload.mjs";
import { createListingPayloadBrowser, decodeMarketPayloadBrowser } from "../src/market-payload-browser.mjs";
import { createMintPayloadV4 } from "../src/mint-builder.mjs";
import { createStatusViewRaw, buildStatusView } from "../../packages/zsat-core/src/status-view-raw.mjs";
import {
  createMarketLedger,
  refundLot,
  registerMarketListing,
} from "../../packages/zsat-core/src/state/market-ledger.mjs";
import { createNodeLedger } from "../../packages/zsat-core/src/state/node-ledger.mjs";
import { createMintPayloadV4Browser } from "../src/mint-payload-browser.mjs";
import { createClaimOwnerProof } from "../src/claim-owner-proof.mjs";
import { deriveBuyerOneTimeKeyFromSeed, deriveMintOneTimeKeyFromSeed } from "../src/market-settlement-browser.mjs";
import { chooseUnusedBuyerKeyIndex } from "../src/buyer-index-wallet.mjs";
import { ATOMIC_PER_SHARE } from "../../packages/zsat-core/src/params/consensus.mjs";
import { deriveMintNotes } from "../../packages/zsat-core/src/rules/mint-notes.mjs";
import { encodeCanonicalBinaryPayloadBrowser } from "../src/market-payload-browser.mjs";
import { encodeGroth16Proof } from "../src/groth16-proof-binary.mjs";
// Rule state a node reports for the next block (statusView.ruleVersion / upgrade), required by every wallet builder.
const RULE_STATE = { ruleVersion: 1, upgrade: { status: "CURRENT", quietPeriod: false } };
const proofFixture = JSON.parse(
  await readFile(
    new URL("../fixtures/stage-c-regtest/stage-e-market/low-burn-list-1-payload.json", import.meta.url),
    "utf8",
  ),
).listingProof.proof;
const dummyProof = encodeGroth16Proof(proofFixture);
const protocolStatus = {
  ...protocolDestinations("regtest"),
  refundRhoDomain: "6508617716810206805",
  proofKeySha256: { ...VERIFICATION_KEY_CANONICAL_SHA256 },
};
test("MINT browser payload requires a seed-derived buyer spend secret", async () => {
  await assert.rejects(createMintPayloadV4Browser({}), {
    name: "TypeError",
    message: "buyerSpendSecret must be derived from the wallet seed and MINT key index",
  });
});
import config from "../config.json" with { type: "json" };
import mintKeyFixture from "../fixtures/mint-key-derivation.json" with { type: "json" };
import { x25519 } from "@noble/curves/ed25519.js";
import { decodeReferralCode, encodeReferralCode, encodeZsatAddress } from "../src/consensus.mjs";
import { quoteCurrentPriceListingBurn } from "../../packages/zsat-core/src/rules/market-policy.mjs";
import { payloadCarrier } from "../wallet-api/shared.mjs";
import { Bytes } from "../../packages/zsat-core/src/encoding/bytes.mjs";
import { computeHbody } from "../../packages/zsat-core/src/encoding/hbody.mjs";
import { setWalletNetwork } from "../wallet-api/wallet-network.mjs";
const inputSequences = (psbt) =>
  Transaction.fromPSBT(Buffer.from(psbt, "base64")).inputs.map((input) => input.sequence);
import { createRefundRecognition } from "../src/market-settlement.mjs";
import { scanNotesForViewKeys } from "../src/market-settlement-browser.mjs";

// Builders take destinations from the wallet's own network (W4); these tests run on regtest.
setWalletNetwork("regtest");

const paymentScript = Uint8Array.from([0x00, 0x14, ...Array(20).fill(7)]);
const paymentScriptHex = Buffer.from(paymentScript).toString("hex");
const testReferralCode = (ownerPk) =>
  encodeReferralCode({
    network: "regtest",
    ownerPk,
    viewPk: x25519.getPublicKey(new Uint8Array(32).fill(44)),
  });

function buildBuyDraftInChildProcess(options, buyerPk) {
  return new Promise((resolve, reject) => {
    const helperPath = fileURLToPath(new URL("./helpers/build-buy-draft-child.mjs", import.meta.url));
    const child = spawn(process.execPath, [helperPath], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "";
    let errorOutput = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    child.stderr.on("data", (chunk) => {
      errorOutput += chunk;
    });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code !== 0 || errorOutput) {
        reject(new Error(errorOutput || `buildBuy helper exited with ${code}`));
        return;
      }
      const result = JSON.parse(output);
      if (result.error) {
        reject(Object.assign(new Error(result.error.message), result.error));
        return;
      }
      resolve(result.serialized);
    });
    child.stdin.end(Buffer.from(serialize({ options, buyerPk })).toString("base64"));
  });
}

test("CLAIM carrier Taproot output commits to every inline payload byte", () => {
  const signingPubkeyHex = "11".repeat(32);
  const original = payloadCarrier("00", signingPubkeyHex);
  const tampered = payloadCarrier("01", signingPubkeyHex);
  assert.notDeepEqual(original.script, tampered.script);
  assert.notDeepEqual(original.leaves[0].controlBlock, tampered.leaves[0].controlBlock);
});

const statusView = {
  ...RULE_STATE,
  height: 100,
  protocol: protocolStatus,
  config: {
    market: {
      anchor_refund_sats_per_share: 330,
      min_lot_price_sats: 100000,
      seller_payout_bps: 800,
      referrer_fee_bps: 500,
      node_fee_bps: 300,
      buyer_fixed_fee_sats: 2500,
      dust_threshold_sats: 546,
    },
  },
  market: {
    currentPrice: 120,
    listings: [
      {
        id: "ab".repeat(32),
        lots: [
          {
            lotIndex: 0,
            valueAtomic: "1000000000000000",
            unitPriceSats: 120,
            status: "open",
          },
          {
            lotIndex: 1,
            valueAtomic: "1000000000000000",
            unitPriceSats: 110,
            status: "sold",
          },
        ],
      },
    ],
  },
};
test("wallet SELF comparison normalizes a hexadecimal buyer key", () => {
  const payerScriptHex = `0014${"aa".repeat(20)}`;
  const payerBindingKey = createHash("sha256").update(Buffer.from(payerScriptHex, "hex")).digest("hex");
  assert.throws(
    () =>
      resolveReferral({
        statusView: {
          ...RULE_STATE,
          config: { protocol: { network: "regtest" } },
          referralBindings: new Map([[payerBindingKey, "42"]]),
          referrers: new Map([
            ["42", { eligible: true, payoutScriptHex: `0014${"bb".repeat(20)}`, qualification: {} }],
          ]),
        },
        payerScriptHex,
        referralCode: testReferralCode("42"),
        buyerPk: "0x2a",
      }),
    /self-referral is not allowed/,
  );
});

test("wallet builds the no-referrer form when the bound referrer is SELF and no code is given", () => {
  const payerScriptHex = `0014${"aa".repeat(20)}`;
  const payerBindingKey = createHash("sha256").update(Buffer.from(payerScriptHex, "hex")).digest("hex");
  const statusView = {
    ...RULE_STATE,
    height: 100,
    config: { protocol: { network: "regtest" } },
    referralBindings: new Map([[payerBindingKey, "42"]]),
    referrers: new Map([["42", { eligible: true, payoutScriptHex: payerScriptHex, qualification: {} }]]),
  };
  // The referrer registered the payer's own script: consensus treats it as unavailable and accepts no referrer.
  assert.equal(resolveReferral({ statusView, payerScriptHex, buyerPk: "7" }), null);
  assert.throws(
    () => resolveReferral({ statusView, payerScriptHex, referralCode: testReferralCode("42"), buyerPk: "7" }),
    /self-referral is not allowed/,
  );
});

test("CLAIM padding selects the configured 1/5/20/50 record buckets", () => {
  assert.deepEqual(
    [1, 2, 5, 6, 20, 21, 50].map((n) => claimChunkCount(n, config)),
    [18, 32, 32, 64, 64, 88, 88],
  );
  assert.throws(() => claimChunkCount(51, config), /1 to 50/);
});
test("buildBuy assembles and self-checks payments from intent and the status view", async (context) => {
  const testBuyWalletSeedHex = mintKeyFixture.seedHex;
  const listingTxid = "cd".repeat(32);
  const nodeSecret = new Uint8Array(32);
  nodeSecret[31] = 10;
  const nodeScriptHex = "5120" + Buffer.from(pubSchnorr(nodeSecret)).toString("hex");
  const buyerScriptHex = "0014" + "33".repeat(20);
  const anchorSecret = new Uint8Array(32);
  anchorSecret[31] = 7;
  const anchorCarrier = p2tr(pubSchnorr(anchorSecret));
  const sellerScriptHex = Buffer.from(anchorCarrier.script).toString("hex");
  const presign = new Transaction({ PSBTVersion: 0 });
  presign.addInput({
    txid: listingTxid,
    index: 0,
    witnessUtxo: { script: anchorCarrier.script, amount: 330n },
    sighashType: SigHash.SINGLE_ANYONECANPAY,
    tapInternalKey: anchorCarrier.tapInternalKey,
  });
  presign.addOutput({ script: anchorCarrier.script, amount: 110400n });
  presign.sign(anchorSecret, [SigHash.SINGLE_ANYONECANPAY]);
  const view = {
    ...RULE_STATE,
    height: 100,
    config: {
      protocol: { network: "regtest" },
      market: {
        seller_payout_bps: 9200,
        referrer_fee_bps: 500,
        node_fee_bps: 300,
        buyer_fixed_fee_sats: 2500,
        anchor_refund_sats_per_share: 330,
        dust_threshold_sats: 546,
        min_lot_price_sats: 100000,
        market_rules_version: 1,
        no_referrer_payout_script: config.market.no_referrer_payout_script,
      },
    },
    market: {
      currentPrice: 120,
      listings: [
        {
          id: listingTxid,
          rulesVersion: 1,
          nodePayoutScriptHex: nodeScriptHex,
          lots: [
            {
              lotIndex: 0,
              valueAtomic: "100000000000000000",
              priceSats: 120000,
              unitPriceSats: 120,
              status: "open",
              anchorOutpoint: { txid: listingTxid, vout: 0 },
              anchorScriptHex: sellerScriptHex,
              anchorValueSats: "330",
              anchorInput: {
                sighashType: SigHash.SINGLE_ANYONECANPAY,
                tapKeySig: presign.inputs[0].tapKeySig,
                witnessUtxo: {
                  scriptHex: Buffer.from(anchorCarrier.script).toString("hex"),
                  amountSats: "330",
                },
                tapInternalKey: anchorCarrier.tapInternalKey,
                estimatedWitnessBytes: 67,
              },
            },
          ],
        },
      ],
    },
    referralBindings: {},
    referrers: {
      4242: {
        eligible: true,
        ownerPk: "4242",
        payoutScriptHex: "0014" + "55".repeat(20),
      },
    },
  };
  view.config.market.min_buy_total_sats = 12_500;
  const payerBindingKey = createHash("sha256").update(Buffer.from(buyerScriptHex, "hex")).digest("hex");
  const boundView = {
    ...RULE_STATE,
    ...view,
    referralBindings: new Map([[payerBindingKey, "4242"]]),
    referrers: { ...view.referrers, 4242: { ...view.referrers["4242"], registrationHeight: 100 } },
    height: 236,
  };
  const defaultBoundBuy = await buildBuy({
    selectedLots: [{ listingTxid, lotIndex: 0 }],
    buyerUtxos: [{ txid: "66".repeat(32), index: 1, scriptHex: buyerScriptHex, amountSats: "200000" }],
    carrierFundingUtxo: {
      txid: "77".repeat(32),
      index: 0,
      scriptHex: buyerScriptHex,
      amountSats: "100000",
      confirmedHeight: 0,
    },
    carrierSigningPubKeyHex: Buffer.from(pubSchnorr(anchorSecret)).toString("hex"),
    walletSeedHex: testBuyWalletSeedHex,
    buyerKeyIndex: createRandomBuyerKeyIndex(),
    feeRateSatVb: 1,
    statusView: boundView,
  });
  assert.equal(defaultBoundBuy.decodedPayload.referrerPk, "4242");
  assert.equal(Buffer.from(defaultBoundBuy.payloadHex, "hex").readUInt16LE(5), 1);
  // After H the real BUY builder writes rule version 2 into the header (Fable review round 2, N1).
  const v2Buy = await buildBuy({
    selectedLots: [{ listingTxid, lotIndex: 0 }],
    buyerUtxos: [{ txid: "66".repeat(32), index: 1, scriptHex: buyerScriptHex, amountSats: "200000" }],
    carrierFundingUtxo: {
      txid: "77".repeat(32),
      index: 0,
      scriptHex: buyerScriptHex,
      amountSats: "100000",
      confirmedHeight: 0,
    },
    carrierSigningPubKeyHex: Buffer.from(pubSchnorr(anchorSecret)).toString("hex"),
    walletSeedHex: testBuyWalletSeedHex,
    buyerKeyIndex: createRandomBuyerKeyIndex(),
    feeRateSatVb: 1,
    statusView: { ...boundView, ruleVersion: 2 },
  });
  assert.equal(Buffer.from(v2Buy.payloadHex, "hex").readUInt16LE(5), 2);
  assert.deepEqual(inputSequences(defaultBoundBuy.commitPsbt), [0xfffffffd]);
  assert.deepEqual(inputSequences(defaultBoundBuy.psbt), [0xffffffff, 0xffffffff, 0xfffffffd]);
  // The seller's presigned anchor input is already signed, so the buyer's plan names only its own inputs.
  assertSigningPlanMatchesPsbts(defaultBoundBuy);
  assert.equal(
    defaultBoundBuy.signingPlan.some((entry) => entry.scriptHex === buyerScriptHex && entry.role === "funding"),
    true,
  );
  const carrierScriptA = "0014" + "44".repeat(20);
  const carrierBindingKey = createHash("sha256").update(Buffer.from(carrierScriptA, "hex")).digest("hex");
  const carrierBoundView = {
    ...boundView,
    referralBindings: new Map([[carrierBindingKey, "4242"]]),
  };
  const carrierBoundBuy = await buildBuy({
    selectedLots: [{ listingTxid, lotIndex: 0 }],
    buyerUtxos: [{ txid: "68".repeat(32), index: 1, scriptHex: buyerScriptHex, amountSats: "200000" }],
    carrierFundingUtxo: {
      txid: "78".repeat(32),
      index: 0,
      scriptHex: carrierScriptA,
      amountSats: "100000",
      confirmedHeight: 0,
    },
    carrierSigningPubKeyHex: Buffer.from(pubSchnorr(anchorSecret)).toString("hex"),
    walletSeedHex: testBuyWalletSeedHex,
    buyerKeyIndex: createRandomBuyerKeyIndex(),
    feeRateSatVb: 1,
    statusView: carrierBoundView,
  });
  assert.equal(carrierBoundBuy.decodedPayload.referrerPk, "4242");
  assert.equal(carrierBoundBuy.referrerFeeSats, "6000");
  // Only the referral binding follows the carrier address; change returns to the paying UTXO's address.
  const changeOutputs = carrierBoundBuy.outputs.filter((output) => output.role === "change");
  assert.deepEqual(
    changeOutputs.map((output) => output.scriptHex),
    [buyerScriptHex.toLowerCase()],
  );
  const referralOutput = carrierBoundBuy.outputs[carrierBoundBuy.decodedPayload.referrerOutputIndex];
  assert.equal(referralOutput.scriptHex, view.referrers[4242].payoutScriptHex);
  assert.equal(referralOutput.amountSats, "6000");
  assert.deepEqual(
    validateReferralPayment({
      payload: carrierBoundBuy.decodedPayload,
      tx: { outputs: carrierBoundBuy.outputs.map((output) => ({ ...output, sats: BigInt(output.amountSats) })) },
      referralContext: {
        payerScriptHex: carrierScriptA,
        referrers: new Map([["4242", { eligible: true, payoutScriptHex: view.referrers[4242].payoutScriptHex }]]),
      },
      expectedReferralSats: 6000n,
    }),
    {
      hasReferrer: true,
      bindReferrerPk: "4242",
      payerScriptHex: carrierScriptA,
      payoutScriptHex: view.referrers[4242].payoutScriptHex,
    },
  );
  const validatorListing = view.market.listings[0];
  const fullBuyValidation = validateMultiListingBuyPayment({
    payload: carrierBoundBuy.decodedPayload,
    tx: {
      outputs: carrierBoundBuy.outputs.map((output) => ({ ...output, sats: BigInt(output.amountSats) })),
    },
    listings: new Map([[validatorListing.id, validatorListing]]),
    config: { market: view.config.market },
    referralContext: {
      boundReferrerPk: "4242",
      payerScriptHex: carrierScriptA,
      inclusionHeight: 237,
      referrers: new Map([["4242", { eligible: true, payoutScriptHex: view.referrers[4242].payoutScriptHex }]]),
    },
  });
  assert.equal(fullBuyValidation.valid, true, fullBuyValidation.reason);
  assert.equal(fullBuyValidation.bindReferrerPk, "4242");
  assert.equal(fullBuyValidation.payerScriptHex, carrierScriptA);
  // A lot whose listing an upgrade expired stays buyable at its listed price in consensus (A5), but the rules no
  // longer offer it for sale: buildBuy refuses it unless the caller opts in.
  const expiredView = structuredClone(boundView);
  expiredView.market.listings[0].lots[0].status = "upgrade_expired";
  const expiredBuyArgs = () => ({
    selectedLots: [{ listingTxid, lotIndex: 0 }],
    buyerUtxos: [{ txid: "6b".repeat(32), index: 1, scriptHex: buyerScriptHex, amountSats: "200000" }],
    carrierFundingUtxo: {
      txid: "7b".repeat(32),
      index: 0,
      scriptHex: buyerScriptHex,
      amountSats: "100000",
      confirmedHeight: 0,
    },
    carrierSigningPubKeyHex: Buffer.from(pubSchnorr(anchorSecret)).toString("hex"),
    walletSeedHex: testBuyWalletSeedHex,
    buyerKeyIndex: createRandomBuyerKeyIndex(),
    feeRateSatVb: 1,
    statusView: expiredView,
  });
  await assert.rejects(
    () => buildBuy(expiredBuyArgs()),
    (error) => error.code === "BUY_LOT_UPGRADE_EXPIRED" && /is upgrade_expired/.test(error.message),
  );
  await assert.rejects(() => buildBuy({ ...expiredBuyArgs(), allowUpgradeExpired: 1 }), /must be a boolean/);
  const expiredLotBuy = await buildBuy({ ...expiredBuyArgs(), allowUpgradeExpired: true });
  assert.equal(expiredLotBuy.decodedPayload.anchors[0].listingTxid, listingTxid);
  const soldView = structuredClone(boundView);
  soldView.market.listings[0].lots[0].status = "sold";
  await assert.rejects(
    () =>
      buildBuy({
        selectedLots: [{ listingTxid, lotIndex: 0 }],
        buyerUtxos: [{ txid: "6c".repeat(32), index: 1, scriptHex: buyerScriptHex, amountSats: "200000" }],
        carrierFundingUtxo: {
          txid: "7c".repeat(32),
          index: 0,
          scriptHex: buyerScriptHex,
          amountSats: "100000",
          confirmedHeight: 0,
        },
        carrierSigningPubKeyHex: Buffer.from(pubSchnorr(anchorSecret)).toString("hex"),
        walletSeedHex: testBuyWalletSeedHex,
        buyerKeyIndex: createRandomBuyerKeyIndex(),
        feeRateSatVb: 1,
        statusView: soldView,
      }),
    { message: `BUY lot ${listingTxid}:0 is not open in statusView` },
  );
  const defaultBoundQuote = previewFees({
    operation: "BUY",
    feeRateSatVb: 1,
    estimatedVsize: 1,
    statusView: boundView,
    payerScriptHex: buyerScriptHex,
    lots: [{ unitPriceSats: 120, valueAtomic: "100000000000000000" }],
  });
  assert.equal(defaultBoundQuote.referrerPk, "4242");
  assert.equal(defaultBoundQuote.referrerFeeSats, 6_000_000_000);
  const noReferrerGraceBuy = await buildBuy({
    selectedLots: [{ listingTxid, lotIndex: 0 }],
    buyerUtxos: [{ txid: "6a".repeat(32), index: 1, scriptHex: buyerScriptHex, amountSats: "200000" }],
    carrierFundingUtxo: {
      txid: "7a".repeat(32),
      index: 0,
      scriptHex: buyerScriptHex,
      amountSats: "100000",
      confirmedHeight: 0,
    },
    carrierSigningPubKeyHex: Buffer.from(pubSchnorr(anchorSecret)).toString("hex"),
    walletSeedHex: testBuyWalletSeedHex,
    buyerKeyIndex: createRandomBuyerKeyIndex(),
    referralCode: "0",
    feeRateSatVb: 1,
    statusView: boundView,
  });
  assert.equal(noReferrerGraceBuy.decodedPayload.referrerPk, "0");
  const noReferrerGraceQuote = previewFees({
    operation: "BUY",
    feeRateSatVb: 1,
    estimatedVsize: 1,
    statusView: boundView,
    payerScriptHex: buyerScriptHex,
    referralCode: "0",
    lots: [{ unitPriceSats: 120, valueAtomic: "100000000000000000" }],
  });
  assert.equal(noReferrerGraceQuote.referrerFeeSats, 0);
  const lastSafeNoReferrerBuy = await buildBuy({
    selectedLots: [{ listingTxid, lotIndex: 0 }],
    buyerUtxos: [{ txid: "6e".repeat(32), index: 1, scriptHex: buyerScriptHex, amountSats: "200000" }],
    carrierFundingUtxo: {
      txid: "7e".repeat(32),
      index: 0,
      scriptHex: buyerScriptHex,
      amountSats: "100000",
      confirmedHeight: 0,
    },
    carrierSigningPubKeyHex: Buffer.from(pubSchnorr(anchorSecret)).toString("hex"),
    walletSeedHex: testBuyWalletSeedHex,
    buyerKeyIndex: createRandomBuyerKeyIndex(),
    referralCode: "0",
    feeRateSatVb: 1,
    statusView: boundView,
  });
  assert.equal(lastSafeNoReferrerBuy.decodedPayload.referrerPk, "0");
  const walletMarginMessage = [
    "BUY no-referrer form is unsafe within the 6-block wallet safety margin of the 144-block",
    "registration grace period; include the referrer",
  ].join(" ");
  await assert.rejects(
    () =>
      buildBuy({
        selectedLots: [{ listingTxid, lotIndex: 0 }],
        buyerUtxos: [{ txid: "6f".repeat(32), index: 1, scriptHex: buyerScriptHex, amountSats: "200000" }],
        carrierFundingUtxo: {
          txid: "7f".repeat(32),
          index: 0,
          scriptHex: buyerScriptHex,
          amountSats: "100000",
          confirmedHeight: 0,
        },
        carrierSigningPubKeyHex: Buffer.from(pubSchnorr(anchorSecret)).toString("hex"),
        walletSeedHex: testBuyWalletSeedHex,
        buyerKeyIndex: createRandomBuyerKeyIndex(),
        referralCode: "0",
        feeRateSatVb: 1,
        statusView: { ...RULE_STATE, ...boundView, height: 237 },
      }),
    { message: walletMarginMessage },
  );
  assert.throws(
    () =>
      previewFees({
        operation: "BUY",
        feeRateSatVb: 1,
        estimatedVsize: 1,
        statusView: { ...RULE_STATE, ...boundView, height: 237 },
        payerScriptHex: buyerScriptHex,
        referralCode: "0",
        lots: [{ unitPriceSats: 120, valueAtomic: "100000000000000000" }],
      }),
    { message: walletMarginMessage },
  );
  const unregisteredBoundView = {
    ...boundView,
    referrers: { ...boundView.referrers, 4242: { ...boundView.referrers["4242"], payoutScriptHex: null } },
  };
  const unregisteredNoReferrerBuy = await buildBuy({
    selectedLots: [{ listingTxid, lotIndex: 0 }],
    buyerUtxos: [{ txid: "60".repeat(32), index: 1, scriptHex: buyerScriptHex, amountSats: "200000" }],
    carrierFundingUtxo: {
      txid: "70".repeat(32),
      index: 0,
      scriptHex: buyerScriptHex,
      amountSats: "100000",
      confirmedHeight: 0,
    },
    carrierSigningPubKeyHex: Buffer.from(pubSchnorr(anchorSecret)).toString("hex"),
    walletSeedHex: testBuyWalletSeedHex,
    buyerKeyIndex: createRandomBuyerKeyIndex(),
    referralCode: "0",
    feeRateSatVb: 1,
    statusView: unregisteredBoundView,
  });
  assert.equal(unregisteredNoReferrerBuy.decodedPayload.referrerPk, "0");
  assert.deepEqual(
    validateReferralPayment({
      payload: { referrerPk: "0" },
      tx: { outputs: [] },
      referralContext: {
        boundReferrerPk: "4242",
        referrers: new Map([["4242", { eligible: true, payoutScriptHex: null }]]),
      },
      expectedReferralSats: 0n,
    }),
    { hasReferrer: false, bindReferrerPk: null },
  );
  boundView.height = 243;
  const graceExpiredMessage = walletMarginMessage;
  const referredBuyAfterGrace = await buildBuy({
    selectedLots: [{ listingTxid, lotIndex: 0 }],
    buyerUtxos: [{ txid: "61".repeat(32), index: 1, scriptHex: buyerScriptHex, amountSats: "200000" }],
    carrierFundingUtxo: {
      txid: "71".repeat(32),
      index: 0,
      scriptHex: buyerScriptHex,
      amountSats: "100000",
      confirmedHeight: 0,
    },
    carrierSigningPubKeyHex: Buffer.from(pubSchnorr(anchorSecret)).toString("hex"),
    walletSeedHex: testBuyWalletSeedHex,
    buyerKeyIndex: createRandomBuyerKeyIndex(),
    feeRateSatVb: 1,
    statusView: boundView,
  });
  assert.equal(referredBuyAfterGrace.decodedPayload.referrerPk, "4242");
  const referralCode = testReferralCode("4242");
  const codeQuote = previewFees({
    operation: "BUY",
    feeRateSatVb: 1,
    estimatedVsize: 100,
    statusView: boundView,
    payerScriptHex: buyerScriptHex,
    referralCode,
    buyerPk: "789",
    lots: [{ unitPriceSats: 120, valueAtomic: "100000000000" }],
  });
  const codeBuy = await buildBuy({
    selectedLots: [{ listingTxid, lotIndex: 0 }],
    buyerUtxos: [{ txid: "65".repeat(32), index: 1, scriptHex: buyerScriptHex, amountSats: "200000" }],
    carrierFundingUtxo: {
      txid: "75".repeat(32),
      index: 0,
      scriptHex: buyerScriptHex,
      amountSats: "100000",
      confirmedHeight: 0,
    },
    carrierSigningPubKeyHex: Buffer.from(pubSchnorr(anchorSecret)).toString("hex"),
    walletSeedHex: testBuyWalletSeedHex,
    buyerKeyIndex: createRandomBuyerKeyIndex(),
    referralCode,
    feeRateSatVb: 1,
    statusView: boundView,
  });
  assert.equal(codeQuote.referrerPk, codeBuy.decodedPayload.referrerPk);
  assert.equal(codeBuy.decodedPayload.referrerPk, "4242");
  assert.equal(String(codeQuote.referrerFeeSats), codeBuy.referrerFeeSats);
  const paymentAddress = encodeZsatAddress({
    network: "regtest",
    ownerPk: "4242",
    viewPk: x25519.getPublicKey(new Uint8Array(32).fill(44)),
  });
  assert.throws(
    () => resolveReferral({ statusView: boundView, payerScriptHex: buyerScriptHex, referralCode: paymentAddress }),
    { code: "ADDRESS_IS_PAYMENT_ADDRESS" },
  );
  await assert.rejects(
    () =>
      buildBuy({
        selectedLots: [{ listingTxid, lotIndex: 0 }],
        buyerUtxos: [{ txid: "65".repeat(32), index: 1, scriptHex: buyerScriptHex, amountSats: "200000" }],
        carrierFundingUtxo: {
          txid: "75".repeat(32),
          index: 0,
          scriptHex: buyerScriptHex,
          amountSats: "100000",
          confirmedHeight: 0,
        },
        carrierSigningPubKeyHex: Buffer.from(pubSchnorr(anchorSecret)).toString("hex"),
        walletSeedHex: testBuyWalletSeedHex,
        buyerKeyIndex: createRandomBuyerKeyIndex(),
        referralCode: paymentAddress,
        feeRateSatVb: 1,
        statusView: boundView,
      }),
    { code: "ADDRESS_IS_PAYMENT_ADDRESS" },
  );
  const boundSelfView = {
    ...boundView,
    referralBindings: new Map([[payerBindingKey, "999"]]),
    referrers: {
      ...boundView.referrers,
      999: {
        eligible: true,
        ownerPk: "999",
        payoutScriptHex: "0014" + "56".repeat(20),
        qualification: { type: "BUY", payerBindingKey },
      },
    },
  };
  await assert.rejects(
    () =>
      buildBuy({
        selectedLots: [{ listingTxid, lotIndex: 0 }],
        buyerUtxos: [{ txid: "62".repeat(32), index: 1, scriptHex: buyerScriptHex, amountSats: "200000" }],
        carrierFundingUtxo: {
          txid: "72".repeat(32),
          index: 0,
          scriptHex: buyerScriptHex,
          amountSats: "100000",
          confirmedHeight: 0,
        },
        carrierSigningPubKeyHex: Buffer.from(pubSchnorr(anchorSecret)).toString("hex"),
        walletSeedHex: testBuyWalletSeedHex,
        buyerKeyIndex: createRandomBuyerKeyIndex(),
        referralCode: testReferralCode("999"),
        feeRateSatVb: 1,
        statusView: boundSelfView,
      }),
    /self-referral is not allowed/,
  );
  const uppercaseSelfView = {
    ...view,
    referrers: {
      ...view.referrers,
      456: {
        eligible: true,
        ownerPk: "456",
        payoutScriptHex: buyerScriptHex.toUpperCase(),
        qualification: { type: "BUY", payerBindingKey: "ab".repeat(32) },
      },
    },
  };
  await assert.rejects(
    () =>
      buildBuy({
        selectedLots: [{ listingTxid, lotIndex: 0 }],
        buyerUtxos: [{ txid: "64".repeat(32), index: 1, scriptHex: buyerScriptHex, amountSats: "200000" }],
        carrierFundingUtxo: {
          txid: "74".repeat(32),
          index: 0,
          scriptHex: buyerScriptHex,
          amountSats: "100000",
          confirmedHeight: 0,
        },
        carrierSigningPubKeyHex: Buffer.from(pubSchnorr(anchorSecret)).toString("hex"),
        walletSeedHex: testBuyWalletSeedHex,
        buyerKeyIndex: createRandomBuyerKeyIndex(),
        referralCode: testReferralCode("456"),
        feeRateSatVb: 1,
        statusView: uppercaseSelfView,
      }),
    /self-referral is not allowed/,
  );
  const ownerSelfBuyerKeyIndex = createRandomBuyerKeyIndex();
  const ownerSelfBuyerPk = String(
    (await deriveBuyerOneTimeKeyFromSeed({ seedHex: testBuyWalletSeedHex, keyIndex: ownerSelfBuyerKeyIndex })).buyerPk,
  );
  const ownerSelfView = {
    ...view,
    referrers: {
      ...view.referrers,
      [ownerSelfBuyerPk]: { eligible: true, ownerPk: ownerSelfBuyerPk, payoutScriptHex: "0014" + "56".repeat(20) },
    },
  };
  await assert.rejects(
    () =>
      buildBuy({
        selectedLots: [{ listingTxid, lotIndex: 0 }],
        buyerUtxos: [{ txid: "63".repeat(32), index: 1, scriptHex: buyerScriptHex, amountSats: "200000" }],
        carrierFundingUtxo: {
          txid: "73".repeat(32),
          index: 0,
          scriptHex: buyerScriptHex,
          amountSats: "100000",
          confirmedHeight: 0,
        },
        carrierSigningPubKeyHex: Buffer.from(pubSchnorr(anchorSecret)).toString("hex"),
        walletSeedHex: testBuyWalletSeedHex,
        buyerKeyIndex: ownerSelfBuyerKeyIndex,
        referralCode: testReferralCode(ownerSelfBuyerPk),
        feeRateSatVb: 1,
        statusView: ownerSelfView,
      }),
    /self-referral is not allowed/,
  );
  await assert.rejects(
    () =>
      buildBuy({
        selectedLots: [{ listingTxid, lotIndex: 0 }],
        buyerUtxos: [{ txid: "6b".repeat(32), index: 1, scriptHex: buyerScriptHex, amountSats: "200000" }],
        carrierFundingUtxo: {
          txid: "7b".repeat(32),
          index: 0,
          scriptHex: buyerScriptHex,
          amountSats: "100000",
          confirmedHeight: 0,
        },
        carrierSigningPubKeyHex: Buffer.from(pubSchnorr(anchorSecret)).toString("hex"),
        walletSeedHex: testBuyWalletSeedHex,
        buyerKeyIndex: createRandomBuyerKeyIndex(),
        referralCode: "0",
        feeRateSatVb: 1,
        statusView: boundView,
      }),
    { message: graceExpiredMessage },
  );
  await assert.rejects(
    () =>
      buildBuy({
        selectedLots: [{ listingTxid, lotIndex: 0 }],
        buyerUtxos: [{ txid: "6c".repeat(32), index: 1, scriptHex: buyerScriptHex, amountSats: "200000" }],
        carrierFundingUtxo: {
          txid: "7c".repeat(32),
          index: 0,
          scriptHex: buyerScriptHex,
          amountSats: "100000",
          confirmedHeight: 0,
        },
        carrierSigningPubKeyHex: Buffer.from(pubSchnorr(anchorSecret)).toString("hex"),
        walletSeedHex: testBuyWalletSeedHex,
        buyerKeyIndex: createRandomBuyerKeyIndex(),
        referralCode: "0",
        feeRateSatVb: 1,
        statusView: { ...RULE_STATE, ...boundView, height: undefined },
      }),
    /statusView.height is required to check the MINT start height/,
  );
  await assert.rejects(
    () =>
      buildBuy({
        selectedLots: [{ listingTxid, lotIndex: 0 }],
        buyerUtxos: [{ txid: "6d".repeat(32), index: 1, scriptHex: buyerScriptHex, amountSats: "200000" }],
        carrierFundingUtxo: {
          txid: "7d".repeat(32),
          index: 0,
          scriptHex: buyerScriptHex,
          amountSats: "100000",
          confirmedHeight: 0,
        },
        carrierSigningPubKeyHex: Buffer.from(pubSchnorr(anchorSecret)).toString("hex"),
        walletSeedHex: testBuyWalletSeedHex,
        buyerKeyIndex: createRandomBuyerKeyIndex(),
        referralCode: "0",
        feeRateSatVb: 1,
        statusView: {
          ...RULE_STATE,
          ...boundView,
          height: 200,
          referrers: { ...boundView.referrers, 4242: { eligible: true, payoutScriptHex: "0014" + "55".repeat(20) } },
        },
      }),
    /requires the referrer registration height/,
  );
  assert.throws(
    () =>
      previewFees({
        operation: "BUY",
        feeRateSatVb: 1,
        estimatedVsize: 1,
        statusView: { ...RULE_STATE, ...boundView, height: undefined },
        payerScriptHex: buyerScriptHex,
        referralCode: "0",
        lots: [{ unitPriceSats: 120, valueAtomic: "100000000000000000" }],
      }),
    /requires the chain height/,
  );
  assert.throws(
    () =>
      previewFees({
        operation: "BUY",
        feeRateSatVb: 1,
        estimatedVsize: 1,
        statusView: {
          ...RULE_STATE,
          ...boundView,
          height: 200,
          referrers: { ...boundView.referrers, 4242: { eligible: true, payoutScriptHex: "0014" + "55".repeat(20) } },
        },
        payerScriptHex: buyerScriptHex,
        referralCode: "0",
        lots: [{ unitPriceSats: 120, valueAtomic: "100000000000000000" }],
      }),
    /requires the referrer registration height/,
  );
  assert.throws(
    () =>
      previewFees({
        operation: "BUY",
        feeRateSatVb: 1,
        estimatedVsize: 1,
        statusView: boundView,
        payerScriptHex: buyerScriptHex,
        referralCode: "0",
        lots: [{ unitPriceSats: 120, valueAtomic: "100000000000000000" }],
      }),
    { message: graceExpiredMessage },
  );
  await assert.rejects(
    () =>
      buildBuy({
        selectedLots: [{ listingTxid, lotIndex: 0 }],
        buyerUtxos: [
          {
            txid: "66".repeat(32),
            index: 1,
            scriptHex: buyerScriptHex,
            amountSats: "200000",
          },
        ],
        carrierFundingUtxo: {
          txid: "77".repeat(32),
          index: 0,
          scriptHex: buyerScriptHex,
          amountSats: "100000",
          confirmedHeight: 0,
        },
        carrierSigningPubKeyHex: Buffer.from(pubSchnorr(anchorSecret)).toString("hex"),
        walletSeedHex: testBuyWalletSeedHex,
        buyerKeyIndex: createRandomBuyerKeyIndex(),
        referralCode: testReferralCode("999"),
        feeRateSatVb: 1,
        statusView: boundView,
      }),
    /referrer code differs from the payer binding in statusView/,
  );
  const boundaryView = structuredClone(view);
  boundaryView.config.market.min_lot_price_sats = 1;
  boundaryView.market.listings[0].lots[0].priceSats = 12_499;
  await assert.rejects(
    () =>
      buildBuy({
        selectedLots: [{ listingTxid, lotIndex: 0 }],
        buyerUtxos: [
          {
            txid: "66".repeat(32),
            index: 1,
            scriptHex: buyerScriptHex,
            amountSats: "200000",
          },
        ],
        carrierFundingUtxo: {
          txid: "77".repeat(32),
          index: 0,
          scriptHex: buyerScriptHex,
          amountSats: "100000",
          confirmedHeight: 0,
        },
        carrierSigningPubKeyHex: Buffer.from(pubSchnorr(anchorSecret)).toString("hex"),
        walletSeedHex: testBuyWalletSeedHex,
        buyerKeyIndex: createRandomBuyerKeyIndex(),
        feeRateSatVb: 1,
        statusView: boundaryView,
      }),
    /buy_below_minimum_total/,
  );
  boundaryView.market.listings[0].lots[0].priceSats = 12_500;
  const boundaryBuy = await buildBuy({
    selectedLots: [{ listingTxid, lotIndex: 0 }],
    buyerUtxos: [
      {
        txid: "66".repeat(32),
        index: 1,
        scriptHex: buyerScriptHex,
        amountSats: "200000",
      },
    ],
    carrierFundingUtxo: {
      txid: "77".repeat(32),
      index: 0,
      scriptHex: buyerScriptHex,
      amountSats: "100000",
      confirmedHeight: 0,
    },
    carrierSigningPubKeyHex: Buffer.from(pubSchnorr(anchorSecret)).toString("hex"),
    walletSeedHex: testBuyWalletSeedHex,
    buyerKeyIndex: createRandomBuyerKeyIndex(),
    feeRateSatVb: 1,
    statusView: boundaryView,
  });
  assert.equal(boundaryBuy.outputs.find((row) => row.role === "no-referrer").amountSats, "625");
  await assert.rejects(
    () =>
      buildBuy({
        selectedLots: [{ listingTxid, lotIndex: 0 }],
        buyerUtxos: [
          {
            txid: "66".repeat(32),
            index: 1,
            scriptHex: buyerScriptHex,
            amountSats: "200000",
          },
        ],
        carrierFundingUtxo: {
          txid: "77".repeat(32),
          index: 0,
          scriptHex: buyerScriptHex,
          amountSats: "100000",
          confirmedHeight: 0,
        },
        carrierSigningPubKeyHex: Buffer.from(pubSchnorr(anchorSecret)).toString("hex"),
        walletSeedHex: testBuyWalletSeedHex,
        buyerKeyIndex: createRandomBuyerKeyIndex(),
        feeRateSatVb: 1,
        statusView: {
          ...RULE_STATE,
          ...view,
          market: {
            ...view.market,
            listings: [
              {
                ...view.market.listings[0],
                lots: [
                  {
                    ...view.market.listings[0].lots[0],
                    anchorScriptHex: buyerScriptHex,
                  },
                ],
              },
            ],
          },
        },
      }),
    /anchor.*P2TR/i,
  );
  const fixedBuyerKeyIndex = chooseUnusedBuyerKeyIndex(() => 900000001n);
  const buyInput = {
    selectedLots: [{ listingTxid, lotIndex: 0 }],
    buyerUtxos: [
      {
        txid: "66".repeat(32),
        index: 1,
        scriptHex: buyerScriptHex,
        amountSats: "200000",
      },
    ],
    carrierFundingUtxo: {
      txid: "77".repeat(32),
      index: 0,
      scriptHex: buyerScriptHex,
      amountSats: "100000",
      confirmedHeight: 0,
    },
    carrierSigningPubKeyHex: Buffer.from(pubSchnorr(anchorSecret)).toString("hex"),
    walletSeedHex: testBuyWalletSeedHex,
    buyerKeyIndex: fixedBuyerKeyIndex,
    referralCode: testReferralCode("4242"),
    feeRateSatVb: 1,
    statusView: view,
  };
  await context.test("buildBuy requires walletSeedHex", async () => {
    await assert.rejects(buildBuy({ ...buyInput, walletSeedHex: undefined }), {
      name: "TypeError",
      message: "walletSeedHex is required for BUY",
    });
  });
  await context.test("buildBuy rejects a mismatched buyerPk without consuming its index", async () => {
    await assert.rejects(buildBuy({ ...buyInput, buyerPk: "789" }), {
      code: "BUYER_KEY_MISMATCH",
      message: "buyerPk differs from the wallet seed-derived key",
    });
  });
  const result = await buildBuy(buyInput);
  await context.test("buildBuy encodes the seed-derived buyerPk when omitted", () => {
    const expectedBuyerPk = "3810507044142107407816169227538746335890753482768752548807909754221418462621";
    assert.equal(result.decodedPayload.buyerPk, expectedBuyerPk);
    assert.equal(result.decodedPayload.buyerKeyIndex, "900000001");
  });
  const explicitBuyerKeyIndex = chooseUnusedBuyerKeyIndex(() => 900000002n);
  const explicitBuyerPk = String(
    (await deriveBuyerOneTimeKeyFromSeed({ seedHex: testBuyWalletSeedHex, keyIndex: explicitBuyerKeyIndex })).buyerPk,
  );
  const explicitBuyerKeyBuy = await buildBuy({
    ...buyInput,
    buyerKeyIndex: explicitBuyerKeyIndex,
    buyerPk: explicitBuyerPk,
  });
  assert.equal(explicitBuyerKeyBuy.decodedPayload.buyerPk, explicitBuyerPk);
  assert.deepEqual(explicitBuyerKeyBuy.outputs, result.outputs);
  assert.deepEqual(explicitBuyerKeyBuy.paymentCheck, result.paymentCheck);
  await context.test("buildBuy produces byte-identical drafts with a matching explicit buyerPk", async () => {
    const comparisonKeyIndex = "900000003";
    const comparisonBuyerPk = String(
      (await deriveBuyerOneTimeKeyFromSeed({ seedHex: testBuyWalletSeedHex, keyIndex: comparisonKeyIndex })).buyerPk,
    );
    const comparisonOptions = { ...buyInput, buyerKeyIndex: comparisonKeyIndex };
    const withoutSuppliedPk = await buildBuyDraftInChildProcess(comparisonOptions);
    const withSuppliedPk = await buildBuyDraftInChildProcess(comparisonOptions, comparisonBuyerPk);
    assert.equal(withSuppliedPk, withoutSuppliedPk);
  });
  await context.test("a single-UTXO BUY pays the reveal from the commit change", async () => {
    const singleFunding = { ...buyInput.carrierFundingUtxo, amountSats: "300000" };
    const singleOptions = {
      ...buyInput,
      buyerUtxos: [],
      carrierFundingUtxo: singleFunding,
      buyerKeyIndex: chooseUnusedBuyerKeyIndex(() => 900000004n),
      revealFromCommitChange: true,
    };
    await assert.rejects(buildBuy({ ...singleOptions, buyerUtxos: buyInput.buyerUtxos }), {
      code: "COMMIT_CHANGE_WITH_FUNDING",
    });
    await assert.rejects(buildBuy({ ...singleOptions, revealFromCommitChange: "yes" }), {
      name: "TypeError",
      message: "BUY revealFromCommitChange must be a boolean",
    });
    const commitPlan = planProofCarrierCommit({
      carrierFundingUtxo: singleFunding,
      feeRateSatVb: 1,
      network: "regtest",
    });
    const single = await buildBuy(singleOptions);
    assertSigningPlanMatchesPsbts(single);
    const commitTx = Transaction.fromPSBT(Uint8Array.from(Buffer.from(single.commitPsbt, "base64")));
    const revealTx = Transaction.fromPSBT(Uint8Array.from(Buffer.from(single.psbt, "base64")));
    // Inputs: the seller's anchor, the carrier (commit:0) and the commit change (commit:1).
    assert.equal(revealTx.inputsLength, 3);
    assert.equal(Buffer.from(revealTx.getInput(1).txid).toString("hex"), commitTx.id);
    assert.equal(revealTx.getInput(1).index, 0);
    assert.equal(Buffer.from(revealTx.getInput(2).txid).toString("hex"), commitTx.id);
    assert.equal(revealTx.getInput(2).index, 1);
    assert.equal(revealTx.getInput(2).witnessUtxo.amount.toString(), commitPlan.commitChangeSats);
    assert.deepEqual(
      commitTx.inputs.map((input) => input.sequence),
      [0xfffffffd],
    );
    assert.deepEqual(
      revealTx.inputs.map((input) => input.sequence),
      [0xffffffff, 0xffffffff, 0xfffffffd],
    );
    assert.equal(single.commitFeeSats, commitPlan.commitFeeSats);
    for (const role of ["seller", "referrer", "node"]) {
      assert.equal(
        single.outputs.find((x) => x.role === role).amountSats,
        result.outputs.find((x) => x.role === role).amountSats,
      );
    }
    assert.equal(single.verifiedPayment, true);
  });
  const decoded = Transaction.fromPSBT(Uint8Array.from(Buffer.from(result.psbt, "base64")));
  assert.equal(decoded.inputsLength, 3);
  assert.equal(result.decodedPayload.referrerPk, "4242");
  assert.equal(result.psbts.length, 2);
  assert.equal(result.outputs.find((x) => x.role === "seller").amountSats, "110400");
  assert.equal(result.outputs.find((x) => x.role === "referrer").amountSats, "6000");
  assert.equal(result.outputs.find((x) => x.role === "node").amountSats, "6100");
  assert.equal(result.outputs.find((x) => x.role === "seller").scriptHex, sellerScriptHex);
  assert.equal(result.verifiedPayment, true);
  const noRefResult = await buildBuy({
    selectedLots: [{ listingTxid, lotIndex: 0 }],
    buyerUtxos: [
      {
        txid: "68".repeat(32),
        index: 1,
        scriptHex: buyerScriptHex,
        amountSats: "200000",
      },
    ],
    carrierFundingUtxo: {
      txid: "79".repeat(32),
      index: 0,
      scriptHex: buyerScriptHex,
      amountSats: "100000",
      confirmedHeight: 0,
    },
    carrierSigningPubKeyHex: Buffer.from(pubSchnorr(anchorSecret)).toString("hex"),
    walletSeedHex: testBuyWalletSeedHex,
    buyerKeyIndex: createRandomBuyerKeyIndex(),
    feeRateSatVb: 1,
    statusView: view,
  });
  assert.equal(noRefResult.outputs.find((x) => x.role === "no-referrer").amountSats, "6000");
  assert.equal(noRefResult.outputs.find((x) => x.role === "node").amountSats, "6100");
  assert.equal(noRefResult.verifiedPayment, true);
  const referencePayload = createMultiListingBuyPayload({
    anchors: result.decodedPayload.anchors,
    outputs: result.outputs.map((row) => ({
      sats: Number(row.amountSats),
      scriptHex: row.scriptHex,
    })),
    buyerPk: result.decodedPayload.buyerPk,
    buyerKeyIndex: result.decodedPayload.buyerKeyIndex,
    referrerPk: result.decodedPayload.referrerPk,
    referrerScriptHex: result.decodedPayload.referrerScriptHex,
    rulesVersion: result.decodedPayload.rulesVersion,
    buyerPaidOutputIndexes: result.decodedPayload.buyerPaidOutputIndexes,
    referrerOutputIndex: result.decodedPayload.referrerOutputIndex,
    nodeFeeOutputIndexes: result.decodedPayload.nodeFeeOutputIndexes,
    fixedNodeFeeOutputIndex: result.decodedPayload.fixedNodeFeeOutputIndex,
  });
  assert.equal(
    result.payloadHex,
    referencePayload.payloadHex,
    "browser payload encoding matches the consensus encoder",
  );
  await assert.rejects(
    () =>
      buildBuy({
        selectedLots: [{ listingTxid, lotIndex: 0 }],
        buyerUtxos: [
          {
            txid: "66".repeat(32),
            index: 1,
            scriptHex: buyerScriptHex,
            amountSats: "200000",
          },
        ],
        carrierFundingUtxo: {
          txid: "77".repeat(32),
          index: 0,
          scriptHex: buyerScriptHex,
          amountSats: "100000",
          confirmedHeight: 0,
        },
        carrierSigningPubKeyHex: Buffer.from(pubSchnorr(anchorSecret)).toString("hex"),
        walletSeedHex: testBuyWalletSeedHex,
        buyerKeyIndex: createRandomBuyerKeyIndex(),
        referralCode: testReferralCode("999"),
        feeRateSatVb: 1,
        statusView: view,
      }),
    /referrer|referral/i,
  );
  await assert.rejects(
    () =>
      buildBuy({
        selectedLots: [{ listingTxid, lotIndex: 1 }],
        buyerUtxos: [
          {
            txid: "66".repeat(32),
            index: 1,
            scriptHex: buyerScriptHex,
            amountSats: "200000",
          },
        ],
        carrierFundingUtxo: {
          txid: "77".repeat(32),
          index: 0,
          scriptHex: buyerScriptHex,
          amountSats: "100000",
          confirmedHeight: 0,
        },
        carrierSigningPubKeyHex: Buffer.from(pubSchnorr(anchorSecret)).toString("hex"),
        walletSeedHex: testBuyWalletSeedHex,
        buyerKeyIndex: createRandomBuyerKeyIndex(),
        feeRateSatVb: 1,
        statusView: view,
      }),
    /open|unknown/i,
  );
});

test("a MINT draft's key index: released before signing it is reusable, after handing to signing never", async () => {
  const carrierSecret = new Uint8Array(32);
  carrierSecret[31] = 52;
  let coin = 0;
  const utxo = (amountSats) => ({
    txid: (++coin).toString(16).padStart(64, "b"),
    index: 0,
    scriptHex: paymentScriptHex,
    amountSats,
    confirmedHeight: 0,
  });
  const build = (mintKeyIndex) =>
    buildMint({
      requestedShares: 1,
      fundingUtxos: [utxo("3000000")],
      carrierFundingUtxo: utxo("100000"),
      carrierSigningPubKeyHex: Buffer.from(pubSchnorr(carrierSecret)).toString("hex"),
      feeRateSatVb: 1,
      statusView: { ...RULE_STATE, protocol: protocolStatus, height: 100, config, mint: { mintedShares: 0 } },
      walletSeedHex: mintKeyFixture.seedHex,
      mintKeyIndex,
    });
  const notHeld = { code: "MINT_KEY_INDEX_NOT_HELD" };
  const signing = { code: "MINT_KEY_INDEX_ALREADY_SIGNING" };

  // Draft, stop before signing (referral notice, new terms), release, rebuild on the same index.
  const first = await build(40);
  assert.match(first.mintKeyToken, /^[0-9a-f]{32}$/);
  await assert.rejects(build(40), { code: "MINT_KEY_INDEX_DRAFTED" });
  assert.throws(() => releaseUnsignedMintKeyIndex({ mintKeyIndex: 40 }), notHeld);
  assert.throws(() => releaseUnsignedMintKeyIndex({ mintKeyIndex: 40, mintKeyToken: "00".repeat(16) }), notHeld);
  releaseUnsignedMintKeyIndex(first);
  assert.throws(() => releaseUnsignedMintKeyIndex(first), notHeld, "released twice");
  const rebuilt = await build(40);
  assert.equal(rebuilt.mintKeyIndex, 40);
  assert.notEqual(rebuilt.mintKeyToken, first.mintKeyToken);
  // The first draft's token does not touch the rebuilt draft's hold.
  assert.throws(() => markMintKeyIndexSigning(first), notHeld);

  // Handed to signing: neither released nor rebuilt, whatever the token.
  markMintKeyIndexSigning(rebuilt);
  assert.throws(() => releaseUnsignedMintKeyIndex(rebuilt), signing);
  assert.throws(() => markMintKeyIndexSigning(rebuilt), signing);
  // Review 26 low-3: the code is new, the text is what the website matched before it.
  await assert.rejects(build(40), { code: "MINT_KEY_INDEX_USED", message: "mintKeyIndex 40 was already used" });

  // Another draft's index with this draft's token, and an index never drafted, are refused.
  const other = await build(41);
  assert.throws(() => releaseUnsignedMintKeyIndex({ mintKeyIndex: 41, mintKeyToken: rebuilt.mintKeyToken }), notHeld);
  assert.throws(() => releaseUnsignedMintKeyIndex({ mintKeyIndex: 42, mintKeyToken: other.mintKeyToken }), notHeld);
  releaseUnsignedMintKeyIndex(other);

  // Review 25 L-1: two builds of one index at the same time; only one returns a draft.
  const results = await Promise.allSettled([build(50), build(50)]);
  const built = results.filter((result) => result.status === "fulfilled");
  const refused = results.filter((result) => result.status === "rejected");
  assert.equal(built.length, 1);
  assert.equal(refused.length, 1);
  assert.equal(refused[0].reason.code, "MINT_KEY_INDEX_DRAFTED");
  releaseUnsignedMintKeyIndex(built[0].value);
  assert.equal((await build(50)).mintKeyIndex, 50);
});

test("a MINT build that fails its post-build check gives its key index back and keeps its own error", async () => {
  const carrierSecret = new Uint8Array(32);
  carrierSecret[31] = 53;
  let coin = 0;
  const utxo = (amountSats) => ({
    txid: (++coin).toString(16).padStart(64, "c"),
    index: 0,
    scriptHex: paymentScriptHex,
    amountSats,
    confirmedHeight: 0,
  });
  const build = (mintKeyIndex, mint = { mintedShares: 0 }) =>
    buildMint({
      requestedShares: 1,
      fundingUtxos: [utxo("3000000")],
      carrierFundingUtxo: utxo("100000"),
      carrierSigningPubKeyHex: Buffer.from(pubSchnorr(carrierSecret)).toString("hex"),
      feeRateSatVb: 1,
      statusView: { ...RULE_STATE, protocol: protocolStatus, height: 100, config, mint },
      walletSeedHex: mintKeyFixture.seedHex,
      mintKeyIndex,
    });

  // Review 25 L-8: the payload is encoded after the build read the mint position, so switching the process-wide header
  // version there makes the payload carry another version than statusView.ruleVersion; the post-build check refuses it.
  const previousRuleVersion = currentPayloadRuleVersion();
  const switchingMint = {
    mintedShares: 0,
    get mintSoldAtomic() {
      setPayloadRuleVersion(RULE_STATE.ruleVersion + 1);
      return undefined;
    },
  };
  await assert.rejects(build(70, switchingMint), { code: "PAYLOAD_RULE_VERSION_MISMATCH" });
  assert.equal(currentPayloadRuleVersion(), previousRuleVersion);
  // The failed draft's index was given back: the same index builds again.
  const rebuilt = await build(70);
  assert.equal(rebuilt.mintKeyIndex, 70);
  releaseUnsignedMintKeyIndex(rebuilt);

  // Review 26 low-2: a release that is refused (a scan saw the index on chain meanwhile) does not replace the build's
  // error, and leaves the index used.
  const draft = await build(71);
  const onChain = await deriveMintOneTimeKeyFromSeed({ ...mintKeyFixture, keyIndex: 71 });
  const pkHex = (pk) => (typeof pk === "string" ? pk : Buffer.from(pk).toString("hex"));
  await scanMintKeys({
    walletSeedHex: mintKeyFixture.seedHex,
    isMintOwnerPk: (buyerPk) => pkHex(buyerPk) === pkHex(onChain.buyerPk),
    gapLimit: 80,
  });
  assert.throws(() => releaseUnsignedMintKeyIndex(draft), { code: "MINT_KEY_INDEX_ALREADY_SIGNING" });
  assert.doesNotThrow(() => releaseFailedMintDraft(draft));
  await assert.rejects(build(71), { code: "MINT_KEY_INDEX_USED", message: "mintKeyIndex 71 was already used" });
});

test("buildMint derives MINT payload and commit/reveal PSBTs from intent and status config", async () => {
  const carrierSecret = new Uint8Array(32);
  carrierSecret[31] = 51;
  const funding = {
    txid: "a1".repeat(32),
    index: 0,
    scriptHex: paymentScriptHex,
    amountSats: "3000000",
  };
  const carrierFunding = {
    txid: "a2".repeat(32),
    index: 0,
    scriptHex: paymentScriptHex,
    amountSats: "100000",
    confirmedHeight: 0,
  };
  const mintKeyIndex = 7;
  const mintKey = await deriveMintOneTimeKeyFromSeed({ ...mintKeyFixture, keyIndex: mintKeyIndex });
  const mintOptions = {
    requestedShares: 1,
    fundingUtxos: [funding],
    carrierFundingUtxo: carrierFunding,
    carrierSigningPubKeyHex: Buffer.from(pubSchnorr(carrierSecret)).toString("hex"),
    feeRateSatVb: 1,
    statusView: { ...RULE_STATE, protocol: protocolStatus, height: 100, config, mint: { mintedShares: 0 } },
    mintKeyIndex,
  };
  await assert.rejects(buildMint(mintOptions), /wallet seed must be 16 to 64 bytes in hex/);
  const draft = await buildMint({ ...mintOptions, walletSeedHex: mintKeyFixture.seedHex });
  await assert.rejects(buildMint({ ...mintOptions, walletSeedHex: mintKeyFixture.seedHex }), {
    code: "MINT_KEY_INDEX_DRAFTED",
  });
  assert.equal(draft.operation, "MINT");
  assertSigningPlanMatchesPsbts(draft);
  assert.equal(draft.mintKeyIndex, 7);
  assert.equal(draft.payload.requestedShares, 1);
  assert.equal(draft.payload.paymentSats, "90000");
  assert.equal(draft.psbts.length, 2);
  const [commit, reveal] = draft.psbts.map((psbt) =>
    Transaction.fromPSBT(Uint8Array.from(Buffer.from(psbt, "base64"))),
  );
  assert.equal(commit.outputsLength, 2);
  assert.equal(reveal.inputsLength, 2);
  assert.deepEqual(
    commit.inputs.map((input) => input.sequence),
    [0xfffffffd],
  );
  assert.deepEqual(
    reveal.inputs.map((input) => input.sequence),
    [0xfffffffd, 0xffffffff],
  );
  const carrierInput = reveal.inputs[reveal.inputsLength - 1];
  assert.equal(carrierInput.tapLeafScript.length, 1);
  assert.equal(Buffer.from(carrierInput.tapLeafScript[0][1]).includes(Buffer.from(draft.payloadHex, "hex")), true);
  assert.equal(draft.decodedPayload.requestedShares, 1);
  assert.equal(String(draft.decodedPayload.buyerPk), mintKey.buyerPk);
  assert.equal(draft.payload.keys.buyerViewSecretKeyHex, mintKey.buyerViewSecretKeyHex);
  const recoveredNotes = await deriveMintNotes({
    record: draft.decodedPayload,
    txid: "ab".repeat(32),
    allocatedShares: 1,
    mintSoldAtomic: 0n,
    config,
  });
  assert.equal(recoveredNotes.buyer.value, ATOMIC_PER_SHARE.toString());
  assert.equal(recoveredNotes.buyer.ownerPk, mintKey.buyerPk);
  assert.equal(draft.outputs[0].scriptHex, config.mint.p2a_marker_script);
  assert.equal(draft.outputs.find((row) => row.scriptHex === config.mint.treasury_script).sats, 90_000);
  assert.deepEqual(draft.paymentChoices, {
    exactTreasurySats: "90000",
    nextStageBufferedTreasurySats: "90000",
    selectedTreasurySats: "90000",
  });
});

test("buildMint refuses mainnet until its fixed MINT start height is frozen", async () => {
  const mainnetConfig = structuredClone(config);
  mainnetConfig.protocol.network = "mainnet";
  await assert.rejects(buildMint({ statusView: { ...RULE_STATE, height: 0, config: mainnetConfig } }), {
    name: "TypeError",
    message: "mint start height is not frozen for mainnet",
  });
});

test("buildMint pays a referrer from its public ZSAT address and rejects other address kinds", async () => {
  const carrierSecret = new Uint8Array(32);
  carrierSecret[31] = 52;
  const viewPk = x25519.getPublicKey(new Uint8Array(32).fill(44));
  const referrerOwnerPk = "1234567890123456789";
  const referrerAddress = encodeReferralCode({
    network: "regtest",
    ownerPk: referrerOwnerPk,
    viewPk,
  });
  const referralMintKeyIndex = 8;
  const referralMintKey = await deriveMintOneTimeKeyFromSeed({
    ...mintKeyFixture,
    keyIndex: referralMintKeyIndex,
  });
  const mintArguments = {
    requestedShares: 1,
    fundingUtxos: [
      {
        txid: "a3".repeat(32),
        index: 0,
        scriptHex: paymentScriptHex,
        amountSats: "300000",
      },
    ],
    carrierFundingUtxo: {
      txid: "a4".repeat(32),
      index: 0,
      scriptHex: paymentScriptHex,
      amountSats: "100000",
      confirmedHeight: 0,
    },
    carrierSigningPubKeyHex: Buffer.from(pubSchnorr(carrierSecret)).toString("hex"),
    feeRateSatVb: 1,
    statusView: { ...RULE_STATE, protocol: protocolStatus, height: 100, config, mint: { mintedShares: 0 } },
    walletSeedHex: mintKeyFixture.seedHex,
    mintKeyIndex: referralMintKeyIndex,
  };
  const draft = await buildMint({ ...mintArguments, referrerAddress });
  assert.equal(String(draft.decodedPayload.referral.referrerPk), referrerOwnerPk);
  const mintedNotes = await deriveMintNotes({
    record: draft.decodedPayload,
    txid: "ac".repeat(32),
    allocatedShares: 1,
    mintSoldAtomic: 0n,
    config,
  });
  assert.equal(mintedNotes.referral.ownerPk, referrerOwnerPk);
  assert.equal(
    Buffer.from(draft.decodedPayload.referral.referrerViewPk).toString("hex"),
    Buffer.from(viewPk).toString("hex"),
  );
  assert.equal(draft.decodedPayload.referral.referrerCiphertext.length > 0, true);
  const mainnetAddress = encodeReferralCode({
    network: "mainnet",
    ownerPk: referrerOwnerPk,
    viewPk,
  });
  await assert.rejects(buildMint({ ...mintArguments, referrerAddress: mainnetAddress }), {
    code: "ADDRESS_WRONG_NETWORK",
  });
  await assert.rejects(
    buildMint({
      ...mintArguments,
      referrerAddress: "bcrt1qs758ursh4q9z627kt3pp5yysm78ddny6txaqgw",
    }),
    {
      code: "ADDRESS_IS_BITCOIN_ADDRESS",
    },
  );
  await assert.rejects(
    buildMint({
      ...mintArguments,
      referrerSpendSecret: "57",
      referrerViewSecret: "57".repeat(32),
    }),
    /referrer secrets are no longer accepted/,
  );
});

test("buildMint rejects a ZSAT payment address where a referral code is required", async () => {
  const viewPk = x25519.getPublicKey(new Uint8Array(32).fill(44));
  const paymentAddress = encodeZsatAddress({ network: "regtest", ownerPk: "77", viewPk });
  const carrierSecret = new Uint8Array(32);
  carrierSecret[31] = 52;
  await assert.rejects(
    buildMint({
      requestedShares: 1,
      fundingUtxos: [{ txid: "a5".repeat(32), index: 0, scriptHex: paymentScriptHex, amountSats: "300000" }],
      carrierFundingUtxo: {
        txid: "a6".repeat(32),
        index: 0,
        scriptHex: paymentScriptHex,
        amountSats: "100000",
        confirmedHeight: 0,
      },
      carrierSigningPubKeyHex: Buffer.from(pubSchnorr(carrierSecret)).toString("hex"),
      feeRateSatVb: 1,
      statusView: { ...RULE_STATE, protocol: protocolStatus, height: 100, config, mint: { mintedShares: 0 } },
      walletSeedHex: mintKeyFixture.seedHex,
      mintKeyIndex: 9,
      referrerAddress: paymentAddress,
    }),
    { code: "ADDRESS_IS_PAYMENT_ADDRESS" },
  );
});

test("MINT fee preview reports both cross-stage amounts and the configured voucher wallet", () => {
  const quote = previewFees({
    operation: "MINT",
    feeRateSatVb: 2,
    estimatedVsize: 100,
    requestedShares: 10,
    statusView: { ...RULE_STATE, protocol: protocolStatus, config, mint: { mintedShares: 895 } },
  });
  assert.equal(quote.treasuryPaymentSats, "1665000");
  assert.equal(quote.nextStageBufferedTreasuryPaymentSats, "1710000");
  assert.equal(quote.voucherPayoutSats, "25000");
  assert.equal(quote.voucherPayoutScriptHex, config.mint.voucher_payout_script);
  assert.equal(quote.stageNotice, "本笔跨段，后 5 份按下一段价格");
});

test("buildStake requires trusted validator proof key instead of caller-selected key", async () => {
  await assert.rejects(
    buildStake({
      stake: {
        stakeAtomic: "10",
        nodePayoutScriptHex: `5120${"ab".repeat(32)}`,
        nodeSignPk: "cd".repeat(32),
        unstakeRefundPk: "123",
        unstakeRefundViewPkHex: "ef".repeat(32),
        unstakeRecognitionCiphertextHex: "fe".repeat(176),
        noteRoot: "456",
        changeCiphertextHex: "12".repeat(176),
      },
      stakeProof: { proof: dummyProof, publicSignals: Array(12).fill("0") },
      outputs: [{ sats: 240, scriptHex: "51024e73" }],
      fundingUtxos: [
        {
          txid: "81".repeat(32),
          index: 0,
          scriptHex: paymentScriptHex,
          amountSats: "100000",
        },
      ],
      carrierFundingUtxo: {
        txid: "82".repeat(32),
        index: 0,
        scriptHex: paymentScriptHex,
        amountSats: "100000",
      },
      carrierSigningPubKeyHex: "83".repeat(32),
      feeRateSatVb: 3,
      statusView: { ...RULE_STATE, protocol: protocolStatus, config: { market: { dust_threshold_sats: 546 } } },
    }),
    /trusted STAKE verification key/,
  );
});

test("prepareStake derives its payload and hbody from the caller proof statement", () => {
  const result = prepareStake({
    stake: {
      stakeAtomic: "10",
      nodePayoutScriptHex: `5120${"ab".repeat(32)}`,
      nodeSignPk: "cd".repeat(32),
      unstakeRefundPk: "123",
      unstakeRefundViewPkHex: "ef".repeat(32),
      unstakeRecognitionCiphertextHex: "fe".repeat(176),
      noteRoot: "456",
      changeCiphertextHex: "12".repeat(176),
    },
    outputs: [{ sats: 240, scriptHex: "51024e73" }],
  });
  assert.equal(result.operation, "STAKE_PREPARE");
  assert.equal(result.payload.hbody, result.hbody);
  assert.ok(result.payloadHex);
});

test("buildTransfer refuses to build when trusted validator proof key is absent", async () => {
  const outputs = [];
  const envelopeHex = "02".repeat(38);
  const ciphertextsHex = ["00".repeat(176), "00".repeat(176)];
  const hbody = computeHbody({
    outputs: [],
    envelope: Bytes.from(envelopeHex, "hex"),
    noteCiphertext: Bytes.concat(ciphertextsHex.map((ciphertext) => Bytes.from(ciphertext, "hex"))),
  }).toString();
  const proofResult = {
    payloadHex: Buffer.from(
      encodeCanonicalBinaryPayloadBrowser("TRANSFER", {
        type: "TRANSFER",
        version: 1,
        root: "1",
        creditsSpent: 0,
        hbody,
        envelopeHex,
        ciphertextsHex,
        proof: dummyProof,
        nullifiers: ["1", "2"],
        outputCommitments: ["3", "4"],
      }),
    ).toString("hex"),
    hbody,
    outputs,
  };
  await assert.rejects(
    buildTransfer({
      proofResult,
      outputs: [],
      fundingUtxos: [],
      carrierFundingUtxo: {},
      carrierSigningPubKeyHex: "83".repeat(32),
      feeRateSatVb: 1,
      statusView: { ...RULE_STATE, protocol: protocolStatus, config: { market: {} } },
    }),
    /trusted TRANSFER verification key/,
  );
});

test("prepareTransfer rejects output edits that would invalidate the local proof hbody", () => {
  const statement = {
    type: "TRANSFER",
    version: 1,
    root: "1",
    creditsSpent: 0,
    hbody: "1",
    envelopeHex: "020100000000".padEnd(76, "0"),
    ciphertextsHex: ["00".repeat(176), "00".repeat(176)],
    nullifiers: ["1", "2"],
    outputCommitments: ["3", "4"],
    proof: dummyProof,
  };
  const proofResult = {
    payloadHex: Buffer.from(encodeCanonicalBinaryPayloadBrowser("TRANSFER", statement)).toString("hex"),
    outputs: [{ sats: 240, scriptHex: "51024e73" }],
  };
  assert.throws(
    () =>
      prepareTransfer({
        proofResult,
        outputs: [{ sats: 241, scriptHex: "51024e73" }],
      }),
    /proof-bound hbody/,
  );
});

test("prepareTransfer and buildTransfer use the core relay-script hbody encoding", async () => {
  const outputs = [{ sats: 240, scriptHex: "51024e73" }];
  const relayNodePayoutScriptHex = `5120${"44".repeat(32)}`;
  const statement = {
    type: "TRANSFER",
    version: 1,
    root: "1",
    creditsSpent: 0,
    envelopeHex: "02".repeat(38),
    ciphertextsHex: ["11".repeat(176), "22".repeat(176)],
    relayNodePayoutScriptHex,
    nullifiers: ["1", "2"],
    outputCommitments: ["3", "4"],
    proof: dummyProof,
  };
  statement.hbody = computeHbody({
    outputs: outputs.map((output) => ({
      valueSats: output.sats,
      script: Bytes.from(output.scriptHex, "hex"),
    })),
    envelope: Bytes.from(statement.envelopeHex, "hex"),
    noteCiphertext: Bytes.concat(statement.ciphertextsHex.map((ciphertext) => Bytes.from(ciphertext, "hex"))),
    relayNodePayoutScriptHex,
  }).toString();
  const proofResult = {
    payloadHex: Buffer.from(encodeCanonicalBinaryPayloadBrowser("TRANSFER", statement)).toString("hex"),
    outputs,
    hbody: statement.hbody,
  };

  assert.equal(prepareTransfer({ proofResult, outputs }).hbody, statement.hbody);
  await assert.rejects(
    buildTransfer({
      proofResult,
      outputs,
      statusView: { ...RULE_STATE, protocol: protocolStatus, config: { market: {} } },
    }),
    /trusted TRANSFER verification key/,
  );
  assert.throws(() => prepareTransfer({ proofResult, outputs: [{ ...outputs[0], sats: 241 }] }), /proof-bound hbody/);
  const altered = { ...statement, relayNodePayoutScriptHex: `5120${"55".repeat(32)}` };
  const alteredProof = {
    ...proofResult,
    payloadHex: Buffer.from(encodeCanonicalBinaryPayloadBrowser("TRANSFER", altered)).toString("hex"),
  };
  assert.throws(() => prepareTransfer({ proofResult: alteredProof, outputs }), /proof-bound hbody/);
});

test("browser LIST payload matches canonical v2 encoder and round-trips its intent", () => {
  const fields = {
    shareTableAtomic: ["1000000000000000", "500000000000000"],
    sharePricesSats: [120, 110],
    anchorOutputIndexes: [0, 1],
    outputs: [
      { sats: 330, scriptHex: "0014" + "11".repeat(20) },
      { sats: 330, scriptHex: "0014" + "22".repeat(20) },
      { sats: 240, scriptHex: "51024e73" },
    ],
    sellerRefundPk: "123",
    sellerRefundViewPkHex: "01".repeat(32),
    sellerRecognitionCiphertextHex: "02".repeat(176),
    nodePayoutScriptHex: "0014" + "33".repeat(20),
    rulesVersion: 1,
    refHeight: 0,
    currentPrice: 120,
    noteRoot: "456",
    changeCiphertextHex: "03".repeat(176),
  };
  const canonical = createListingPayload(fields);
  const browser = createListingPayloadBrowser(fields);
  assert.equal(browser.payloadHex, canonical.payloadHex);
  const decoded = decodeMarketPayloadBrowser(browser.payloadHex);
  assert.equal(decoded.type, "LIST");
  assert.equal(decoded.refHeight, fields.refHeight);
  assert.equal(decoded.shareTableHash, canonical.shareTableHash);
  assert.equal(decoded.hbody, canonical.hbody);
});

test("buildList rejects off-tick prices and stale refHeight before needing proof material", async () => {
  const args = {
    lots: [{ valueAtomic: "1000000000000000", unitPriceSats: 121 }],
    feeMode: "self",
    refHeight: 96,
    anchorSigningPubKeyHex: "11".repeat(32),
    feeRateSatVb: 1,
    statusView: {
      ...RULE_STATE,
      height: 100,
      config: { market: { min_lot_price_sats: 100000 } },
      market: {
        open: true,
        currentPrice: 120,
        priceHistory: [
          { height: 96, price: 120 },
          { height: 90, price: 110 },
        ],
        allowedRefHeights: [90, 96],
      },
    },
  };
  await assert.rejects(buildList(args), /not on a tick/i);
  await assert.rejects(
    buildList({
      ...args,
      lots: [{ valueAtomic: "1000000000000000", unitPriceSats: 120 }],
      refHeight: 0,
    }),
    /refHeight/i,
  );
});

test("prepareList builds a stable hbody and fee plan for local proof generation", async () => {
  const anchorSecret = new Uint8Array(32);
  anchorSecret[31] = 31;
  const carrierSecret = new Uint8Array(32);
  carrierSecret[31] = 32;
  const sourceScriptHex = "0014" + "44".repeat(20);
  const args = {
    lots: [{ valueAtomic: "100000000000000000", unitPriceSats: 120 }],
    noteRoot: "456",
    changeCiphertextHex: "01".repeat(176),
    sellerRefundPk: "123",
    sellerRefundViewPkHex: "02".repeat(32),
    sellerRecognitionCiphertextHex: "03".repeat(176),
    fundingUtxos: [
      {
        txid: "51".repeat(32),
        index: 0,
        scriptHex: sourceScriptHex,
        amountSats: "1000000",
      },
    ],
    carrierFundingUtxo: {
      txid: "52".repeat(32),
      index: 0,
      scriptHex: sourceScriptHex,
      amountSats: "100000",
    },
    carrierSigningPubKeyHex: Buffer.from(pubSchnorr(carrierSecret)).toString("hex"),
    anchorSigningPubKeyHex: Buffer.from(pubSchnorr(anchorSecret)).toString("hex"),
    feeRateSatVb: 1,
    refHeight: 96,
    feeMode: "self",
    statusView: {
      ...RULE_STATE,
      height: 100,
      config: {
        protocol: { network: "regtest" },
        market: {
          min_lot_price_sats: 100000,
          seller_payout_bps: 9200,
          anchor_refund_sats_per_share: 330,
          carrier_commit_sats: 50000,
          dust_threshold_sats: 546,
          market_rules_version: 1,
        },
        nodes: { digest_interval_blocks: 144 },
        mint: { p2a_marker_sats: 240, p2a_marker_script: "51024e73" },
      },
      market: {
        open: true,
        currentPrice: 120,
        priceHistory: [{ height: 96, price: 120 }],
        allowedRefHeights: [96],
      },
      nodes: {
        marketOpenedAtHeight: 50,
        digests: [{ stakeTxid: "77".repeat(32), height: 96, stateRoot: "99".repeat(32) }],
        stakes: [
          {
            nodePayoutScriptHex: "0014" + "66".repeat(20),
            stakeTxid: "77".repeat(32),
            stakeAtomic: "10000000000000",
            nodeSignPk: "88".repeat(32),
            stakedAtHeight: 1,
            unstakeRequestedHeight: null,
            unstakeCompleted: false,
          },
        ],
      },
    },
  };
  const first = await prepareList({ ...args, feeMode: "self" }),
    second = await prepareList({ ...args, feeMode: "self" });
  await assert.rejects(prepareList({ ...args, feeMode: undefined }), { code: "SELF_FEE_MODE_REQUIRED" });
  assert.equal(first.operation, "LIST_PREPARE");
  assert.equal(first.hbody, second.hbody);
  assert.equal(first.changeSats, second.changeSats);
  assert.equal(first.outputs.length, 3);
  assert.equal(first.vPubOutAtomic, "100000000000000000");
  assert.ok(first.estimatedVsize > 0);
  assert.equal(first.creditsSpent, 0);
  assert.equal(first.payload.creditsSpent, first.creditsSpent);
  // Plan B: the seller picks no node, so a self-funded LIST needs no staked node in the status view and names none.
  assert.equal(Object.hasOwn(first.payload, "nodePayoutScriptHex"), false);
  assert.equal(Object.hasOwn(first.payload, "relayNodePayoutScriptHex"), false);
  const withoutNodes = await prepareList({
    ...args,
    feeMode: "self",
    statusView: { ...RULE_STATE, ...args.statusView, nodes: { ...args.statusView.nodes, stakes: [], digests: [] } },
  });
  assert.equal(withoutNodes.hbody, first.hbody);
  // Single-UTXO LIST: the carrier alone covers this reveal, so the commit change stays in the wallet and the plan
  // matches a wallet-funded LIST whose funding UTXO was not needed either.
  const singleUtxoList = await prepareList({ ...args, fundingUtxos: [], revealFromCommitChange: true });
  assert.equal(singleUtxoList.hbody, first.hbody);
  assert.equal(singleUtxoList.changeSats, first.changeSats);
  assert.deepEqual(singleUtxoList.outputs, first.outputs);
  // At a high fee rate the carrier alone cannot pay the reveal, so the plan spends the commit change; it must equal a
  // wallet-funded LIST whose funding UTXO has the commit change's amount and script.
  const highRateSingle = {
    ...args,
    feeRateSatVb: 150,
    carrierFundingUtxo: { ...args.carrierFundingUtxo, amountSats: "500000" },
  };
  const highRateCommit = planProofCarrierCommit({
    carrierFundingUtxo: highRateSingle.carrierFundingUtxo,
    feeRateSatVb: 150,
    network: "regtest",
  });
  const singleHighRate = await prepareList({ ...highRateSingle, fundingUtxos: [], revealFromCommitChange: true });
  const walletHighRate = await prepareList({
    ...highRateSingle,
    fundingUtxos: [
      {
        txid: "53".repeat(32),
        index: 1,
        scriptHex: highRateCommit.commitChangeScriptHex,
        amountSats: highRateCommit.commitChangeSats,
      },
    ],
  });
  assert.equal(singleHighRate.changeSats, walletHighRate.changeSats);
  assert.ok(BigInt(singleHighRate.changeSats) > BigInt(highRateCommit.commitChangeSats) - 200_000n);
  assert.deepEqual(singleHighRate.outputs, walletHighRate.outputs);
  await assert.rejects(prepareList({ ...args, revealFromCommitChange: true }), { code: "COMMIT_CHANGE_WITH_FUNDING" });
  await assert.rejects(prepareList({ ...args, fundingUtxos: [], revealFromCommitChange: 1 }), {
    name: "TypeError",
    message: "LIST revealFromCommitChange must be a boolean",
  });
  const listQuoteRequest = prepareListRelayQuoteRequest({
    statusView: args.statusView,
    lots: args.lots,
    anchorSigningPubKeyHex: args.anchorSigningPubKeyHex,
    estimatedCommitVsize: 100,
    estimatedRevealVsize: 300,
    nullifiers: ["303"],
  });
  assert.equal(listQuoteRequest.operation, "LIST");
  assert.equal(listQuoteRequest.lotCount, args.lots.length);
  assert.deepEqual(
    listQuoteRequest.outputs.map(({ amountSats }) => amountSats),
    [...args.lots.map(() => String(args.statusView.config.market.anchor_refund_sats_per_share)), "240"],
  );
  const nodePayoutScriptHex = args.statusView.nodes.stakes[0].nodePayoutScriptHex;
  const relayQuote = {
    quoteId: "list-quote",
    operation: "LIST",
    nodePayoutScriptHex,
    carrierSigningPubKeyHex: Buffer.from(pubSchnorr(carrierSecret)).toString("hex"),
    feeRateSatPerVb: "1",
    requiredVouchers: "1",
    totalVsize: 400,
    lotCount: args.lots.length,
    expiresAt: Date.now() + 120_000,
    commit: { vsize: 100, feeSats: "100" },
    reveal: {
      vsize: 300,
      feeSats: "300",
      outputs: [...listQuoteRequest.outputs, { scriptHex: sourceScriptHex, amountSats: "1000" }],
    },
  };
  const privateRelayDraft = await prepareList({
    ...args,
    fundingUtxos: undefined,
    carrierFundingUtxo: undefined,
    privacyMode: "full_private",
    feeMode: undefined,
    availableCredits: 1,
    relayQuote,
  });
  assert.equal(privateRelayDraft.creditsSpent, 1);
  assert.equal(privateRelayDraft.downgraded, false);
  assert.equal(privateRelayDraft.outputs.length, listQuoteRequest.outputs.length + 1);
  assert.equal(privateRelayDraft.payload.relayNodePayoutScriptHex, nodePayoutScriptHex);
  assert.equal(Object.hasOwn(privateRelayDraft.payload, "nodePayoutScriptHex"), false);
  await assert.rejects(
    prepareList({
      ...args,
      fundingUtxos: undefined,
      carrierFundingUtxo: undefined,
      privacyMode: "full_private",
      feeMode: undefined,
      availableCredits: 1,
      relayQuote: { ...relayQuote, operation: "TRANSFER" },
    }),
    { message: "LIST relay quote operation differs from the listing" },
  );
  await assert.rejects(prepareList({ ...args, privacyMode: "full_private", availableCredits: 100 }), {
    code: "RELAY_QUOTE_REQUIRED",
  });
  // 6 sat/vB crosses the 4000-sat voucher boundary, but still requires a quote before charging.
  const boundaryVsize = first.estimatedVsize;
  const previewCommitVsize = Math.floor(boundaryVsize / 2);
  const previewRevealVsize = boundaryVsize - previewCommitVsize;
  const previewRequiredVouchers = requiredFullPrivateListVouchers(boundaryVsize, "6", args.lots.length).toString();
  const previewQuote = {
    operation: "LIST",
    totalVsize: boundaryVsize,
    feeRateSatPerVb: "6",
    requiredVouchers: previewRequiredVouchers,
    commit: { vsize: previewCommitVsize, feeSats: feeSatsForVsize("6", previewCommitVsize).toString() },
    reveal: { vsize: previewRevealVsize, feeSats: feeSatsForVsize("6", previewRevealVsize).toString() },
  };
  const preview = (availableCredits) =>
    previewFees({
      operation: "LIST",
      feeRateSatVb: 6,
      estimatedVsize: boundaryVsize,
      statusView: args.statusView,
      lots: args.lots,
      privacyMode: "full_private",
      availableCredits,
      relayQuote: previewQuote,
    });
  assert.equal(preview(2).requiredVouchers, 2);
  assert.throws(() => preview(1), { code: "VOUCHERS_INSUFFICIENT" });
  await assert.rejects(prepareList({ ...args, privacyMode: "full_private", availableCredits: 0 }), {
    code: "RELAY_QUOTE_REQUIRED",
  });
});

test("buildList refuses caller-selected verification keys when status has no trusted LIST key", async () => {
  const anchorSecret = new Uint8Array(32);
  anchorSecret[31] = 31;
  const carrierSecret = new Uint8Array(32);
  carrierSecret[31] = 32;
  const sourceScriptHex = "0014" + "44".repeat(20);
  const status = {
    ...RULE_STATE,
    height: 100,
    config: {
      protocol: { network: "regtest" },
      market: {
        min_lot_price_sats: 100000,
        seller_payout_bps: 9200,
        anchor_refund_sats_per_share: 330,
        carrier_commit_sats: 50000,
        dust_threshold_sats: 546,
        market_rules_version: 1,
      },
      nodes: { digest_interval_blocks: 144 },
      mint: { p2a_marker_sats: 240, p2a_marker_script: "51024e73" },
    },
    market: {
      open: true,
      currentPrice: 120,
      priceHistory: [{ height: 96, price: 120 }],
      allowedRefHeights: [96],
    },
    nodes: {
      marketOpenedAtHeight: 50,
      digests: [{ stakeTxid: "00".repeat(32), height: 96, stateRoot: "99".repeat(32) }],
      stakes: [
        {
          nodePayoutScriptHex: "0014" + "66".repeat(20),
          stakeTxid: "00".repeat(32),
          stakeAtomic: "10000000000000",
          nodeSignPk: "88".repeat(32),
          stakedAtHeight: 1,
          unstakeRequestedHeight: null,
          unstakeCompleted: false,
        },
      ],
    },
  };
  await assert.rejects(
    buildList({
      lots: [{ valueAtomic: "100000000000000000", unitPriceSats: 120 }],
      noteRoot: "456",
      changeCiphertextHex: "01".repeat(176),
      sellerRefundPk: "123",
      sellerRefundViewPkHex: "02".repeat(32),
      sellerRecognitionCiphertextHex: "03".repeat(176),
      fundingUtxos: [
        {
          txid: "51".repeat(32),
          index: 0,
          scriptHex: sourceScriptHex,
          amountSats: "1000000",
        },
      ],
      carrierFundingUtxo: {
        txid: "52".repeat(32),
        index: 0,
        scriptHex: sourceScriptHex,
        amountSats: "100000",
      },
      carrierSigningPubKeyHex: Buffer.from(pubSchnorr(carrierSecret)).toString("hex"),
      anchorSigningPubKeyHex: Buffer.from(pubSchnorr(anchorSecret)).toString("hex"),
      feeRateSatVb: 1,
      feeMode: "self",
      refHeight: 96,
      statusView: status,
      verificationKey: {},
      listingProof: { proof: dummyProof, publicSignals: Array(12).fill("0") },
    }),
    /statusView.*LIST.*verification key/i,
  );
});

test("buildCancel assembles a decoded bulk CANCEL carrier from open lots", () => {
  const listingTxid = "ef".repeat(32);
  const ownerSecret = new Uint8Array(32);
  ownerSecret[31] = 17;
  const internalSecret = new Uint8Array(32);
  internalSecret[31] = 18;
  const leaf = Uint8Array.from([0x20, ...pubSchnorr(ownerSecret), 0xac]);
  const carrier = p2tr(pubSchnorr(internalSecret), {
    script: leaf,
    leafVersion: 0xc0,
  });
  const anchorSecret = new Uint8Array(32);
  anchorSecret[31] = 19;
  const anchorPubkey = pubSchnorr(anchorSecret);
  const anchorScriptHex = Buffer.from(p2tr(anchorPubkey).script).toString("hex");
  const scriptHex = Buffer.from(carrier.script).toString("hex");
  const view = {
    ...RULE_STATE,
    config: {
      protocol: { network: "regtest" },
      mint: { p2a_marker_sats: 240, p2a_marker_script: "51024e73" },
      market: {
        anchor_refund_sats_per_share: 330,
        dust_threshold_sats: 546,
        carrier_commit_sats: 50000,
      },
    },
    market: {
      listings: [
        {
          id: listingTxid,
          lots: [0, 1].map((lotIndex) => ({
            lotIndex,
            status: "open",
            anchorScriptHex,
            anchorOutpoint: { txid: listingTxid, vout: lotIndex },
            anchorInput: {
              witnessUtxo: { scriptHex: anchorScriptHex, amountSats: "1" },
              tapLeafScript: carrier.tapLeafScript,
              tapInternalKey: Buffer.from(anchorPubkey).toString("hex"),
              tapMerkleRoot: carrier.tapMerkleRoot,
            },
          })),
        },
      ],
    },
  };
  const result = buildCancel({
    selectedLots: [
      { listingTxid, lotIndex: 0 },
      { listingTxid, lotIndex: 1 },
    ],
    fundingUtxo: {
      txid: "12".repeat(32),
      index: 0,
      scriptHex: paymentScriptHex,
      amountSats: "100000",
    },
    carrierSigningPubKeyHex: Buffer.from(pubSchnorr(ownerSecret)).toString("hex"),
    feeRateSatVb: 1,
    statusView: view,
  });
  assert.equal(result.decodedPayload.type, "CANCEL");
  assert.deepEqual(result.decodedPayload.lotIndexes, [0, 1]);
  assert.equal(result.psbts.length, 2);
  assert.deepEqual(inputSequences(result.commitPsbt), [0xfffffffd]);
  assert.deepEqual(inputSequences(result.revealPsbt), [0xffffffff, 0xffffffff, 0xffffffff]);
  const anchorInputs = cancelAnchorInputs(
    view,
    listingTxid.toUpperCase(),
    Buffer.from(anchorPubkey).toString("hex"),
    [0, 1],
  );
  assert.deepEqual(
    anchorInputs.map((input) => ({
      txid: input.txid,
      index: input.index,
      scriptHex: Buffer.from(input.witnessUtxo.script).toString("hex"),
      amount: input.witnessUtxo.amount,
      tapInternalKeyHex: Buffer.from(input.tapInternalKey).toString("hex"),
    })),
    [0, 1].map((index) => ({
      txid: listingTxid,
      index,
      scriptHex: Buffer.from(p2tr(anchorPubkey).script).toString("hex"),
      amount: 330n,
      tapInternalKeyHex: Buffer.from(anchorPubkey).toString("hex"),
    })),
  );
  assert.throws(
    () => cancelAnchorInputs(view, listingTxid, Buffer.from(pubSchnorr(ownerSecret)).toString("hex"), [0, 1]),
    (error) => error.code === "CANCEL_ANCHOR_NOT_OWNED" && error.message.includes("0, 1"),
  );
  assert.throws(
    () => cancelAnchorInputs(view, "ff".repeat(32), Buffer.from(anchorPubkey).toString("hex"), [0]),
    (error) => error.code === "CANCEL_LISTING_NOT_FOUND",
  );
  const mixedView = structuredClone(view);
  mixedView.market.listings[0].lots[1].anchorScriptHex = scriptHex;
  assert.throws(
    () => cancelAnchorInputs(mixedView, listingTxid, Buffer.from(anchorPubkey).toString("hex"), [0, 1]),
    (error) => error.code === "CANCEL_ANCHOR_NOT_OWNED" && error.message.includes("1"),
  );
  // An outpoint outside the named listing (for example the same seller's anchor in another listing) is refused.
  const foreignOutpointView = structuredClone(view);
  foreignOutpointView.market.listings[0].lots[1].anchorOutpoint = { txid: "cd".repeat(32), vout: 1 };
  assert.throws(
    () => cancelAnchorInputs(foreignOutpointView, listingTxid, Buffer.from(anchorPubkey).toString("hex"), [0, 1]),
    (error) => error.code === "CANCEL_ANCHOR_DATA_INVALID" && error.message.includes(`not in listing ${listingTxid}`),
  );
  assert.throws(
    () =>
      buildCancel({
        selectedLots: [{ listingTxid, lotIndex: 2 }],
        fundingUtxo: {
          txid: "12".repeat(32),
          index: 0,
          scriptHex: paymentScriptHex,
          amountSats: "100000",
        },
        carrierSigningPubKeyHex: Buffer.from(pubSchnorr(ownerSecret)).toString("hex"),
        anchorSigningPubKeyHex: Buffer.from(anchorPubkey).toString("hex"),
        feeRateSatVb: 1,
        statusView: view,
      }),
    (error) => error.code === "CANCEL_LOT_NOT_OPEN" && /not open/i.test(error.message),
  );
  // After an upgrade activates, the seller can still cancel a lot it expired (consensus refunds it in full); the
  // ownership and outpoint checks still apply, and sold or refunded lots stay refused.
  const expiredView = structuredClone(view);
  expiredView.market.listings[0].lots[1].status = "upgrade_expired";
  const expiredCancelArgs = {
    selectedLots: [
      { listingTxid, lotIndex: 0 },
      { listingTxid, lotIndex: 1 },
    ],
    fundingUtxo: { txid: "12".repeat(32), index: 0, scriptHex: paymentScriptHex, amountSats: "100000" },
    carrierSigningPubKeyHex: Buffer.from(pubSchnorr(ownerSecret)).toString("hex"),
    anchorSigningPubKeyHex: Buffer.from(anchorPubkey).toString("hex"),
    feeRateSatVb: 1,
    statusView: expiredView,
  };
  for (const build of [buildCancel, buildBrowserCancel]) {
    const expiredCancel = build(expiredCancelArgs);
    assert.equal(expiredCancel.decodedPayload.type, "CANCEL");
    assert.deepEqual(expiredCancel.decodedPayload.lotIndexes, [0, 1]);
    assert.equal(expiredCancel.payloadHex, result.payloadHex);
  }
  assert.throws(
    () => cancelAnchorInputs(expiredView, listingTxid, Buffer.from(pubSchnorr(ownerSecret)).toString("hex"), [1]),
    (error) => error.code === "CANCEL_ANCHOR_NOT_OWNED",
  );
  for (const status of ["sold", "refunded"]) {
    const closedView = structuredClone(view);
    closedView.market.listings[0].lots[1].status = status;
    assert.throws(
      () => buildCancel({ ...expiredCancelArgs, statusView: closedView }),
      (error) => error.code === "CANCEL_LOT_NOT_OPEN",
    );
  }
});

test("seller scan recognizes CANCEL and payload-free anchor-spend refunds from refund metadata", async () => {
  const seedHex = "71".repeat(32);
  const listingTxid = "72".repeat(32);
  const recognition = await createRefundRecognition({ seedHex, viewKeyIndex: 1 });
  const causes = ["CANCEL", "SPEND_WITHOUT_VALID_BUY"];
  const registered = registerMarketListing(createMarketLedger(), {
    listingTxid,
    lots: [0, 1].map((lotIndex) => ({
      valueAtomic: "12345",
      anchorOutpoint: { txid: listingTxid, vout: lotIndex },
    })),
    sellerRefundPk: recognition.sellerRefundPk,
    sellerRefundViewPkHex: recognition.sellerRefundViewPkHex,
    sellerRecognitionCiphertextHex: recognition.ciphertextHex,
  });
  const { ledger, listing } = registered;
  const refunds = [];
  for (const [index, cause] of causes.entries()) {
    const spendingTxid = (index === 0 ? "73" : "74").repeat(32);
    await refundLot(ledger, listingTxid, index, spendingTxid, cause, {});
    const refund = ledger.refundLedger.at(-1);
    refunds.push({
      listingTxid: refund.listingId,
      lotIndex: refund.lotIndex,
      spendingTxid: refund.spendingTxid,
      commitment: refund.commitment,
      leafIndex: index,
      cause: refund.cause,
    });
  }
  const leaves = refunds.map((refund) => refund.commitment);
  const newCommitments = refunds.map((refund) => ({
    commitment: refund.commitment,
    leafIndex: refund.leafIndex,
    txid: refund.spendingTxid,
    type: "REFUND",
  }));
  const scan = await scanNotesForViewKeys({
    requireCommittedRoots: false,
    blocks: [{ height: 0, firstLeafIndex: 0, leafCount: 2, leaves, newCommitments, refunds }],
    viewKeys: [{ index: 1, secretHex: recognition.viewSecretHex }],
    knownListings: [
      {
        listingTxid,
        shareTableAtomic: listing.lots.map((lot) => String(lot.valueAtomic)),
        sellerRefundPk: recognition.sellerRefundPk,
        sellerRefundViewPkHex: recognition.sellerRefundViewPkHex,
        sellerRecognitionCiphertextHex: recognition.ciphertextHex,
        viewKeyIndex: 1,
        viewKeySource: "view",
      },
    ],
  });
  assert.deepEqual(
    scan.notes.map((note) => [note.commitment, note.valueAtomic]),
    leaves.map((commitment) => [commitment, "12345"]),
  );
});

test(
  "buildClaim derives the note, statement and configured-bucket commit/reveal PSBTs from IDs",
  { timeout: 120_000 },
  async () => {
    const mint = await createMintPayloadV4({
      requestedShares: 1,
      outputs: [
        {
          sats: config.mint.p2a_marker_sats,
          scriptHex: config.mint.p2a_marker_script,
        },
        { sats: 125000, scriptHex: config.mint.treasury_script },
        { sats: 25000, scriptHex: config.mint.voucher_pool_script },
      ],
      config,
      buyerSpendSecret: "123456789",
    });
    const ownerId = mint.buyerPk,
      recordId = "89".repeat(32);
    const view = {
      ...RULE_STATE,
      ...RULE_STATE,
      config: { ...config },
      height: 25,
      mint: {
        closeHeight: 20,
        entitlements: [
          {
            recordId,
            ownerId,
            valueAtomic: "100000000000",
            credits: 5,
            claimed: false,
          },
        ],
      },
      proofKeys: {
        claimOwner: JSON.parse(
          await readFile(new URL("../build/claim-owner/verification_key.json", import.meta.url), "utf8"),
        ),
      },
    };
    const secret = new Uint8Array(32);
    secret[31] = 31;
    const signerPk = Buffer.from(pubSchnorr(secret)).toString("hex");
    const funding = {
      txid: "91".repeat(32),
      index: 0,
      scriptHex: paymentScriptHex,
      amountSats: "100000",
    };
    const intent = {
      recordIds: [recordId],
      recipient: { ownerPk: "42", buyerKeyIndex: createRandomBuyerKeyIndex() },
      carrierFundingUtxo: funding,
      carrierSigningPubKeyHex: signerPk,
      feeRateSatVb: 3,
      statusView: view,
      referrerPayoutScriptHex: `0014${"ab".repeat(20)}`,
      confirmedPayoutSeq: "0",
    };
    const registeredLedger = createMarketLedger();
    registeredLedger.mintCloseHeight = 20;
    registeredLedger.pendingEntitlements = new Map([
      [recordId, { recordId, ownerId: String(ownerId), valueAtomic: "100000000000", credits: 5, claimed: false }],
    ]);
    registeredLedger.referrers.set(String(ownerId), {
      payoutSeq: "1",
      payoutScriptHex: `0014${"cd".repeat(20)}`,
      registrationHeight: 20,
      eligible: true,
    });
    const rawRegisteredView = createStatusViewRaw({
      ledger: registeredLedger,
      nodeLedger: createNodeLedger(config),
      height: 200,
      stateRoot: "ab".repeat(32),
      network: "regtest",
    });
    const registeredStatusView = buildStatusView(rawRegisteredView, {
      network: "regtest",
      config,
      proofKeys: view.proofKeys,
    });
    // The value the CLAIM binds comes from three nodes serving this same raw view, as the frontend does it.
    const agreed = await readAgreedReferrerPayoutSeq({
      endpoints: [0, 1, 2].map((index) => ({ stakeId: String(index), apiUrl: `https://node-${index}.example` })),
      ownerId: String(ownerId),
      cryptoApi: { getRandomValues: (target) => target.fill(0) },
      fetchImpl: async () => ({ ok: true, json: async () => rawRegisteredView }),
    });
    assert.deepEqual(
      { payoutSeq: agreed.payoutSeq, agreedNodes: agreed.agreedNodes },
      { payoutSeq: "1", agreedNodes: 3 },
    );
    const changedAddressIntent = {
      ...intent,
      statusView: registeredStatusView,
      referrerPayoutScriptHex: `0014${"ab".repeat(20)}`,
      confirmedPayoutSeq: agreed.payoutSeq,
    };
    const preparedAddressChange = await prepareClaim(changedAddressIntent);
    assert.equal(preparedAddressChange.operation, "CLAIM");
    assert.equal(preparedAddressChange.owners[0], String(ownerId));
    await assert.rejects(prepareClaim({ ...intent, confirmedPayoutSeq: undefined }), {
      code: "REFERRER_PAYOUT_SEQ_UNCONFIRMED",
    });
    await assert.rejects(prepareClaim({ ...intent, confirmedPayoutSeq: "1" }), {
      code: "REFERRER_PAYOUT_SEQ_MISMATCH",
    });
    const prepared = await prepareClaim(intent);
    assert.equal(Object.hasOwn(prepared, "txid"), false);
    assert.equal(Object.hasOwn(prepared, "rho"), false);
    assert.equal(Object.hasOwn(prepared, "commitment"), false);
    assert.equal(Object.hasOwn(prepared, "commitPsbt"), false);
    assert.equal(Object.hasOwn(prepared, "revealPsbt"), false);
    assert.deepEqual(prepared.owners, [String(ownerId)]);
    assert.equal(prepared.valueAtomic, "100000000000");
    assert.equal(prepared.credits, 5);
    assert.equal(Number.isSafeInteger(prepared.estimatedVsize), true);
    const changedPaddingView = {
      ...view,
      config: {
        ...view.config,
        mint: { ...view.config.mint, claim_padding_buckets: [{ max_records: 50, chunks: 1 }] },
      },
    };
    const differentPaddingEstimate = await prepareClaim({ ...intent, statusView: changedPaddingView });
    assert.equal(differentPaddingEstimate.estimatedVsize, prepared.estimatedVsize);
    assert.equal(differentPaddingEstimate.estimatedPayloadBytes, prepared.estimatedPayloadBytes);
    const proof = await createClaimOwnerProof({
      network: "regtest",
      ownerId,
      claimPayloadHash: prepared.claimPayloadHash,
      spendSecret: mint.keys.buyerSpendSecret,
    });
    const result = await buildClaim({
      ...intent,
      proofResults: [{ ownerId, proof }],
    });
    assert.equal(result.payload.type, "CLAIM");
    assertSigningPlanMatchesPsbts(result);
    assert.equal(result.payload.records[0].recordId, recordId);
    assert.equal(result.payload.referrerPayoutScriptHex, intent.referrerPayoutScriptHex);
    assert.equal(Object.hasOwn(prepared, "txid"), false);
    assert.equal(result.psbts.length, 2);
    assert.deepEqual(inputSequences(result.commitPsbt), [0xfffffffd]);
    assert.deepEqual(inputSequences(result.revealPsbt), [0xffffffff]);
    assert.equal(result.estimatedPayloadBytes, prepared.estimatedPayloadBytes);
    assert.equal(result.estimatedVsize, prepared.estimatedVsize);
    const revealFeeSats = BigInt(result.feeSats);
    const estimatedRevealVsize = BigInt(result.estimatedVsize);
    assert.ok(revealFeeSats >= BigInt(intent.feeRateSatVb) * estimatedRevealVsize);
    assert.ok(revealFeeSats <= (BigInt(intent.feeRateSatVb) + 1n) * estimatedRevealVsize);
    assert.equal(Object.hasOwn(result.payload.ticket, "commitment"), false);
    assert.equal(Object.hasOwn(result, "witnessPayloads"), false);
    const signedRevealTx = Transaction.fromPSBT(Uint8Array.from(Buffer.from(result.revealPsbt, "base64")));
    signedRevealTx.sign(secret);
    const signedRevealPsbt = Buffer.from(signedRevealTx.toPSBT()).toString("base64");
    const finalizedReveal = finalize(signedRevealPsbt);
    const finalizedRevealTx = Transaction.fromRaw(Buffer.from(finalizedReveal.rawTransactionHex, "hex"));
    assert.equal(finalizedRevealTx.inputs[0].finalScriptWitness.length, 3);
    assert.equal(
      Buffer.from(finalizedRevealTx.inputs[0].finalScriptWitness[1]).toString("hex"),
      result.carrierLeafScriptHex,
    );
    const claimLeafScript = Buffer.from(result.carrierLeafScriptHex, "hex");
    const firstPayloadPush = Buffer.from(result.payloadHex, "hex").subarray(0, 520);
    assert.equal(claimLeafScript.includes(firstPayloadPush), true);
    await assert.rejects(
      buildClaim({
        ...intent,
        recipient: {
          ...intent.recipient,
          buyerKeyIndex: createRandomBuyerKeyIndex(),
        },
        recordIds: ["00".repeat(32)],
        proofResults: [{ ownerId, proof }],
      }),
      /entitlement/i,
    );
  },
);

test(
  "buildReferrerRegistration creates a zero-record CLAIM bound to one proven owner",
  { timeout: 120_000 },
  async () => {
    const mint = await createMintPayloadV4({
      requestedShares: 1,
      outputs: [
        {
          sats: config.mint.p2a_marker_sats,
          scriptHex: config.mint.p2a_marker_script,
        },
        { sats: 125000, scriptHex: config.mint.treasury_script },
        { sats: 25000, scriptHex: config.mint.voucher_pool_script },
      ],
      config,
      buyerSpendSecret: "123456789",
    });
    const ownerId = mint.buyerPk;
    const intent = {
      registrationOwnerId: ownerId,
      carrierFundingUtxo: {
        txid: "92".repeat(32),
        index: 0,
        scriptHex: paymentScriptHex,
        amountSats: "100000",
      },
      carrierSigningPubKeyHex: Buffer.from(pubSchnorr(Uint8Array.from([...Array(31).fill(0), 31]))).toString("hex"),
      feeRateSatVb: 1,
      statusView: {
        ...RULE_STATE,
        config: { ...config },
        height: 25,
        mint: { closeHeight: 20, entitlements: [] },
        proofKeys: {
          claimOwner: JSON.parse(
            await readFile(new URL("../build/claim-owner/verification_key.json", import.meta.url), "utf8"),
          ),
        },
      },
      referrerPayoutScriptHex: `0014${"ab".repeat(20)}`,
      confirmedPayoutSeq: "0",
    };
    const prepared = await prepareClaim({ ...intent, recordIds: [] });
    const proof = await createClaimOwnerProof({
      network: "regtest",
      ownerId,
      claimPayloadHash: prepared.claimPayloadHash,
      spendSecret: mint.keys.buyerSpendSecret,
    });
    const result = await buildReferrerRegistration({
      ...intent,
      proofResults: [{ ownerId, proof }],
    });
    assert.deepEqual(result.payload.records, []);
    assert.equal(result.payload.proofs.length, 1);
    assert.equal(result.payload.referrerPayoutScriptHex, intent.referrerPayoutScriptHex);
    assert.equal(result.valueAtomic, "0");

    // R3: changing an existing payout script within 144 blocks is refused before anything is built.
    const registered = new Map([[ownerId, { payoutScriptHex: `0014${"cd".repeat(20)}`, registrationHeight: 20 }]]);
    await assert.rejects(
      prepareClaim({
        ...intent,
        recordIds: [],
        statusView: { ...RULE_STATE, ...intent.statusView, referrers: registered },
      }),
      { code: "REFERRER_PAYOUT_CHANGE_TOO_SOON" },
    );
    const later = await prepareClaim({
      ...intent,
      recordIds: [],
      statusView: { ...RULE_STATE, ...intent.statusView, height: 163, referrers: registered },
    });
    assert.equal(later.operation, "CLAIM");
    const stakeView = {
      ...intent.statusView,
      nodes: { stakes: [{ nodePayoutScriptHex: intent.referrerPayoutScriptHex, unstakeCompleted: false }] },
    };
    await assert.rejects(prepareClaim({ ...intent, recordIds: [], statusView: stakeView }), {
      code: "PAYOUT_SCRIPT_IN_USE_BY_STAKE",
    });
    // W4: a node that swaps the claim_owner verification key is refused before anything is built.
    const swappedKey = { ...intent.statusView.proofKeys.claimOwner, nPublic: 4 };
    const keyView = { ...intent.statusView, proofKeys: { claimOwner: swappedKey } };
    await assert.rejects(prepareClaim({ ...intent, recordIds: [], statusView: keyView }), {
      code: "STATUS_VIEW_MISMATCH",
      field: "proofKeys.claimOwner",
    });
  },
);

test(
  "buildReferrerRegistrations chains one registration per owner, each commit spending the previous commit's change",
  { timeout: 180_000 },
  async () => {
    const owners = [];
    for (const buyerSpendSecret of ["223456789", "323456789"]) {
      const mint = await createMintPayloadV4({
        requestedShares: 1,
        outputs: [
          { sats: config.mint.p2a_marker_sats, scriptHex: config.mint.p2a_marker_script },
          { sats: 125000, scriptHex: config.mint.treasury_script },
          { sats: 25000, scriptHex: config.mint.voucher_pool_script },
        ],
        config,
        buyerSpendSecret,
      });
      owners.push({ ownerId: mint.buyerPk, spendSecret: mint.keys.buyerSpendSecret });
    }
    const statusView = {
      ...RULE_STATE,
      config: { ...config },
      height: 25,
      mint: { closeHeight: 20, entitlements: [] },
      proofKeys: {
        claimOwner: JSON.parse(
          await readFile(new URL("../build/claim-owner/verification_key.json", import.meta.url), "utf8"),
        ),
      },
    };
    const batch = {
      registrationOwnerIds: owners.map(({ ownerId }) => ownerId),
      confirmedPayoutSeqs: Object.fromEntries(owners.map(({ ownerId }) => [ownerId, "0"])),
      referrerPayoutScriptHex: `0014${"ab".repeat(20)}`,
      carrierFundingUtxo: { txid: "93".repeat(32), index: 0, scriptHex: paymentScriptHex, amountSats: "300000" },
      carrierSigningPubKeyHex: Buffer.from(pubSchnorr(Uint8Array.from([...Array(31).fill(0), 33]))).toString("hex"),
      feeRateSatVb: 1,
      statusView,
    };
    const prepared = await prepareReferrerRegistrations(batch);
    assert.deepEqual(
      prepared.map(({ ownerId }) => ownerId),
      batch.registrationOwnerIds,
    );
    const proofResults = [];
    for (const [index, { ownerId, spendSecret }] of owners.entries()) {
      proofResults.push({
        ownerId,
        proof: await createClaimOwnerProof({
          network: "regtest",
          ownerId,
          claimPayloadHash: prepared[index].claimPayloadHash,
          spendSecret,
        }),
      });
    }
    const result = await buildReferrerRegistrations({ ...batch, proofResults });
    assert.equal(result.operation, "REFERRER_REGISTRATIONS");
    assert.equal(result.drafts.length, 2);
    assert.equal(result.psbts.length, 4);
    assertSigningPlanMatchesPsbts(result);
    for (const [index, draft] of result.drafts.entries()) {
      assert.equal(draft.payload.referrerPayoutScriptHex, batch.referrerPayoutScriptHex);
      assert.equal(draft.payload.proofs[0].ownerId, owners[index].ownerId);
      assert.deepEqual(draft.payload.records, []);
    }
    const firstCommit = Transaction.fromPSBT(Buffer.from(result.drafts[0].commitPsbt, "base64"));
    const secondCommit = Transaction.fromPSBT(Buffer.from(result.drafts[1].commitPsbt, "base64"));
    assert.equal(Buffer.from(firstCommit.getInput(0).txid).toString("hex"), "93".repeat(32));
    // The second registration is funded by the first commit's change output.
    assert.equal(Buffer.from(secondCommit.getInput(0).txid).toString("hex"), firstCommit.id);
    assert.equal(secondCommit.getInput(0).index, 1);
    assert.equal(secondCommit.getInput(0).witnessUtxo.amount, firstCommit.getOutput(1).amount);
    // Each build binds exactly the hash its proof was made for in prepare.
    assert.deepEqual(
      result.drafts.map((draft) => draft.claimPayloadHash),
      prepared.map((row) => row.claimPayloadHash),
    );

    // A Taproot key-path funding UTXO's internal key carries over to every chained commit input.
    const taprootKey = Buffer.from(pubSchnorr(Uint8Array.from([...Array(31).fill(0), 34])));
    const taprootFunding = {
      txid: "94".repeat(32),
      index: 0,
      scriptHex: Buffer.from(p2tr(taprootKey).script).toString("hex"),
      amountSats: "300000",
      tapInternalKey: taprootKey,
    };
    const taprootBatch = { ...batch, carrierFundingUtxo: taprootFunding };
    const taprootPrepared = await prepareReferrerRegistrations(taprootBatch);
    const taprootProofs = [];
    for (const [index, { ownerId, spendSecret }] of owners.entries()) {
      taprootProofs.push({
        ownerId,
        proof: await createClaimOwnerProof({
          network: "regtest",
          ownerId,
          claimPayloadHash: taprootPrepared[index].claimPayloadHash,
          spendSecret,
        }),
      });
    }
    const taprootResult = await buildReferrerRegistrations({ ...taprootBatch, proofResults: taprootProofs });
    const chainedInput = Transaction.fromPSBT(Buffer.from(taprootResult.drafts[1].commitPsbt, "base64")).getInput(0);
    assert.deepEqual(Buffer.from(chainedInput.tapInternalKey), taprootKey);

    // Funding that covers one registration but not two is refused before any proof is needed.
    await assert.rejects(
      prepareReferrerRegistrations({
        ...batch,
        carrierFundingUtxo: { ...batch.carrierFundingUtxo, amountSats: "60000" },
      }),
      { code: "INSUFFICIENT_REGISTRATION_FUNDS" },
    );

    await assert.rejects(buildReferrerRegistrations({ ...batch, proofResults: proofResults.slice(0, 1) }), {
      name: "TypeError",
      message: `proofResults has no proof for owner ${owners[1].ownerId}`,
    });
    await assert.rejects(
      prepareReferrerRegistrations({
        ...batch,
        registrationOwnerIds: Array.from({ length: MAX_REFERRER_REGISTRATIONS_PER_BATCH + 1 }, (_, i) => String(i + 1)),
      }),
      { code: "REFERRER_REGISTRATION_BATCH_SIZE" },
    );
    await assert.rejects(
      prepareReferrerRegistrations({ ...batch, registrationOwnerIds: [owners[0].ownerId, owners[0].ownerId] }),
      { name: "TypeError", message: "registrationOwnerIds must be distinct, non-empty owner IDs" },
    );
    const legacyFunding = { ...batch.carrierFundingUtxo, scriptHex: `76a914${"33".repeat(20)}88ac` };
    await assert.rejects(buildReferrerRegistrations({ ...batch, carrierFundingUtxo: legacyFunding, proofResults }), {
      code: "NON_SEGWIT_FUNDING_INPUT",
    });
    // One owner whose script is an active stake's payout script stops the whole batch before anything is built.
    const stakeView = {
      ...statusView,
      nodes: { stakes: [{ nodePayoutScriptHex: batch.referrerPayoutScriptHex, unstakeCompleted: false }] },
    };
    await assert.rejects(buildReferrerRegistrations({ ...batch, statusView: stakeView, proofResults }), {
      code: "PAYOUT_SCRIPT_IN_USE_BY_STAKE",
    });
  },
);

test("CLAIM rejects registrationOwnerId combined with entitlement records", async () => {
  await assert.rejects(
    prepareClaim({ recordIds: ["record-1"], registrationOwnerId: "owner-1" }),
    /registrationOwnerId cannot be combined with CLAIM record IDs/,
  );
});

test("buildClaim refuses caller-selected verification keys when status has no trusted CLAIM key", async () => {
  const carrierSecret = new Uint8Array(32);
  carrierSecret[31] = 41;
  const ownerId = "123456789",
    recordId = "ab".repeat(32);
  const intent = {
    recordIds: [recordId],
    recipient: { ownerPk: "42", buyerKeyIndex: createRandomBuyerKeyIndex() },
    carrierFundingUtxo: {
      txid: "91".repeat(32),
      index: 0,
      scriptHex: paymentScriptHex,
      amountSats: "100000",
    },
    carrierSigningPubKeyHex: Buffer.from(pubSchnorr(carrierSecret)).toString("hex"),
    feeRateSatVb: 1,
    statusView: {
      ...RULE_STATE,
      config: { ...config },
      height: 25,
      mint: {
        closeHeight: 20,
        entitlements: [
          {
            recordId,
            ownerId,
            valueAtomic: "100000000000",
            credits: 5,
            claimed: false,
          },
        ],
      },
    },
  };
  const prepared = await prepareClaim(intent);
  const hash = BigInt(prepared.claimPayloadHash),
    field = BN254_SCALAR_MODULUS;
  await assert.rejects(
    buildClaim({
      ...intent,
      verificationKey: {},
      proofResults: [
        {
          ownerId,
          proof: {
            proof: {},
            publicSignals: [ownerId, prepared.claimPayloadHash, String((hash * hash) % field)],
          },
        },
      ],
    }),
    /statusView.*trusted CLAIM verification key/i,
  );
});

test("buildPsbt returns a standard PSBT v0 with the expected unsigned transaction and fee", () => {
  const result = buildPsbt({
    inputs: [
      {
        txid: "11".repeat(32),
        index: 1,
        witnessUtxo: {
          scriptHex: Buffer.from(paymentScript).toString("hex"),
          amountSats: "100000",
        },
      },
    ],
    outputs: [
      {
        scriptHex: Buffer.from(paymentScript).toString("hex"),
        amountSats: "90000",
      },
    ],
  });
  const decoded = Transaction.fromPSBT(Uint8Array.from(Buffer.from(result.psbt, "base64")));
  assert.equal(decoded.inputsLength, 1);
  assert.equal(decoded.outputsLength, 1);
  assert.equal(decoded.fee, 10000n);
  assert.ok(decoded.inputs[0].witnessUtxo);
  assert.equal(result.feeSats, "10000");
  assert.equal(result.estimatedVsize, 110);
});

test("buildPsbt applies Bitcoin Core dust thresholds by output type", () => {
  const inputs = [
    {
      txid: "11".repeat(32),
      index: 1,
      witnessUtxo: { scriptHex: paymentScriptHex, amountSats: "100000" },
    },
  ];
  const cases = [
    ["5120" + "22".repeat(32), 330, false],
    ["0020" + "22".repeat(32), 330, false],
    ["0014" + "22".repeat(20), 294, false],
    ["76a914" + "22".repeat(20) + "88ac", 546, false],
    ["5120" + "22".repeat(32), 329, true],
    ["0020" + "22".repeat(32), 329, true],
    ["0014" + "22".repeat(20), 293, true],
    ["76a914" + "22".repeat(20) + "88ac", 545, true],
    ["6a01ff", 545, true],
  ];
  for (const [scriptHex, sats, rejected] of cases) {
    const build = () => buildPsbt({ inputs, outputs: [{ scriptHex, amountSats: String(sats) }] });
    if (rejected) assert.throws(build, /dust threshold/);
    else assert.doesNotThrow(build);
  }
  assert.throws(
    () =>
      buildPsbt({
        inputs,
        outputs: [{ scriptHex: "0014" + "22".repeat(20), amountSats: "293" }],
        allowProvisionalDustOutputs: true,
      }),
    /dust threshold/,
  );
  assert.throws(
    () =>
      buildPsbt({
        inputs,
        outputs: [{ scriptHex: "0014" + "22".repeat(20), amountSats: "0" }],
      }),
    /dust threshold/,
  );
});

test("production minimum lot stays 100,000 sats and one-fifth imports the production minimum", async () => {
  const configText = await readFile(new URL("../config.json", import.meta.url), "utf8");
  const productionConfig = JSON.parse(configText);
  assert.equal(productionConfig.market.min_lot_price_sats, 100000);
  assert.doesNotMatch(configText, /20000|20_000/);
  const h2Test = await readFile(new URL("../scripts/h2_one_fifth_regtest.mjs", import.meta.url), "utf8");
  assert.match(h2Test, /MIN_LOT_PRICE_SATS/);
  assert.match(h2Test, /config\.market\.min_lot_price_sats = MIN_LOT_PRICE_SATS\.toString\(\)/);
  for (const path of ["../wallet-api/index.mjs", "../src/market-policy.mjs"]) {
    const source = await readFile(new URL(path, import.meta.url), "utf8");
    assert.doesNotMatch(source, /20000|20_000/);
    assert.doesNotMatch(source, /allowProvisionalDustOutputs/);
  }
});

test("buildPsbt rejects an output total greater than the selected UTXOs", () => {
  assert.throws(
    () =>
      buildPsbt({
        inputs: [
          {
            txid: "22".repeat(32),
            index: 0,
            witnessUtxo: {
              scriptHex: Buffer.from(paymentScript).toString("hex"),
              amountSats: "1000",
            },
          },
        ],
        outputs: [
          {
            scriptHex: Buffer.from(paymentScript).toString("hex"),
            amountSats: "1001",
          },
        ],
      }),
    /negative fee|inputs.*outputs/i,
  );
});

test("buildPsbt preserves Taproot script-path SINGLE|ANYONECANPAY signing metadata", () => {
  const signerSecret = new Uint8Array(32);
  signerSecret[31] = 2;
  const internalSecret = new Uint8Array(32);
  internalSecret[31] = 3;
  const signerPk = pubSchnorr(signerSecret);
  const internalPk = pubSchnorr(internalSecret);
  const leafScript = Uint8Array.from([0x20, ...signerPk, 0xac]);
  const carrier = p2tr(internalPk, { script: leafScript, leafVersion: 0xc0 });
  const result = buildPsbt({
    inputs: [
      {
        txid: "55".repeat(32),
        index: 0,
        witnessUtxo: {
          scriptHex: Buffer.from(carrier.script).toString("hex"),
          amountSats: "1000",
        },
        sighashType: SigHash.SINGLE_ANYONECANPAY,
        tapInternalKey: carrier.tapInternalKey,
        tapMerkleRoot: carrier.tapMerkleRoot,
        tapLeafScript: carrier.tapLeafScript,
        estimatedWitnessBytes: 120,
      },
    ],
    outputs: [
      {
        scriptHex: Buffer.from(paymentScript).toString("hex"),
        amountSats: "900",
      },
    ],
  });
  const decoded = Transaction.fromPSBT(Uint8Array.from(Buffer.from(result.psbt, "base64")));
  assert.equal(decoded.inputs[0].sighashType, SigHash.SINGLE_ANYONECANPAY);
  assert.equal(decoded.inputs[0].tapLeafScript.length, 1);
  assert.equal(
    Buffer.from(decoded.inputs[0].tapMerkleRoot).toString("hex"),
    Buffer.from(carrier.tapMerkleRoot).toString("hex"),
  );
});

test("finalize extracts finalized raw transaction bytes", () => {
  const privateKey = new Uint8Array(32);
  privateKey[31] = 1;
  const scriptHex = Buffer.from(p2wpkh(pubECDSA(privateKey)).script).toString("hex");
  const unsigned = buildPsbt({
    inputs: [
      {
        txid: "33".repeat(32),
        index: 2,
        witnessUtxo: { scriptHex, amountSats: "100000" },
      },
    ],
    outputs: [{ scriptHex, amountSats: "90000" }],
  });
  const tx = Transaction.fromPSBT(Uint8Array.from(Buffer.from(unsigned.psbt, "base64")));
  tx.sign(privateKey);
  const signedPsbt = Buffer.from(tx.toPSBT()).toString("base64");
  const result = finalize(signedPsbt);
  assert.match(result.rawTransactionHex, /^[0-9a-f]+$/i);
  assert.equal(result.txid, tx.id);
  assert.equal(result.vsize, 110);
});

test("finalize uses the Taproot carrier leaf already stored in the PSBT", () => {
  const secret = new Uint8Array(32);
  secret[31] = 21;
  const internal = new Uint8Array(32);
  internal[31] = 22;
  const script = Uint8Array.from([0x20, ...pubSchnorr(secret), 0xac]);
  const carrier = p2tr(pubSchnorr(internal), { script, leafVersion: 0xc0 }, undefined, true);
  const draft = buildPsbt({
    inputs: [
      {
        txid: "ab".repeat(32),
        index: 0,
        witnessUtxo: {
          scriptHex: Buffer.from(carrier.script).toString("hex"),
          amountSats: "10000",
        },
        tapInternalKey: carrier.tapInternalKey,
        tapMerkleRoot: carrier.tapMerkleRoot,
        tapLeafScript: carrier.tapLeafScript,
        estimatedWitnessBytes: 200,
      },
    ],
    outputs: [{ scriptHex: paymentScriptHex, amountSats: "9000" }],
  });
  const tx = Transaction.fromPSBT(Uint8Array.from(Buffer.from(draft.psbt, "base64")));
  tx.sign(secret);
  const signed = Buffer.from(tx.toPSBT()).toString("base64");
  const result = finalize(signed);
  const finalized = Transaction.fromRaw(Uint8Array.from(Buffer.from(result.rawTransactionHex, "hex")));
  assert.equal(finalized.inputs[0].finalScriptWitness.length, 3);
  assert.equal(
    Buffer.from(finalized.inputs[0].finalScriptWitness[1]).toString("hex"),
    Buffer.from(carrier.leaves[0].script).toString("hex"),
  );
});

test("finalize supports payload carriers whose payload is embedded in the tapscript", () => {
  const signer = new Uint8Array(32);
  signer[31] = 23;
  const internal = new Uint8Array(32);
  internal[31] = 24;
  const script = Uint8Array.from([0x20, ...pubSchnorr(signer), 0xac, 0x00, 0x63, 0x01, 0xaa, 0x68]);
  const carrier = p2tr(pubSchnorr(internal), { script, leafVersion: 0xc0 }, undefined, true);
  const draft = buildPsbt({
    inputs: [
      {
        txid: "ac".repeat(32),
        index: 0,
        witnessUtxo: {
          scriptHex: Buffer.from(carrier.script).toString("hex"),
          amountSats: "10000",
        },
        tapInternalKey: carrier.tapInternalKey,
        tapMerkleRoot: carrier.tapMerkleRoot,
        tapLeafScript: carrier.tapLeafScript,
        estimatedWitnessBytes: 120,
      },
    ],
    outputs: [{ scriptHex: paymentScriptHex, amountSats: "9000" }],
  });
  const tx = Transaction.fromPSBT(Uint8Array.from(Buffer.from(draft.psbt, "base64")));
  tx.sign(signer);
  const signed = Buffer.from(tx.toPSBT()).toString("base64");
  const result = finalize(signed);
  const finalized = Transaction.fromRaw(Uint8Array.from(Buffer.from(result.rawTransactionHex, "hex")));
  assert.equal(finalized.inputs[0].finalScriptWitness.length, 3);
});

test("finalize rejects carrier signatures for another leaf or key and rejects a negative fee", () => {
  const signer = new Uint8Array(32);
  signer[31] = 31;
  const internal = new Uint8Array(32);
  internal[31] = 32;
  const script = Uint8Array.from([0x20, ...pubSchnorr(signer), 0xac, 0x00, 0x63, 0x01, 0xaa, 0x68]);
  const carrier = p2tr(pubSchnorr(internal), { script, leafVersion: 0xc0 }, undefined, true);
  const draft = buildPsbt({
    inputs: [
      {
        txid: "cd".repeat(32),
        index: 0,
        witnessUtxo: { scriptHex: Buffer.from(carrier.script).toString("hex"), amountSats: "10000" },
        tapInternalKey: carrier.tapInternalKey,
        tapMerkleRoot: carrier.tapMerkleRoot,
        tapLeafScript: carrier.tapLeafScript,
        estimatedWitnessBytes: 200,
      },
    ],
    outputs: [{ scriptHex: paymentScriptHex, amountSats: "9000" }],
  });
  const signed = Transaction.fromPSBT(Uint8Array.from(Buffer.from(draft.psbt, "base64")));
  signed.sign(signer);
  const signedBase64 = Buffer.from(signed.toPSBT()).toString("base64");
  const wrongLeaf = Transaction.fromPSBT(Uint8Array.from(Buffer.from(signedBase64, "base64")));
  wrongLeaf.inputs[0].tapScriptSig[0][0].leafHash = new Uint8Array(32);
  assert.throws(() => finalize(Buffer.from(wrongLeaf.toPSBT()).toString("base64")), /leaf hash/);

  const wrongKey = Transaction.fromPSBT(Uint8Array.from(Buffer.from(signedBase64, "base64")));
  wrongKey.inputs[0].tapScriptSig[0][0].pubKey = pubSchnorr(internal);
  assert.throws(() => finalize(Buffer.from(wrongKey.toPSBT()).toString("base64")), /public key/);

  const tamperedSignature = Transaction.fromPSBT(Uint8Array.from(Buffer.from(signedBase64, "base64")));
  const badSignature = Uint8Array.from(tamperedSignature.inputs[0].tapScriptSig[0][1]);
  badSignature[10] ^= 1;
  tamperedSignature.inputs[0].tapScriptSig[0][1] = badSignature;
  assert.throws(() => finalize(Buffer.from(tamperedSignature.toPSBT()).toString("base64")), /does not verify/);

  // A signature made for other outputs does not verify for this transaction.
  const otherOutputs = Transaction.fromPSBT(Uint8Array.from(Buffer.from(signedBase64, "base64")));
  otherOutputs.updateOutput(0, { amount: 8500n }, true);
  assert.throws(() => finalize(Buffer.from(otherOutputs.toPSBT()).toString("base64")), /does not verify/);

  const negativeFee = Transaction.fromPSBT(Uint8Array.from(Buffer.from(signedBase64, "base64")));
  negativeFee.inputs[0].witnessUtxo.amount = 8000n;
  assert.throws(() => finalize(Buffer.from(negativeFee.toPSBT()).toString("base64")), /negative fee/);
});

test("previewFees derives LIST burn and market parameters from the supplied state view", () => {
  const lots = [
    { valueAtomic: "1000000000000000", unitPriceSats: 110 },
    { valueAtomic: "1000000000000000", unitPriceSats: 110 },
  ];
  const quote = previewFees({
    operation: "LIST",
    feeRateSatVb: 2,
    estimatedVsize: 300,
    lots,
    statusView: {
      ...RULE_STATE,
      market: { currentPrice: 120 },
      config: {
        market: {
          anchor_refund_sats_per_share: 330,
          min_lot_price_sats: 100000,
        },
      },
    },
  });
  const listingValidationBurn = quoteCurrentPriceListingBurn({ currentPrice: 120, lots }).sellerBurnAtomic;
  assert.equal(listingValidationBurn, "166600000000000");
  assert.equal(quote.burnAtomic, listingValidationBurn);
  assert.equal(quote.vPubOutAtomic, "2166600000000000");
  assert.equal(quote.anchorSats, "660");
  assert.equal(quote.networkFeeSats, 600);
});

test("previewFees enforces the consensus minimum lot price when status config is lower", () => {
  assert.throws(
    () =>
      previewFees({
        operation: "LIST",
        feeRateSatVb: 2,
        estimatedVsize: 300,
        lots: [{ valueAtomic: "80000000000", unitPriceSats: 110 }],
        statusView: {
          ...RULE_STATE,
          market: { currentPrice: 120 },
          config: { market: { anchor_refund_sats_per_share: 330, min_lot_price_sats: 1 } },
        },
      }),
    { name: "RangeError", message: /below the minimum lot price/ },
  );
});

test("previewFees does not accept a caller supplied price in place of status state", () => {
  assert.throws(
    () =>
      previewFees({
        operation: "LIST",
        feeRateSatVb: 2,
        estimatedVsize: 100,
        currentPrice: 120,
        lots: [{ valueAtomic: "1000000000000000", unitPriceSats: 110 }],
        statusView: {
          ...RULE_STATE,
          market: {},
          config: {
            market: {
              anchor_refund_sats_per_share: 330,
              min_lot_price_sats: 100000,
            },
          },
        },
      }),
    /current price/i,
  );
});

test("scanMintKeys recovers the used MINT keys of a seed up to the gap limit", async () => {
  const keyAt = (keyIndex) => deriveMintOneTimeKeyFromSeed({ ...mintKeyFixture, keyIndex });
  const onChain = new Set([(await keyAt(0)).buyerPk, (await keyAt(1)).buyerPk, (await keyAt(3)).buyerPk]);
  const isMintOwnerPk = (ownerPk) => onChain.has(ownerPk);
  const scan = await scanMintKeys({ walletSeedHex: mintKeyFixture.seedHex, isMintOwnerPk });
  assert.deepEqual(
    scan.keys.map((key) => key.mintKeyIndex),
    [0, 1, 3],
  );
  assert.equal(scan.keys[2].buyerPk, (await keyAt(3)).buyerPk);
  assert.equal(scan.nextMintKeyIndex, 4);
  // With a gap limit of 1 the scan stops at the first unused index, before index 3.
  const short = await scanMintKeys({ walletSeedHex: mintKeyFixture.seedHex, isMintOwnerPk, gapLimit: 1 });
  assert.deepEqual(
    short.keys.map((key) => key.mintKeyIndex),
    [0, 1],
  );
});

test("an anchor presignature PSBT is planned as anchor-presig with SINGLE|ANYONECANPAY", async () => {
  const { buildAnchorPresignPsbt } = await import("../wallet-api/psbt.mjs");
  const { draftSigningPlan } = await import("../src/describe-psbt-browser.mjs");
  const { p2tr } = await import("@scure/btc-signer");
  const anchorKey = Buffer.from(pubSchnorr(new Uint8Array(32).fill(7))).toString("hex");
  // A key-path anchor output commits to the tweaked key; the PSBT carries the untweaked internal key.
  const anchorScriptHex = Buffer.from(p2tr(Buffer.from(anchorKey, "hex")).script).toString("hex");
  const presign = buildAnchorPresignPsbt(
    {
      txid: "a1".repeat(32),
      index: 0,
      witnessUtxo: { scriptHex: anchorScriptHex, amountSats: "330" },
      tapInternalKey: Buffer.from(anchorKey, "hex"),
      sighashType: 0x83,
      estimatedWitnessBytes: 67,
    },
    { scriptHex: anchorScriptHex, amountSats: "100000" },
  );
  // psbtIndex runs over the whole signing batch: here no carrier PSBTs come first, so the anchor is batch item 0.
  const plan = draftSigningPlan({ psbts: [], anchorPresignPsbts: [presign.psbt] }, "regtest");
  assert.deepEqual(plan, [
    {
      psbtIndex: 0,
      inputIndex: 0,
      role: "anchor-presig",
      address: plan[0].address,
      scriptHex: anchorScriptHex,
      sighashType: 0x83,
      tapInternalKeyHex: anchorKey,
      disableTweak: false,
    },
  ]);
  assert.match(plan[0].address, /^bcrt1p/);
});

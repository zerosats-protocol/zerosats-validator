import { lotSellerPresignSats } from "../../packages/zsat-core/src/rules/anchor-presign.mjs";
import {
  BN254_SCALAR_MODULUS,
  MAX_LIST_LOTS,
  ANCHOR_REFUND_SATS_PER_SHARE,
  MARKET_CARRIER_COMMIT_SATS,
  MARKET_DUST_THRESHOLD_SATS,
  P2A_MARKER_SATS,
  P2A_MARKER_SCRIPT_HEX,
  requiredVouchers,
  NODE_FEE_BPS,
  REFERRER_FEE_BPS,
  requiredFullPrivateListVouchers,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { SigHash, Transaction, p2tr } from "@scure/btc-signer";
import { sha256 } from "@noble/hashes/sha2.js";
import { isTick, lotAmountSats, tickDistance } from "../src/price-ticks.mjs";
import { splitLotGross } from "../../packages/zsat-core/src/rules/market-policy.mjs";
import {
  bytesHex,
  createCancelPayloadBrowser,
  createDigestPayloadBrowser,
  createListingPayloadBrowser,
  createMultiListingBuyPayloadBrowser,
  createStakePayloadBrowser,
  decodeZsatPayloadBrowser,
  hexBytes,
} from "../src/market-payload-browser.mjs";
import {
  computeClaimPayloadHashBrowser,
  decodeClaimPayloadBrowser,
  encodeClaimPayloadBrowser,
} from "../src/claim-payload-browser.mjs";
import { createMintPayloadV4Browser, decodeMintPayloadV4Browser } from "../src/mint-payload-browser.mjs";
import { quoteMintPayment, unitPriceAtShare } from "../src/mint-pricing.mjs";
import { decodeCanonicalBinaryPayloadBrowser } from "../src/market-payload-browser.mjs";
import { decodeGroth16Proof, validateGroth16PublicInputs, verifyGroth16 } from "../src/groth16-proof-binary.mjs";

import {
  feeSatsForVsize,
  feeSatsNumberForVsize,
  listVoucherCount,
  fromHex,
  amount,
  fieldElement,
  requireStatus,
  findLot,
  resolveReferral,
  psbtInputFromAnchor,
  addOutput,
  transferHbody,
  TAPROOT_NUMS_KEY,
  DEFAULT_CLAIM_PADDING_BUCKETS,
  claimChunkCount,
  pushData,
  payloadCarrier,
  claimConfig,
  normalizeFundingUtxo,
  asSafeInt,
  checkedProtocol,
  statusViewHeight,
} from "./shared.mjs";
import { buildAnchorPresignPsbt } from "./psbt.mjs";
import { assembleProofCarrier, planProofCarrierCommit } from "./proof-carrier.mjs";
import { planFunding } from "./funding.mjs";
import { LISTING_PROOF_SHAPE } from "./listing-proof-shape.mjs";
import { createPrivateRelayQuoteRequest, createPrivateRelaySubmitDraft } from "./relay-draft.mjs";
import { listCarrierWitnessEstimate } from "./relay-rules.mjs";
import { draftSigningBatch, draftSigningPlan } from "../src/describe-psbt-browser.mjs";
import { walletNetworkSetting } from "./wallet-network.mjs";
import { allowedListRefHeights, predictListingHeight } from "../../packages/zsat-core/src/rules/list-ref-heights.mjs";
import { withAgreement, withStatusRuleVersion } from "./payload-rule-guard.mjs";
const f = BN254_SCALAR_MODULUS;

export function listRefHeight(statusView) {
  const allowedRefHeights = statusView?.market?.allowedRefHeights;
  if (!Array.isArray(allowedRefHeights)) {
    const error = new TypeError("LIST statusView.market.allowedRefHeights is required");
    error.code = "LIST_REF_HEIGHTS_MISSING";
    throw error;
  }
  // The newest checkpoint prices the burn; picking by value keeps that true even if a node sends the heights
  // out of order.
  const legalHeights = allowedRefHeights.filter(Number.isSafeInteger);
  const refHeight = legalHeights.reduce(
    (newest, height) => (newest === null || height > newest ? height : newest),
    null,
  );
  if (refHeight === null) {
    const error = new RangeError("LIST statusView has no legal refHeight for the predicted listing height");
    error.code = "LIST_REF_HEIGHT_UNAVAILABLE";
    throw error;
  }
  return refHeight;
}
async function assembleList(args, verifyProof) {
  const {
    lots,
    noteRoot,
    changeCiphertextHex,
    sellerRefundPk,
    sellerRefundViewPkHex,
    sellerRecognitionCiphertextHex,
    listingProof,
    fundingUtxos,
    carrierFundingUtxo,
    carrierSigningPubKeyHex,
    anchorSigningPubKeyHex,
    feeRateSatVb,
    privacyMode = "semi_private",
    feeMode,
    relayQuote = null,
    nowMs,
    availableCredits = args.noteCredits ?? 0,
    statusView,
    refHeight,
    revealFromCommitChange = false,
  } = args;
  const market = requireStatus(statusView);
  if (
    !(
      statusView.market?.open === true ||
      statusView.market?.marketOpen === true ||
      Number.isSafeInteger(statusView.nodes?.marketOpenedAtHeight)
    )
  )
    throw new Error("LIST market is not open in statusView");
  if (!Array.isArray(lots) || lots.length < 1 || lots.length > MAX_LIST_LOTS)
    throw new RangeError(`LIST requires 1 to ${MAX_LIST_LOTS} lots`);
  if (!/^(?:[0-9a-f]{2}){32}$/i.test(anchorSigningPubKeyHex ?? ""))
    throw new TypeError("LIST anchorSigningPubKeyHex must be 32-byte x-only hex");
  if (!relayQuote && (typeof feeRateSatVb !== "number" || !Number.isFinite(feeRateSatVb) || feeRateSatVb <= 0))
    throw new RangeError("feeRateSatVb must be positive");
  const effectiveFeeRateSatVb = relayQuote?.feeRateSatPerVb ?? feeRateSatVb;
  if (!Number.isSafeInteger(availableCredits) || availableCredits < 0)
    throw new RangeError("availableCredits must be a nonnegative safe integer");
  if (privacyMode !== "semi_private" && privacyMode !== "full_private")
    throw new TypeError("privacyMode must be semi_private or full_private");
  if (privacyMode === "full_private" && !relayQuote) {
    const error = new Error("full-private LIST requires a relay quote");
    error.code = "RELAY_QUOTE_REQUIRED";
    throw error;
  }
  if (!relayQuote && feeMode !== "self") {
    const error = new Error("semi-private LIST requires explicit feeMode: self");
    error.code = "SELF_FEE_MODE_REQUIRED";
    throw error;
  }
  if (relayQuote && feeMode === "self") {
    throw new TypeError("node-funded LIST cannot use feeMode: self");
  }
  const history = Array.isArray(statusView.market.priceHistory) ? statusView.market.priceHistory : [];
  const allowed = statusView.market.allowedRefHeights;
  if (!Array.isArray(allowed)) {
    const error = new TypeError("LIST statusView.market.allowedRefHeights is required");
    error.code = "LIST_REF_HEIGHTS_MISSING";
    throw error;
  }
  const predictedListingHeight =
    statusView.market.predictedListingHeight ??
    predictListingHeight(statusViewHeight(statusView, "predict the listing height"));
  const replayAllowed = allowedListRefHeights(history, predictedListingHeight);
  if (!Number.isSafeInteger(refHeight) || !Array.isArray(replayAllowed) || !replayAllowed.includes(refHeight))
    throw new Error("LIST refHeight is outside the current or previous evaluation cycle");
  const currentPrice =
    statusView.market.priceByRefHeight?.[refHeight] ??
    [...history].reverse().find((row) => row.height <= refHeight)?.price ??
    (refHeight === statusView.market.currentRefHeight || refHeight === statusView.market.refHeight || refHeight === 0
      ? statusView.market.currentPrice
      : undefined);
  if (!Number.isSafeInteger(currentPrice) || !isTick(currentPrice))
    throw new Error("LIST refHeight has no canonical price in statusView");
  const values = lots.map((lot, i) => amount(lot.valueAtomic, `LIST lot ${i} valueAtomic`).toString());
  const prices = lots.map((lot, i) => {
    if (!Number.isSafeInteger(lot.unitPriceSats) || !isTick(lot.unitPriceSats))
      throw new RangeError(`LIST lot ${i} price is not on a tick`);
    return lot.unitPriceSats;
  });
  if (prices.some((price, i) => lotAmountSats(price, values[i]) < BigInt(market.min_lot_price_sats)))
    throw new RangeError("LIST lot is below min_lot_price_sats");
  // Replay assigns the market node when the LIST confirms; a relayed LIST names only the relay node, for vouchers.
  const relayNodePayoutScriptHex = relayQuote ? relayQuote.nodePayoutScriptHex : undefined;
  let creditsSpent = 0;
  if (typeof revealFromCommitChange !== "boolean") throw new TypeError("LIST revealFromCommitChange must be a boolean");
  if (!relayQuote && !revealFromCommitChange && (!Array.isArray(fundingUtxos) || !fundingUtxos.length))
    throw new TypeError("LIST requires BTC fundingUtxos");
  if (!relayQuote && !carrierFundingUtxo) throw new TypeError("LIST requires separate carrierFundingUtxo");
  if (relayQuote && (fundingUtxos?.length || carrierFundingUtxo || revealFromCommitChange)) {
    throw new TypeError("node-funded LIST drafts must not include wallet BTC inputs");
  }
  // Single-UTXO LIST: the reveal pays from the commit's change (commit:1). The reveal is planned from the commit plan
  // with a placeholder input of the same amount and script; assembleProofCarrier spends the real commit output.
  let commitPlan = null;
  if (revealFromCommitChange) {
    if (fundingUtxos !== undefined && (!Array.isArray(fundingUtxos) || fundingUtxos.length !== 0)) {
      throw Object.assign(new TypeError("LIST commit change requires empty fundingUtxos"), {
        code: "COMMIT_CHANGE_WITH_FUNDING",
      });
    }
    commitPlan = planProofCarrierCommit({
      carrierFundingUtxo,
      feeRateSatVb,
      network: statusView.config.protocol.network,
    });
    if (commitPlan.commitChangeSats === "0") {
      throw Object.assign(new RangeError("LIST commit has no spendable change for reveal"), {
        code: "COMMIT_CHANGE_UNAVAILABLE",
      });
    }
  }
  if (!listingProof?.proof || !Array.isArray(listingProof.publicSignals))
    throw new TypeError("LIST requires the locally generated listing proof result");
  if (verifyProof && !(listingProof.proof instanceof Uint8Array))
    throw new TypeError("LIST formal proof input must be fixed-width binary");
  const anchorTemplate = p2tr(fromHex(anchorSigningPubKeyHex, "anchorSigningPubKeyHex"));
  const anchorScriptHex = bytesHex(anchorTemplate.script);
  const anchorRefund = BigInt(market.anchor_refund_sats_per_share);
  const outputRows = [
    ...lots.map((_, i) => ({
      role: "anchor",
      lotIndex: i,
      scriptHex: anchorScriptHex,
      amountSats: anchorRefund.toString(),
    })),
    {
      role: "p2a",
      scriptHex: checkedProtocol(statusView).destinations.p2aScriptHex,
      amountSats: String(market.p2a_marker_sats ?? statusView.config.mint?.p2a_marker_sats ?? 240),
    },
  ];
  const walletFundingRows = commitPlan
    ? [
        {
          txid: "00".repeat(32),
          index: 1,
          scriptHex: commitPlan.commitChangeScriptHex,
          amountSats: commitPlan.commitChangeSats,
        },
      ]
    : fundingUtxos;
  let btcInputs = relayQuote
    ? []
    : walletFundingRows.map((item, i) => normalizeFundingUtxo(item, `fundingUtxos[${i}]`, "LIST"));
  const carrierFunding = relayQuote ? null : normalizeFundingUtxo(carrierFundingUtxo, "carrierFundingUtxo", "LIST");
  const changeScript = relayQuote ? null : btcInputs[0].witnessUtxo.scriptHex;
  if (relayQuote) {
    const quotedOutputs = relayQuote.reveal?.outputs;
    if (!Array.isArray(quotedOutputs) || quotedOutputs.length !== outputRows.length + 1) {
      throw new TypeError("LIST relay quote must append exactly one node change output");
    }
    for (let index = 0; index < outputRows.length; index += 1) {
      if (
        quotedOutputs[index].scriptHex !== outputRows[index].scriptHex ||
        String(quotedOutputs[index].amountSats) !== outputRows[index].amountSats
      ) {
        throw new TypeError("LIST relay quote base outputs differ from the requested anchors and marker");
      }
    }
    outputRows.push({ role: "node_change", ...quotedOutputs.at(-1) });
  } else {
    outputRows.push({ role: "change", scriptHex: changeScript, amountSats: "0" });
  }
  const outputsForHash = () =>
    outputRows.map((row) => ({
      sats: Number(row.amountSats),
      scriptHex: row.scriptHex,
    }));
  if (
    verifyProof &&
    !(
      statusView?.proofKeys?.listing ??
      statusView?.config?.proof_keys?.listing ??
      statusView?.config?.listing_verification_key
    )
  )
    throw new TypeError("statusView trusted LIST verification key is required");
  const payloadArgs = () => ({
    shareTableAtomic: values,
    sharePricesSats: prices,
    anchorOutputIndexes: lots.map((_, i) => i),
    outputs: outputsForHash(),
    sellerRefundPk,
    sellerRefundViewPkHex,
    sellerRecognitionCiphertextHex,
    ...(relayNodePayoutScriptHex === undefined ? {} : { relayNodePayoutScriptHex }),
    creditsSpent,
    rulesVersion: Number(market.market_rules_version ?? 1),
    refHeight,
    currentPrice,
    noteRoot,
    changeCiphertextHex,
    listingProof,
  });
  let payload = createListingPayloadBrowser(payloadArgs());
  const effectiveCarrierSigningPubKeyHex = relayQuote?.carrierSigningPubKeyHex ?? carrierSigningPubKeyHex;
  let carrier = payloadCarrier(payload.payloadHex, effectiveCarrierSigningPubKeyHex);
  const carrierValue = MARKET_CARRIER_COMMIT_SATS;
  const revealInput = {
    txid: "00".repeat(32),
    index: 0,
    witnessUtxo: {
      scriptHex: bytesHex(carrier.script),
      amountSats: carrierValue.toString(),
    },
    tapInternalKey: carrier.tapInternalKey,
    tapMerkleRoot: carrier.tapMerkleRoot,
    tapLeafScript: carrier.tapLeafScript,
    estimatedWitnessBytes: listCarrierWitnessEstimate(lots.length),
  };
  // A node-funded LIST takes its size and voucher count from the quote; a self-funded LIST plans its own funding.
  let fundingPlan = null;
  let makeFundingPlan = null;
  let applyChange = null;
  let requiredCreditCount = 0n;
  if (relayQuote) {
    requiredCreditCount = BigInt(relayQuote.requiredVouchers);
    const exceedsSafeWalletRange = requiredCreditCount > BigInt(Number.MAX_SAFE_INTEGER);
    if (relayQuote.operation !== "LIST") {
      throw new TypeError("LIST relay quote operation differs from the listing");
    }
    if (exceedsSafeWalletRange || availableCredits < Number(requiredCreditCount)) {
      throw Object.assign(new RangeError("available vouchers do not cover the LIST relay quote"), {
        code: "VOUCHERS_INSUFFICIENT",
      });
    }
    if (
      requiredFullPrivateListVouchers(relayQuote.totalVsize, relayQuote.feeRateSatPerVb, lots.length).toString() !==
      relayQuote.requiredVouchers
    ) {
      throw new RangeError("LIST relay quote voucher count does not match its final two-phase fee and anchors");
    }
  } else {
    const baseFundingOutputs = outputRows.slice(0, -1).map((row) => ({
      scriptHex: row.scriptHex,
      amountSats: row.amountSats,
    }));
    makeFundingPlan = () =>
      planFunding({
        fundingUtxos: btcInputs,
        requiredInputs: [revealInput],
        outputs: baseFundingOutputs,
        changeScriptHex: changeScript,
        feeRateSatVb,
        network: statusView.config.protocol.network,
      });
    fundingPlan = makeFundingPlan();
    btcInputs = fundingPlan.inputs.slice(1);
    applyChange = (changeSats) => {
      if (BigInt(changeSats) < MARKET_DUST_THRESHOLD_SATS) {
        if (outputRows.at(-1)?.role === "change") outputRows.pop();
        return;
      }
      if (outputRows.at(-1)?.role === "change") {
        outputRows.at(-1).amountSats = String(changeSats);
        return;
      }
      outputRows.push({ role: "change", scriptHex: changeScript, amountSats: String(changeSats) });
    };
    applyChange(fundingPlan.changeSats);
  }
  creditsSpent = Number(requiredCreditCount);
  payload = createListingPayloadBrowser(payloadArgs());
  carrier = payloadCarrier(payload.payloadHex, effectiveCarrierSigningPubKeyHex);
  revealInput.witnessUtxo = {
    scriptHex: bytesHex(carrier.script),
    amountSats: carrierValue.toString(),
  };
  revealInput.tapInternalKey = carrier.tapInternalKey;
  revealInput.tapMerkleRoot = carrier.tapMerkleRoot;
  revealInput.tapLeafScript = carrier.tapLeafScript;
  revealInput.estimatedWitnessBytes = listCarrierWitnessEstimate(lots.length);
  if (!relayQuote) {
    fundingPlan = makeFundingPlan();
    if (fundingPlan.changeSats !== String(outputRows.at(-1)?.role === "change" ? outputRows.at(-1).amountSats : "0")) {
      applyChange(fundingPlan.changeSats);
      payload = createListingPayloadBrowser(payloadArgs());
      carrier = payloadCarrier(payload.payloadHex, effectiveCarrierSigningPubKeyHex);
      revealInput.witnessUtxo = { scriptHex: bytesHex(carrier.script), amountSats: carrierValue.toString() };
      revealInput.tapInternalKey = carrier.tapInternalKey;
      revealInput.tapMerkleRoot = carrier.tapMerkleRoot;
      revealInput.tapLeafScript = carrier.tapLeafScript;
      revealInput.estimatedWitnessBytes = listCarrierWitnessEstimate(lots.length);
      fundingPlan = makeFundingPlan();
      if (
        fundingPlan.changeSats !== String(outputRows.at(-1)?.role === "change" ? outputRows.at(-1).amountSats : "0")
      ) {
        throw new Error("LIST funding plan did not converge within three payload-size iterations");
      }
    }
  }
  const decodedPayload = decodeZsatPayloadBrowser(payload.payloadHex);
  if (
    decodedPayload.type !== "LIST" ||
    decodedPayload.encodingVersion !== 2 ||
    decodedPayload.hbody !== payload.hbody ||
    decodedPayload.refHeight !== refHeight ||
    JSON.stringify(decodedPayload.shareTableAtomic) !== JSON.stringify(values) ||
    JSON.stringify(decodedPayload.sharePricesSats) !== JSON.stringify(prices)
  )
    throw new Error("LIST payload decoder round-trip did not match requested intent");
  if (verifyProof) {
    const signals = listingProof.publicSignals.map(String);
    const vk =
      statusView.proofKeys?.listing ??
      statusView.config.listing_verification_key ??
      statusView.config.proof_keys?.listing;
    if (!vk) throw new TypeError("statusView trusted LIST verification key is required");
    if (
      !(listingProof.proof instanceof Uint8Array) ||
      signals.length !== 12 ||
      !(await verifyGroth16(vk, signals, decodeGroth16Proof(listingProof.proof)))
    )
      throw new Error("LIST Groth16 proof is invalid");
    if (
      BigInt(signals[4]) !== BigInt(payload.hbody) ** 2n % f ||
      BigInt(signals[5]) !== BigInt(noteRoot) ||
      BigInt(signals[7]) !== BigInt(payload.vPubOutAtomic) ||
      BigInt(signals[8]) !== BigInt(creditsSpent) ||
      BigInt(signals[9]) !== 1n ||
      BigInt(signals[10]) !== BigInt(payload.vPubOutAtomic) ||
      BigInt(signals[11]) !== BigInt(payload.hbody)
    ) {
      const diagnostics = {
        hbody: payload.hbody,
        proofHbody: signals[11],
        hbodySquareMatches: BigInt(signals[4]) === BigInt(payload.hbody) ** 2n % f,
        noteRoot: String(noteRoot),
        proofRoot: signals[5],
        vPubOut: String(payload.vPubOutAtomic),
        proofVpub: signals[7],
        creditsSpent: String(creditsSpent),
        proofCreditsSpent: signals[8],
        listingMode: signals[9],
        listingAmount: signals[10],
        changeSats: outputRows.at(-1).amountSats,
        relayNodePayoutScriptHex: payload.relayNodePayoutScriptHex,
        refHeight,
        rulesVersion: payload.rulesVersion,
        sellerRefundPk: payload.sellerRefundPk,
        outputs: outputRows.map((row) => ({
          sats: row.amountSats,
          scriptHex: row.scriptHex,
        })),
      };
      throw new Error(`LIST proof public signals do not bind assembled payload: ${JSON.stringify(diagnostics)}`);
    }
  }
  if (relayQuote) {
    const outputs = outputRows.map((row) => ({
      scriptHex: row.scriptHex,
      amountSats: row.amountSats,
    }));
    if (!verifyProof) {
      return {
        operation: "LIST_PREPARE",
        payload,
        decodedPayload,
        hbody: payload.hbody,
        refHeight,
        currentPrice,
        burnsAtomic: payload.burnsAtomic,
        vPubOutAtomic: payload.vPubOutAtomic,
        changeSats: outputRows.at(-1).amountSats,
        estimatedVsize: relayQuote.reveal.vsize,
        creditsSpent,
        downgraded: false,
        networkFeeSats: (BigInt(relayQuote.commit.feeSats) + BigInt(relayQuote.reveal.feeSats)).toString(),
        outputs: outputRows,
        anchorScriptHex,
      };
    }
    const relayDraft = createPrivateRelaySubmitDraft({
      quote: relayQuote,
      payload: decodedPayload,
      payloadHex: payload.payloadHex,
      outputs,
      creditsSpent,
      commitVsize: relayQuote.commit.vsize,
      revealVsize: relayQuote.reveal.vsize,
      nowMs,
    });
    return {
      ...relayDraft,
      // The exact /relay/submit body; the other fields describe the LIST for the confirmation screen.
      relayDraft,
      operation: "LIST_RELAY_DRAFT",
      // The node funds and signs every input of a relayed transaction; the wallet signs nothing.
      signingPlan: [],
      networkFeeSats: (BigInt(relayQuote.commit.feeSats) + BigInt(relayQuote.reveal.feeSats)).toString(),
      requiredVouchers: relayQuote.requiredVouchers,
      outputs: outputRows,
      anchorScriptHex,
      refHeight,
      currentPrice,
      downgraded: false,
    };
  }
  const revealOutputs = outputRows.map((row) => ({
    scriptHex: row.scriptHex,
    amountSats: row.amountSats,
  }));
  // The carrier alone usually covers a LIST reveal; the commit change is spent only if the reveal plan selected it,
  // and otherwise stays in the wallet.
  const spendsCommitChange =
    commitPlan !== null && btcInputs.some((input) => input.txid === "00".repeat(32) && input.index === 1);
  const assembled = assembleProofCarrier({
    operation: "LIST",
    payloadHex: payload.payloadHex,
    outputs: revealOutputs,
    fundingUtxos: commitPlan ? [] : btcInputs,
    revealFromCommitChange: spendsCommitChange,
    carrierFundingUtxo: carrierFunding,
    carrierSigningPubKeyHex,
    feeRateSatVb,
    statusView,
    carrierWitnessEstimate: listCarrierWitnessEstimate(lots.length),
  });
  const reveal = assembled;
  if (creditsSpent > 0 && BigInt(creditsSpent) < requiredVouchers(reveal.estimatedVsize, feeRateSatVb)) {
    throw new Error("LIST voucher spend does not cover the final transaction fee estimate");
  }
  const revealTx = Transaction.fromPSBT(Uint8Array.from(globalThis.atob(reveal.psbt), (c) => c.charCodeAt(0)));
  const actualFee = BigInt(reveal.feeSats);
  const finalMinimumFee = feeSatsForVsize(feeRateSatVb, reveal.estimatedVsize);
  if (actualFee < finalMinimumFee) throw new Error("LIST reveal fee is below the final transaction size estimate");
  const anchorPresignPsbts = lots.map((lot, index) => {
    // The same seller amount the relaying node and the buyer check the presignature against.
    const sellerSats = lotSellerPresignSats(prices[index], values[index]);
    return buildAnchorPresignPsbt(
      {
        txid: revealTx.id,
        index,
        witnessUtxo: {
          scriptHex: anchorScriptHex,
          amountSats: anchorRefund.toString(),
        },
        tapInternalKey: fromHex(anchorSigningPubKeyHex),
        sighashType: SigHash.SINGLE_ANYONECANPAY,
        estimatedWitnessBytes: 67,
      },
      { scriptHex: anchorScriptHex, amountSats: sellerSats.toString() },
    );
  });
  return {
    ...assembled,
    operation: "LIST",
    payloadHex: payload.payloadHex,
    payload,
    decodedPayload,
    outputs: outputRows,
    anchorScriptHex,
    anchorPresignPsbts: anchorPresignPsbts.map((row) => row.psbt),
    // One batch for a single wallet confirmation: commit, reveal, then one anchor presignature per lot. The reveal
    // txid is fixed before signing (txids exclude witnesses), so the anchors can be presigned in the same batch.
    signingBatch: draftSigningBatch({
      psbts: assembled.psbts,
      anchorPresignPsbts: anchorPresignPsbts.map((row) => row.psbt),
    }),
    signingPlan: draftSigningPlan(
      { psbts: assembled.psbts, anchorPresignPsbts: anchorPresignPsbts.map((row) => row.psbt) },
      walletNetworkSetting(),
    ),
    anchorPresignInstructions: anchorPresignPsbts.map((row, index) => ({
      lotIndex: index,
      txid: revealTx.id,
      vout: index,
      sighashType: "SIGHASH_SINGLE|ANYONECANPAY",
      psbt: row.psbt,
    })),
    networkFeeSats: (actualFee + BigInt(assembled.commitFeeSats)).toString(),
    commitFeeSats: assembled.commitFeeSats,
    refHeight,
    currentPrice,
    downgraded: false,
  };
}

/** Prepare the exact LIST public statement for a browser-local prover. The placeholder
 * proof has the same fixed-width binary shape as a real Groth16 proof; its PSBT is never returned. */
export async function prepareList(args) {
  const prepared = await assembleList({ ...args, listingProof: LISTING_PROOF_SHAPE }, false);
  const { listingProof: _proof, ...payload } = prepared.payload;
  return {
    operation: "LIST_PREPARE",
    payload,
    hbody: payload.hbody,
    refHeight: prepared.refHeight,
    currentPrice: prepared.currentPrice,
    burnsAtomic: payload.burnsAtomic,
    vPubOutAtomic: payload.vPubOutAtomic,
    changeSats: prepared.outputs.at(-1).amountSats,
    estimatedVsize: prepared.estimatedVsize,
    creditsSpent: prepared.payload.creditsSpent,
    downgraded: prepared.downgraded,
    networkFeeSats: prepared.networkFeeSats ?? prepared.feeSats,
    outputs: prepared.outputs,
    anchorScriptHex: prepared.anchorScriptHex,
  };
}

/** Build the node quote request from the exact anchor and P2A outputs used by LIST. */
export function prepareListRelayQuoteRequest({
  statusView,
  lots,
  anchorSigningPubKeyHex,
  estimatedCommitVsize,
  estimatedRevealVsize,
  nullifiers,
}) {
  const market = requireStatus(statusView);
  if (!Array.isArray(lots) || lots.length < 1 || lots.length > MAX_LIST_LOTS) {
    throw new RangeError(`LIST requires 1 to ${MAX_LIST_LOTS} lots`);
  }
  if (!/^(?:[0-9a-f]{2}){32}$/i.test(anchorSigningPubKeyHex ?? "")) {
    throw new TypeError("LIST anchorSigningPubKeyHex must be 32-byte x-only hex");
  }
  const anchorScriptHex = bytesHex(p2tr(fromHex(anchorSigningPubKeyHex, "anchorSigningPubKeyHex")).script);
  const outputs = [
    ...lots.map(() => ({
      scriptHex: anchorScriptHex,
      amountSats: ANCHOR_REFUND_SATS_PER_SHARE.toString(),
    })),
    {
      scriptHex: P2A_MARKER_SCRIPT_HEX,
      amountSats: P2A_MARKER_SATS.toString(),
    },
  ];
  return createPrivateRelayQuoteRequest({
    operation: "LIST",
    outputs,
    estimatedCommitVsize,
    estimatedRevealVsize,
    lotCount: lots.length,
    nullifiers,
  });
}

// Header rule version from statusView; LIST is refused in the quiet period or off CURRENT (payload-rule-guard.mjs).
export async function buildList(args) {
  return withStatusRuleVersion(withAgreement(args), "LIST", () => buildListUnchecked(args));
}

async function buildListUnchecked(args) {
  return assembleList(args, true);
}

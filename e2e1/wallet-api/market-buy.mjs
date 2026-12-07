import {
  BN254_SCALAR_MODULUS,
  MARKET_CARRIER_COMMIT_SATS,
  MARKET_DUST_THRESHOLD_SATS,
  MAX_BUY_LOTS,
  MAX_LIST_LOTS,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { allocateMarketBuyPayouts } from "../../packages/zsat-core/src/rules/market-policy.mjs";
import { isAllowedPayoutScriptHex } from "../../packages/zsat-core/src/encoding/script-validation.mjs";
import { SigHash, Transaction, p2tr } from "@scure/btc-signer";
import { sha256 } from "@noble/hashes/sha2.js";
import { isTick, lotAmountSats, tickDistance } from "../src/price-ticks.mjs";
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
import {
  decodeGroth16Proof,
  encodeGroth16Proof,
  validateGroth16PublicInputs,
  verifyGroth16,
} from "../src/groth16-proof-binary.mjs";

import {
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
  requirePostMintStartCommit,
} from "./shared.mjs";
import { buildAnchorPresignPsbt } from "./psbt.mjs";
import { buildPlannedPsbt, commitChangeInput, planFunding } from "./funding.mjs";
import { planProofCarrierCommit } from "./proof-carrier.mjs";
import { consumeIssuedBuyerKeyIndex } from "../src/buyer-index-wallet.mjs";
import { deriveBuyerOneTimeKeyFromSeed } from "../src/market-settlement-browser.mjs";
import { isBuyableLotStatus } from "../../packages/zsat-core/src/state/market-ledger.mjs";
import { draftSigningPlan } from "../src/describe-psbt-browser.mjs";
import { walletNetworkSetting } from "./wallet-network.mjs";
import { withAgreement, withStatusRuleVersion } from "./payload-rule-guard.mjs";
// Stands in for the commit txid while the reveal is planned; replaced by the real commit change input.
const COMMIT_CHANGE_PLACEHOLDER_TXID = "00".repeat(32);

function upgradeExpiredLotError({ listingTxid, lotIndex }) {
  return Object.assign(
    new Error(`BUY lot ${listingTxid}:${lotIndex} is upgrade_expired; pass allowUpgradeExpired: true to buy it`),
    { code: "BUY_LOT_UPGRADE_EXPIRED" },
  );
}

// Header rule version from statusView; BUY is refused in the quiet period or off CURRENT (payload-rule-guard.mjs).
export async function buildBuy(args) {
  return withStatusRuleVersion(withAgreement(args), "BUY", () => buildBuyUnchecked(args));
}

async function buildBuyUnchecked({
  selectedLots,
  buyerUtxos,
  carrierFundingUtxo,
  carrierSigningPubKeyHex,
  walletSeedHex,
  buyerPk,
  buyerKeyIndex,
  referralCode,
  feeRateSatVb,
  statusView,
  revealFromCommitChange = false,
  allowUpgradeExpired = false,
}) {
  const market = requireStatus(statusView);
  if (!Array.isArray(selectedLots) || selectedLots.length < 1 || selectedLots.length > MAX_BUY_LOTS)
    throw new RangeError(`multi-listing BUY must contain 1 to ${MAX_BUY_LOTS} selected lots`);
  if (typeof revealFromCommitChange !== "boolean") throw new TypeError("BUY revealFromCommitChange must be a boolean");
  if (typeof allowUpgradeExpired !== "boolean") throw new TypeError("BUY allowUpgradeExpired must be a boolean");
  if (!revealFromCommitChange && (!Array.isArray(buyerUtxos) || buyerUtxos.length < 1))
    throw new TypeError("BUY requires at least one buyer funding UTXO");
  if (!carrierFundingUtxo) throw new TypeError("BUY requires a separate carrier commitment funding UTXO");
  requirePostMintStartCommit(statusView, "BUY_carrier");
  if (!Number.isSafeInteger(feeRateSatVb) || feeRateSatVb <= 0)
    throw new RangeError("feeRateSatVb must be a positive integer");
  // Single-UTXO BUY: the reveal pays from the commit's change (commit:1). It is planned here from the commit plan and
  // replaced by the real commit output once the commit exists; the builder still computes the exact reveal change.
  let commitPlan = null;
  let buyerFundingRows = buyerUtxos;
  if (revealFromCommitChange) {
    if (buyerUtxos !== undefined && (!Array.isArray(buyerUtxos) || buyerUtxos.length !== 0)) {
      throw Object.assign(new TypeError("BUY commit change requires empty buyerUtxos"), {
        code: "COMMIT_CHANGE_WITH_FUNDING",
      });
    }
    commitPlan = planProofCarrierCommit({
      carrierFundingUtxo,
      feeRateSatVb,
      network: statusView.config.protocol.network,
    });
    if (commitPlan.commitChangeSats === "0") {
      throw Object.assign(new RangeError("BUY commit has no spendable change for reveal"), {
        code: "COMMIT_CHANGE_UNAVAILABLE",
      });
    }
    buyerFundingRows = [
      {
        txid: COMMIT_CHANGE_PLACEHOLDER_TXID,
        index: 1,
        scriptHex: commitPlan.commitChangeScriptHex,
        amountSats: commitPlan.commitChangeSats,
      },
    ];
  }
  if (typeof walletSeedHex !== "string") throw new TypeError("walletSeedHex is required for BUY");
  // W3/R4: BUY owner keys must follow the wallet seed and the issued one-time index so a seed scan can recover them.
  const derivedBuyerKey = await deriveBuyerOneTimeKeyFromSeed({ seedHex: walletSeedHex, keyIndex: buyerKeyIndex });
  const derivedBuyerPk = String(derivedBuyerKey.buyerPk);
  if (buyerPk !== undefined && String(fieldElement(buyerPk, "buyerPk")) !== derivedBuyerPk) {
    const error = new Error("buyerPk differs from the wallet seed-derived key");
    error.code = "BUYER_KEY_MISMATCH";
    throw error;
  }
  buyerPk = derivedBuyerPk;
  const normalized = selectedLots.map((selection, i) => {
    if (!Number.isInteger(selection.lotIndex) || !/^[0-9a-f]{64}$/i.test(String(selection.listingTxid)))
      throw new TypeError(`BUY selection ${i} needs listingTxid and lotIndex`);
    const listing = (statusView.market?.listings ?? []).find(
      (row) => String(row.id ?? row.txid).toLowerCase() === selection.listingTxid.toLowerCase(),
    );
    const lot = findLot(statusView, selection.listingTxid, selection.lotIndex);
    // Consensus accepts a BUY of an open lot and of a lot an upgrade expired (A5, sold at the listed price).
    if (!listing || !lot || !isBuyableLotStatus(lot.status))
      throw new Error(`BUY lot ${selection.listingTxid}:${selection.lotIndex} is not open in statusView`);
    // The rules say an upgrade_expired lot is no longer offered for sale, so the builder only buys one when the
    // caller opts in explicitly.
    if (lot.status === "upgrade_expired" && !allowUpgradeExpired) throw upgradeExpiredLotError(selection);
    if (!isAllowedPayoutScriptHex(String(listing.nodePayoutScriptHex ?? "")))
      throw new Error(`BUY lot ${selection.lotIndex} has no status-derived node payout script`);
    const gross = Number(lot.priceSats ?? lotAmountSats(lot.unitPriceSats, lot.valueAtomic));
    if (!Number.isSafeInteger(gross) || BigInt(gross) < BigInt(market.min_lot_price_sats ?? 0))
      throw new RangeError(`BUY lot ${selection.lotIndex} gross price is invalid`);
    return { listing, lot, gross, anchorInput: psbtInputFromAnchor(listing, lot) };
  });
  const seen = new Set();
  for (const { listing, lot } of normalized) {
    const key = `${listing.id}:${lot.lotIndex}`;
    if (seen.has(key)) throw new Error(`BUY contains duplicate lot ${key}`);
    seen.add(key);
  }
  // W1: consensus binds the referral to the carrier's origin script, which is the script of the UTXO that funds
  // the commit transaction (payerScriptForTransaction in zsat-core). Change still returns to the buyer UTXO address.
  const payerScriptHex = normalizeFundingUtxo(carrierFundingUtxo, "carrierFundingUtxo").witnessUtxo.scriptHex;
  const buyerScript = String(
    buyerFundingRows[0].scriptHex ?? buyerFundingRows[0].witnessUtxo?.scriptHex ?? "",
  ).toLowerCase();
  fromHex(buyerScript, "buyer UTXO scriptHex");
  const referral = resolveReferral({
    statusView,
    payerScriptHex,
    referralCode,
    buyerPk,
  });
  const protocol = checkedProtocol(statusView);
  const noReferrerScript = referral ? null : protocol.require("noReferrerPayoutScriptHex");
  buyerKeyIndex = consumeIssuedBuyerKeyIndex(buyerKeyIndex);
  const grossTotal = normalized.reduce((sum, row) => sum + BigInt(row.gross), 0n);
  const minimumBuyTotal = BigInt(market.min_buy_total_sats ?? 12_500);
  if (grossTotal < minimumBuyTotal) throw new RangeError("buy_below_minimum_total");
  for (const [i, row] of normalized.entries()) {
    if (!/^5120[0-9a-f]{64}$/i.test(String(row.lot.anchorScriptHex ?? ""))) {
      throw new TypeError(`BUY anchor ${i} must be P2TR`);
    }
  }
  const buyRules = {
    referrerFeeBps: market.referrer_fee_bps,
    nodeFeeBps: market.node_fee_bps,
    fixedNodeFeeSats: market.buyer_fixed_fee_sats,
    anchorRefundSats: market.anchor_refund_sats_per_share,
    dustThresholdSats: MARKET_DUST_THRESHOLD_SATS,
    version: Number(normalized[0].listing.rulesVersion ?? market.rules_version ?? 1),
  };
  // One node fee output per distinct node script, numbered in order of first appearance among the lots.
  const groups = [];
  const nodeGroupIndexByLot = normalized.map((row) => {
    const scriptHex = row.listing.nodePayoutScriptHex.toLowerCase();
    let groupIndex = groups.findIndex((group) => group.scriptHex === scriptHex);
    if (groupIndex < 0) groupIndex = groups.push({ scriptHex }) - 1;
    return groupIndex;
  });
  const payout = allocateMarketBuyPayouts({
    grossSats: grossTotal,
    sellerGrossSats: normalized.map((row) => BigInt(row.gross)),
    nodeGroupIndexByLot,
    hasReferrer: Boolean(referral),
    rules: buyRules,
  });
  const refGross = BigInt(payout.quote.referrerSats);
  const referralDust = BigInt(payout.quote.mergedReferralDustSats) > 0n;
  const outputs = [];
  const anchors = [];
  const sellerIndexes = [];
  for (const [i, row] of normalized.entries()) {
    const sellerIndex = addOutput(outputs, "seller", row.lot.anchorScriptHex, payout.sellerSatsByLot[i], {
      lot: i,
    });
    sellerIndexes.push(sellerIndex);
  }
  const anchorRefundIndexes = normalized.map((row, i) =>
    addOutput(outputs, "anchor-refund", row.lot.anchorScriptHex, market.anchor_refund_sats_per_share, { lot: i }),
  );
  let referrerOutputIndex = null;
  if (referral && !referralDust) referrerOutputIndex = addOutput(outputs, "referrer", referral.scriptHex, refGross);
  let noReferrerOutputIndex = null;
  if (!referral && payout.quote.noReferrerSats > 0)
    noReferrerOutputIndex = addOutput(outputs, "no-referrer", noReferrerScript, payout.quote.noReferrerSats);
  const nodeFeeOutputIndexes = [];
  for (const [i, group] of groups.entries()) {
    const nodeAmount = payout.nodeSatsByGroup[i];
    nodeFeeOutputIndexes.push(
      addOutput(outputs, "node", group.scriptHex, nodeAmount + (i === 0 ? BigInt(market.buyer_fixed_fee_sats) : 0n), {
        node: i,
      }),
    );
  }
  const fixedNodeFeeOutputIndex = nodeFeeOutputIndexes[0];
  addOutput(
    outputs,
    "p2a",
    protocol.destinations.p2aScriptHex,
    market.p2a_marker_sats ?? statusView.config.mint?.p2a_marker_sats ?? 240,
  );
  const buyerPaidOutputIndexes = [
    ...sellerIndexes,
    ...(referrerOutputIndex === null ? [] : [referrerOutputIndex]),
    ...(noReferrerOutputIndex === null ? [] : [noReferrerOutputIndex]),
    ...nodeFeeOutputIndexes,
  ];
  const inputRows = [
    ...normalized.map((row) => row.anchorInput),
    null, // fixed below: payload carrier follows the SINGLE|ACP anchors
    ...buyerFundingRows.map((utxo, i) => normalizeFundingUtxo(utxo, `buyerUtxos[${i}]`)),
  ];
  const changeIndex = addOutput(outputs, "change", buyerScript, 0n);
  const anchorsForPayload = normalized.map((row, i) => {
    const nodeIdx = nodeGroupIndexByLot[i];
    return {
      listingTxid: row.listing.id,
      lotIndex: row.lot.lotIndex,
      sellerOutputIndex: sellerIndexes[i],
      nodeFeeOutputIndex: nodeFeeOutputIndexes[nodeIdx],
      anchorRefundOutputIndex: anchorRefundIndexes[i],
    };
  });
  const payloadOutputs = () => outputs.map((row) => ({ sats: Number(row.amountSats), scriptHex: row.scriptHex }));
  const assemblePayload = () =>
    createMultiListingBuyPayloadBrowser({
      anchors: anchorsForPayload,
      outputs: payloadOutputs(),
      buyerPk: String(buyerPk),
      referrerPk: referral?.ownerPk ?? "0",
      ...(referral ? { referrerScriptHex: referral.scriptHex } : {}),
      rulesVersion: Number(normalized[0].listing.rulesVersion ?? market.rules_version ?? 1),
      buyerPaidOutputIndexes,
      referrerOutputIndex,
      noReferrerOutputIndex,
      nodeFeeOutputIndexes,
      fixedNodeFeeOutputIndex,
      buyerKeyIndex,
    });

  let payload = assemblePayload();
  let carrier = payloadCarrier(payload.payloadHex, carrierSigningPubKeyHex);
  const carrierValue = MARKET_CARRIER_COMMIT_SATS;
  const carrierInput = {
    txid: "00".repeat(32),
    index: 0,
    witnessUtxo: { scriptHex: bytesHex(carrier.script), amountSats: carrierValue.toString() },
    tapInternalKey: carrier.tapInternalKey,
    tapMerkleRoot: carrier.tapMerkleRoot,
    tapLeafScript: carrier.tapLeafScript,
    estimatedWitnessBytes: carrier.tapLeafScript?.[0]?.script?.length
      ? carrier.tapLeafScript[0].script.length + 100
      : 300,
  };
  inputRows[normalized.length] = carrierInput;
  const mandatoryRevealInputs = [...normalized.map((row) => row.anchorInput), carrierInput];
  const fundingPlan = planFunding({
    fundingUtxos: buyerFundingRows.map((utxo, index) => normalizeFundingUtxo(utxo, `buyerUtxos[${index}]`)),
    requiredInputs: mandatoryRevealInputs,
    outputs: outputs.slice(0, -1).map((row) => ({ scriptHex: row.scriptHex, amountSats: row.amountSats })),
    changeScriptHex: buyerScript,
    feeRateSatVb,
    network: statusView.config.protocol.network,
  });
  const selectedBuyerUtxos = fundingPlan.inputs.slice(mandatoryRevealInputs.length);
  if (fundingPlan.changeSats === "0") outputs.splice(changeIndex, 1);
  else outputs[changeIndex].amountSats = fundingPlan.changeSats;
  const networkFeeSats = BigInt(fundingPlan.feeSats);
  inputRows.splice(normalized.length + 1, inputRows.length, ...selectedBuyerUtxos);
  payload = assemblePayload();
  carrier = payloadCarrier(payload.payloadHex, carrierSigningPubKeyHex);
  const carrierInputUpdated = {
    ...carrierInput,
    witnessUtxo: { scriptHex: bytesHex(carrier.script), amountSats: carrierValue.toString() },
    tapInternalKey: carrier.tapInternalKey,
    tapMerkleRoot: carrier.tapMerkleRoot,
    tapLeafScript: carrier.tapLeafScript,
    estimatedWitnessBytes: carrier.tapLeafScript?.[0]?.script?.length
      ? carrier.tapLeafScript[0].script.length + 100
      : 300,
  };
  inputRows[normalized.length] = carrierInputUpdated;
  const decodedPayload = decodeZsatPayloadBrowser(hexBytes(payload.payloadHex, "BUY payload"));
  if (
    decodedPayload.type !== "BUY" ||
    decodedPayload.encodingVersion !== 3 ||
    decodedPayload.hbody !== payload.hbody ||
    JSON.stringify(decodedPayload.anchors) !== JSON.stringify(anchorsForPayload)
  )
    throw new Error("BUY payload decoder round-trip did not match the selected lots");
  const finalOutputs = outputs.map((row) => ({ scriptHex: row.scriptHex, amountSats: row.amountSats }));
  const quotedOutputs = finalOutputs.map((row) => ({ sats: Number(row.amountSats), scriptHex: row.scriptHex }));
  const buyerPaid = buyerPaidOutputIndexes.map((index) => outputs[index]);
  const buyerPaidSats = buyerPaid.reduce((sum, row) => sum + BigInt(row.amountSats), 0n);
  const targetPaidSats = grossTotal + BigInt(market.buyer_fixed_fee_sats);
  const roundingRemainderSats = targetPaidSats - buyerPaidSats;
  const roundingBoundSats = BigInt(normalized.length + groups.length + (referral ? 1 : 0));
  if (buyerPaid.some((row) => !row) || roundingRemainderSats < 0n || roundingRemainderSats > roundingBoundSats) {
    throw new Error(
      `BUY payment outputs fail policy amount check ` +
        `(target=${targetPaidSats}, paid=${buyerPaidSats}, maxRounding=${roundingBoundSats})`,
    );
  }
  const reveal = buildPlannedPsbt({
    inputs: inputRows,
    outputs: finalOutputs,
    feeRateSatVb,
    network: statusView.config.protocol.network,
  });
  if (BigInt(reveal.feeSats) !== networkFeeSats)
    throw new Error("BUY PSBT fee changed after output assembly; refusing to build");
  const commitFunding = normalizeFundingUtxo(carrierFundingUtxo, "carrierFundingUtxo");
  const commitInput = [commitFunding];
  const commitChangeScript = commitFunding.witnessUtxo.scriptHex;
  const commitOutputs = [
    { scriptHex: bytesHex(carrier.script), amountSats: carrierValue.toString() },
    { scriptHex: commitChangeScript, amountSats: "0" },
  ];
  const commit = planFunding({
    fundingUtxos: commitInput,
    outputs: [commitOutputs[0]],
    changeScriptHex: commitChangeScript,
    feeRateSatVb,
    network: statusView.config.protocol.network,
  });
  commitOutputs[1] = commit.outputs[1];
  const commitTx = Transaction.fromPSBT(Uint8Array.from(globalThis.atob(commit.psbt), (char) => char.charCodeAt(0)));
  const revealInputRows = inputRows.map((row) => ({ ...row }));
  revealInputRows[normalized.length] = { ...carrierInputUpdated, txid: commitTx.id, index: 0 };
  if (commitPlan) {
    if (commit.changeSats !== commitPlan.commitChangeSats || commit.feeSats !== commitPlan.commitFeeSats) {
      throw new Error("BUY commit differs from its single-UTXO commit plan");
    }
    const placeholderIndex = revealInputRows.findIndex(
      (row) => row.txid === COMMIT_CHANGE_PLACEHOLDER_TXID && row.index === 1,
    );
    if (placeholderIndex >= 0) {
      const changeInput = commitChangeInput(commit, commitTx, "BUY commit");
      if (!changeInput) throw new Error("BUY commit has no change output for the planned reveal input");
      revealInputRows[placeholderIndex] = changeInput;
    }
  }
  const revealWithCommit = buildPlannedPsbt({
    inputs: revealInputRows,
    outputs: finalOutputs,
    feeRateSatVb,
    network: statusView.config.protocol.network,
  });
  if (BigInt(revealWithCommit.feeSats) !== networkFeeSats)
    throw new Error("BUY reveal fee changed after commitment txid insertion");
  for (const [i, row] of normalized.entries()) {
    if (
      outputs[sellerIndexes[i]].scriptHex !== row.lot.anchorScriptHex ||
      BigInt(outputs[sellerIndexes[i]].amountSats) !== payout.sellerSatsByLot[i]
    )
      throw new Error(`BUY seller output ${i} fails policy self-check`);
    if (
      outputs[anchorRefundIndexes[i]].scriptHex !== row.lot.anchorScriptHex ||
      BigInt(outputs[anchorRefundIndexes[i]].amountSats) !== BigInt(market.anchor_refund_sats_per_share)
    )
      throw new Error(`BUY anchor refund ${i} fails policy self-check`);
  }
  if (
    referrerOutputIndex !== null &&
    (outputs[referrerOutputIndex].scriptHex !== referral.scriptHex ||
      BigInt(outputs[referrerOutputIndex].amountSats) !== refGross)
  )
    throw new Error("BUY referrer payment fails policy self-check");
  for (const [i, group] of groups.entries()) {
    const expected = payout.nodeSatsByGroup[i] + (i === 0 ? BigInt(market.buyer_fixed_fee_sats) : 0n);
    const actual = outputs[nodeFeeOutputIndexes[i]];
    if (actual.scriptHex !== group.scriptHex || BigInt(actual.amountSats) !== expected)
      throw new Error(`BUY node output ${i} fails policy self-check`);
  }
  if (!referral && noReferrerScript) {
    const expected = BigInt(payout.quote.noReferrerSats),
      actual = outputs[noReferrerOutputIndex];
    if (!actual || actual.scriptHex !== noReferrerScript || BigInt(actual.amountSats) !== expected)
      throw new Error("BUY designated no-referrer payout fails policy self-check");
  }
  const paymentCheck = {
    valid: true,
    ruleSource: "statusView.config.market",
    grossSats: grossTotal.toString(),
    targetPaidSats: targetPaidSats.toString(),
    buyerPaidSats: buyerPaidSats.toString(),
    roundingRemainderSats: roundingRemainderSats.toString(),
  };
  return {
    ...revealWithCommit,
    operation: "BUY",
    psbt: revealWithCommit.psbt,
    commitPsbt: commit.psbt,
    psbts: [commit.psbt, revealWithCommit.psbt],
    signingPlan: draftSigningPlan({ psbts: [commit.psbt, revealWithCommit.psbt] }, walletNetworkSetting()),
    payloadHex: payload.payloadHex,
    payload,
    decodedPayload,
    outputs,
    commitFeeSats: commit.feeSats,
    networkFeeSats: (networkFeeSats + BigInt(commit.feeSats)).toString(),
    grossSats: grossTotal.toString(),
    sellerFeeSats: String(payout.quote.sellerSats),
    referrerFeeSats: (referralDust ? 0n : refGross).toString(),
    nodeFeeSats: groups.map((group, i) => ({
      scriptHex: group.scriptHex,
      outputIndex: nodeFeeOutputIndexes[i],
      sats: outputs[nodeFeeOutputIndexes[i]].amountSats,
    })),
    fixedFeeSats: String(market.buyer_fixed_fee_sats),
    verifiedPayment: paymentCheck.valid,
    paymentCheck,
    outputCheck: quotedOutputs,
  };
}

/** Build a batch CANCEL PSBT for open lots belonging to one listing. */

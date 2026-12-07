import {
  BN254_SCALAR_MODULUS,
  MARKET_CARRIER_COMMIT_SATS,
  ANCHOR_REFUND_SATS_PER_SHARE,
  MAX_BUY_LOTS,
  MAX_LIST_LOTS,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { allocateMarketBuyPayouts } from "../../packages/zsat-core/src/rules/market-policy.mjs";
import { isBuyableLotStatus } from "../../packages/zsat-core/src/state/market-ledger.mjs";
import { SigHash, p2tr } from "@scure/btc-signer";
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
} from "./shared.mjs";
import { buildAnchorPresignPsbt } from "./psbt.mjs";
import { planFunding } from "./funding.mjs";
import { assembleProofCarrier } from "./proof-carrier.mjs";
import { consumeIssuedBuyerKeyIndex } from "../src/buyer-index-wallet.mjs";
import { withStatusRuleVersion } from "./payload-rule-guard.mjs";
function cancelError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** Reconstruct the key-path anchor inputs from public listing data and the seller's anchor key. */
export function cancelAnchorInputs(statusView, listingTxid, anchorSigningPubKeyHex, lotIndexes) {
  const normalizedTxid = String(listingTxid).toLowerCase();
  const listings = statusView?.market?.listings;
  const listing = (Array.isArray(listings) ? listings : []).find(
    (row) => String(row.id ?? row.txid).toLowerCase() === normalizedTxid,
  );
  if (!listing) {
    throw cancelError("CANCEL_LISTING_NOT_FOUND", `CANCEL listing ${normalizedTxid} was not found`);
  }
  if (
    !Array.isArray(lotIndexes) ||
    lotIndexes.length < 1 ||
    lotIndexes.length > MAX_LIST_LOTS ||
    new Set(lotIndexes).size !== lotIndexes.length
  ) {
    throw new RangeError(`CANCEL lotIndexes must contain 1 to ${MAX_LIST_LOTS} unique entries`);
  }
  const keyBytes = hexBytes(anchorSigningPubKeyHex);
  if (keyBytes.length !== 32) throw new RangeError("anchorSigningPubKeyHex must encode 32 bytes");
  // LIST creates each anchor as p2tr(anchorSigningPubKeyHex); CANCEL spends that key-path output (listing.mjs:192).
  const expectedScriptHex = bytesHex(p2tr(keyBytes).script);
  const indexedLots = lotIndexes.map((lotIndex) => {
    const lot = listing.lots?.find((entry) => entry.lotIndex === lotIndex);
    // Same rule as consensus (settleMarketAnchorSpend): the seller can cancel an open lot, and a lot an upgrade
    // expired (upgrade_expired) is refunded in full on CANCEL too. Sold and refunded lots cannot be cancelled.
    if (!lot || !isBuyableLotStatus(lot.status)) {
      throw cancelError("CANCEL_LOT_NOT_OPEN", `CANCEL lot ${lotIndex} is missing or not open`);
    }
    return { lotIndex, lot };
  });
  const unownedLotIndexes = indexedLots
    .filter(({ lot }) => String(lot.anchorScriptHex).toLowerCase() !== expectedScriptHex)
    .map(({ lotIndex }) => lotIndex);
  if (unownedLotIndexes.length > 0) {
    throw cancelError(
      "CANCEL_ANCHOR_NOT_OWNED",
      `CANCEL anchor is not owned for lotIndexes: ${unownedLotIndexes.join(", ")}`,
    );
  }
  return indexedLots.map(({ lot }) => {
    const txid = String(lot.anchorOutpoint?.txid ?? "").toLowerCase();
    const index = lot.anchorOutpoint?.vout;
    if (!/^[0-9a-f]{64}$/.test(txid) || !Number.isSafeInteger(index) || index < 0) {
      throw cancelError("CANCEL_ANCHOR_DATA_INVALID", `CANCEL lot ${lot.lotIndex} has an invalid anchor outpoint`);
    }
    // Replay records every anchor at the LIST transaction's own txid; an outpoint naming another transaction could
    // point at the same seller's anchor of a different listing and cancel that one instead.
    if (txid !== normalizedTxid) {
      throw cancelError(
        "CANCEL_ANCHOR_DATA_INVALID",
        `CANCEL lot ${lot.lotIndex} anchor outpoint is not in listing ${normalizedTxid}`,
      );
    }
    return {
      txid,
      index,
      witnessUtxo: {
        script: hexBytes(lot.anchorScriptHex),
        amount: ANCHOR_REFUND_SATS_PER_SHARE,
      },
      tapInternalKey: Uint8Array.from(keyBytes),
    };
  });
}

/** The browser CANCEL: the anchor key must be passed explicitly; the legacy fallback stays internal to wallet-api. */
export function buildBrowserCancel(options) {
  if (typeof options?.anchorSigningPubKeyHex !== "string") {
    throw cancelError("CANCEL_ANCHOR_KEY_REQUIRED", "buildCancel requires anchorSigningPubKeyHex");
  }
  return buildCancel(options);
}

// Header rule version from statusView.ruleVersion (payload-rule-guard.mjs).
export function buildCancel(args) {
  return withStatusRuleVersion(args?.statusView, "CANCEL", () => buildCancelUnchecked(args));
}

function buildCancelUnchecked({
  selectedLots,
  fundingUtxo,
  carrierSigningPubKeyHex,
  anchorSigningPubKeyHex,
  feeRateSatVb,
  statusView,
}) {
  requireStatus(statusView);
  if (
    !Array.isArray(selectedLots) ||
    selectedLots.length < 1 ||
    selectedLots.length > MAX_LIST_LOTS ||
    new Set(selectedLots.map((x) => `${x.listingTxid}:${x.lotIndex}`)).size !== selectedLots.length
  ) {
    throw new RangeError(`CANCEL must contain 1 to ${MAX_LIST_LOTS} unique selected lots`);
  }
  if (!fundingUtxo) throw new TypeError("CANCEL requires a carrier funding UTXO");
  if (!Number.isSafeInteger(feeRateSatVb) || feeRateSatVb <= 0)
    throw new RangeError("feeRateSatVb must be a positive integer");
  const listingTxid = String(selectedLots[0].listingTxid).toLowerCase();
  const listing = (statusView.market?.listings ?? []).find(
    (row) => String(row.id ?? row.txid).toLowerCase() === listingTxid,
  );
  if (!listing) throw cancelError("CANCEL_LISTING_NOT_FOUND", "CANCEL listing was not found in statusView");
  const lotIndexes = selectedLots.map((selection) => {
    if (
      String(selection.listingTxid).toLowerCase() !== listingTxid ||
      !Number.isInteger(selection.lotIndex) ||
      selection.lotIndex < 0 ||
      selection.lotIndex >= MAX_LIST_LOTS
    )
      throw new Error("one CANCEL payload can only reference unique lots from one listing");
    return selection.lotIndex;
  });
  // Keep the historical M4 regtest generator call shape working; new callers pass the public key explicitly.
  const effectiveAnchorSigningPubKeyHex =
    anchorSigningPubKeyHex ?? legacyAnchorSigningPubKeyHex(statusView, listingTxid, lotIndexes);
  const reconstructedInputs = cancelAnchorInputs(statusView, listingTxid, effectiveAnchorSigningPubKeyHex, lotIndexes);
  const chosen = lotIndexes.map((lotIndex, index) => {
    const lot = findLot(statusView, listingTxid, lotIndex);
    const reconstructed = reconstructedInputs[index];
    const inputLot = {
      ...lot,
      anchorOutpoint: { txid: reconstructed.txid, vout: reconstructed.index },
      anchorInput: {
        witnessUtxo: {
          scriptHex: bytesHex(reconstructed.witnessUtxo.script),
          amountSats: reconstructed.witnessUtxo.amount.toString(),
        },
        tapInternalKey: reconstructed.tapInternalKey,
      },
    };
    return { lot, input: psbtInputFromAnchor(listing, inputLot, false) };
  });
  const funding = normalizeFundingUtxo(fundingUtxo, "fundingUtxo");
  const market = statusView.config.market;
  const outputs = chosen.map(({ lot }, i) => ({
    role: "anchor-refund",
    lotIndex: lot.lotIndex,
    scriptHex: lot.anchorScriptHex,
    amountSats: ANCHOR_REFUND_SATS_PER_SHARE.toString(),
  }));
  const p2aIndex = outputs.length;
  outputs.push({
    role: "p2a",
    scriptHex: checkedProtocol(statusView).destinations.p2aScriptHex,
    amountSats: String(market.p2a_marker_sats ?? statusView.config.mint?.p2a_marker_sats ?? 240),
  });
  const changeIndex = outputs.length;
  outputs.push({ role: "change", scriptHex: funding.witnessUtxo.scriptHex, amountSats: "0" });
  const payloadOutputs = () => outputs.map((row) => ({ sats: Number(row.amountSats), scriptHex: row.scriptHex }));
  let payload = createCancelPayloadBrowser({
    listingTxid,
    lotIndexes: chosen.map((row) => row.lot.lotIndex),
    outputs: payloadOutputs(),
  });
  let carrier = payloadCarrier(payload.payloadHex, carrierSigningPubKeyHex);
  const carrierValue = MARKET_CARRIER_COMMIT_SATS;
  const inputs = [
    ...chosen.map((row) => row.input),
    {
      txid: "00".repeat(32),
      index: 0,
      witnessUtxo: { scriptHex: bytesHex(carrier.script), amountSats: carrierValue.toString() },
      tapInternalKey: carrier.tapInternalKey,
      tapMerkleRoot: carrier.tapMerkleRoot,
      tapLeafScript: carrier.tapLeafScript,
      estimatedWitnessBytes: (carrier.tapLeafScript?.[0]?.script?.length ?? 300) + 100,
    },
  ];
  const revealFundingPlan = planFunding({
    fundingUtxos: [],
    requiredInputs: inputs,
    outputs: outputs.slice(0, -1).map((row) => ({ scriptHex: row.scriptHex, amountSats: row.amountSats })),
    changeScriptHex: funding.witnessUtxo.scriptHex,
    feeRateSatVb,
    network: statusView.config.protocol.network,
  });
  const fee = BigInt(revealFundingPlan.feeSats);
  if (revealFundingPlan.changeSats === "0") outputs.splice(changeIndex, 1);
  else outputs[changeIndex].amountSats = revealFundingPlan.changeSats;
  payload = createCancelPayloadBrowser({
    listingTxid,
    lotIndexes: chosen.map((row) => row.lot.lotIndex),
    outputs: payloadOutputs(),
  });
  carrier = payloadCarrier(payload.payloadHex, carrierSigningPubKeyHex);
  inputs[chosen.length] = {
    ...inputs[chosen.length],
    witnessUtxo: { scriptHex: bytesHex(carrier.script), amountSats: carrierValue.toString() },
    tapInternalKey: carrier.tapInternalKey,
    tapMerkleRoot: carrier.tapMerkleRoot,
    tapLeafScript: carrier.tapLeafScript,
    estimatedWitnessBytes: (carrier.tapLeafScript?.[0]?.script?.length ?? 300) + 100,
  };
  const decoded = decodeZsatPayloadBrowser(hexBytes(payload.payloadHex));
  if (
    decoded.type !== "CANCEL" ||
    decoded.listingTxid !== listingTxid ||
    JSON.stringify(decoded.lotIndexes) !== JSON.stringify(chosen.map((row) => row.lot.lotIndex)) ||
    decoded.hbody !== payload.hbody
  ) {
    throw new Error("CANCEL payload decoder did not reproduce the selected intent");
  }
  const revealOutputs = outputs.map((row) => ({ scriptHex: row.scriptHex, amountSats: row.amountSats }));
  const assembled = assembleProofCarrier({
    operation: "CANCEL",
    payloadHex: payload.payloadHex,
    outputs: revealOutputs,
    fundingUtxos: [],
    revealInputs: chosen.map((row) => row.input),
    carrierFundingUtxo: funding,
    carrierSigningPubKeyHex,
    feeRateSatVb,
    statusView,
    carrierWitnessEstimate: (carrier.tapLeafScript?.[0]?.script?.length ?? 300) + 100,
  });
  if (BigInt(assembled.feeSats) !== fee) throw new Error("CANCEL reveal fee changed after payload assembly");
  return {
    ...assembled,
    operation: "CANCEL",
    payloadHex: payload.payloadHex,
    payload,
    decodedPayload: decoded,
    outputs,
    networkFeeSats: (fee + BigInt(assembled.commitFeeSats)).toString(),
    commitFeeSats: assembled.commitFeeSats,
  };
}

function legacyAnchorSigningPubKeyHex(statusView, listingTxid, lotIndexes) {
  const internalKeys = lotIndexes.map(
    (lotIndex) => findLot(statusView, listingTxid, lotIndex)?.anchorInput?.tapInternalKey,
  );
  const keyHex = internalKeys.map((key) =>
    typeof key === "string" ? key.toLowerCase() : key instanceof Uint8Array ? bytesHex(key) : "",
  );
  const firstKeyHex = keyHex[0];
  if (!/^[0-9a-f]{64}$/.test(firstKeyHex) || keyHex.some((key) => key !== firstKeyHex)) {
    throw new TypeError("anchorSigningPubKeyHex is required when legacy anchor inputs are unavailable");
  }
  return firstKeyHex;
}

/** Finalize one signed PSBT or a commit/reveal pair in order. */

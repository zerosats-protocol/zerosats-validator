import {
  BN254_SCALAR_MODULUS,
  MARKET_CARRIER_COMMIT_SATS,
  MARKET_DUST_THRESHOLD_SATS,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { SigHash, Transaction, p2tr } from "@scure/btc-signer";
import { sha256 } from "@noble/hashes/sha2.js";
import { isTick, lotAmountSats, tickDistance } from "../src/price-ticks.mjs";
import {
  bytesHex,
  createCancelPayloadBrowser,
  createDigestPayloadBrowser,
  createUnstakePayloadBrowser,
  createListingPayloadBrowser,
  createMultiListingBuyPayloadBrowser,
  createStakePayloadBrowser,
  decodeZsatPayloadBrowser,
  hexBytes,
} from "../src/market-payload-browser.mjs";
import { computeClaimPayloadHashBrowser, encodeClaimPayloadBrowser } from "../src/claim-payload-browser.mjs";
import { createMintPayloadV4Browser } from "../src/mint-payload-browser.mjs";
import { quoteMintPayment, unitPriceAtShare } from "../src/mint-pricing.mjs";
import {
  decodeGroth16Proof,
  encodeGroth16Proof,
  validateGroth16PublicInputs,
  verifyGroth16,
} from "../src/groth16-proof-binary.mjs";

import {
  feeSatsForVsize,
  feeSatsNumberForVsize,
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
} from "./shared.mjs";
import { buildAnchorPresignPsbt, estimatePsbtVsize } from "./psbt.mjs";
import { buildPlannedPsbt, commitChangeInput, planFunding } from "./funding.mjs";
import { draftSigningPlan } from "../src/describe-psbt-browser.mjs";
import { walletNetworkSetting } from "./wallet-network.mjs";
/**
 * The witness size of a payload carrier's script-path spend: its leaf script, control block, one push opcode per
 * 520-byte payload chunk and the signature. The one estimate for every proof-carrier transaction and its planners.
 */
export function carrierWitnessBytes(carrier, payloadHex) {
  return (
    carrier.leaves[0].script.length +
    carrier.leaves[0].controlBlock.length +
    // consensus-math-allow: computes tapscript push count from payload byte length.
    Math.ceil(fromHex(payloadHex, "payloadHex").length / 520) * 3 +
    75
  );
}

/** The reveal input spending a commit's carrier output (output 0). Shared by the builder and the fee estimate. */
function carrierRevealInput({ commitTxid, carrier, estimatedWitnessBytes }) {
  return {
    txid: commitTxid,
    index: 0,
    witnessUtxo: {
      scriptHex: bytesHex(carrier.script),
      amountSats: MARKET_CARRIER_COMMIT_SATS.toString(),
    },
    tapInternalKey: carrier.tapInternalKey,
    tapMerkleRoot: carrier.tapMerkleRoot,
    tapLeafScript: carrier.tapLeafScript,
    estimatedWitnessBytes,
  };
}

// Payload bytes of a wallet-funded proof carrier, for estimating a reveal before its proof exists. UNSTAKE and
// TRANSFER payloads have a fixed size; STAKE carries its node payout script, so its bound uses the longest allowed
// payout script (34 bytes), which overestimates a shorter script's reveal by at most three virtual bytes. Tests check
// each bound against payloads the builders produce.
export const PROOF_CARRIER_PAYLOAD_BYTE_BOUNDS = Object.freeze({ STAKE: 1_034, UNSTAKE: 153, TRANSFER: 943 });

/**
 * The reveal fee the builder will estimate for a single-UTXO (revealFromCommitChange) reveal, before the proof is
 * generated: the commit change input from fundingScriptHex, the carrier input, and the given proof-bound outputs.
 * Use it to size the proof-bound change so the reveal fee stays within the builder's REVEAL_FEE_EXCEEDS_ESTIMATE limit.
 */
export function estimateProofCarrierRevealFee({ operation, outputs, feeRateSatVb, fundingScriptHex, network }) {
  const payloadBytes = PROOF_CARRIER_PAYLOAD_BYTE_BOUNDS[operation];
  if (payloadBytes === undefined) throw new TypeError("operation must be STAKE, UNSTAKE or TRANSFER");
  if (!Array.isArray(outputs) || outputs.length === 0) throw new TypeError(`${operation} requires reveal outputs`);
  if (!Number.isSafeInteger(feeRateSatVb) || feeRateSatVb <= 0)
    throw new RangeError("feeRateSatVb must be a positive integer");
  const revealOutputs = outputs.map((row) => ({
    scriptHex: String(row.scriptHex).toLowerCase(),
    amountSats: String(row.amountSats ?? row.sats),
  }));
  // Placeholder amounts only keep the estimate's transaction balanced; the virtual size does not depend on them.
  const placeholderChangeSats = revealOutputs.reduce((sum, row) => sum + BigInt(row.amountSats), 0n).toString();
  const placeholderPayloadHex = "00".repeat(payloadBytes);
  const carrier = payloadCarrier(placeholderPayloadHex, TAPROOT_NUMS_KEY);
  // The same virtual size estimate the builder's reveal planner uses.
  const estimatedVsize = estimatePsbtVsize({
    inputs: [
      normalizeFundingUtxo(
        { txid: "00".repeat(32), index: 1, scriptHex: fundingScriptHex, amountSats: placeholderChangeSats },
        "fundingScriptHex",
      ),
      carrierRevealInput({
        commitTxid: "00".repeat(32),
        carrier,
        estimatedWitnessBytes: carrierWitnessBytes(carrier, placeholderPayloadHex),
      }),
    ],
    outputs: revealOutputs,
    network,
  });
  return { estimatedVsize, feeSats: feeSatsForVsize(feeRateSatVb, estimatedVsize).toString() };
}

/** Plan with a fixed-length P2TR output; the carrier payload changes its key, never its commit vsize. */
export function planProofCarrierCommit({ carrierFundingUtxo, feeRateSatVb, network }) {
  // The same rate rule as assembleProofCarrier, so a planned change is never one the builder then refuses.
  if (!Number.isSafeInteger(feeRateSatVb) || feeRateSatVb <= 0)
    throw new RangeError("feeRateSatVb must be a positive integer");
  const carrierFunding = normalizeFundingUtxo(carrierFundingUtxo, "carrierFundingUtxo");
  const commit = planFunding({
    fundingUtxos: [carrierFunding],
    outputs: [{ scriptHex: `5120${TAPROOT_NUMS_KEY}`, amountSats: MARKET_CARRIER_COMMIT_SATS.toString() }],
    changeScriptHex: carrierFunding.witnessUtxo.scriptHex,
    feeRateSatVb,
    network,
  });
  return {
    commitChangeSats: commit.changeSats,
    commitChangeScriptHex: carrierFunding.witnessUtxo.scriptHex,
    commitFeeSats: commit.feeSats,
    carrierSats: MARKET_CARRIER_COMMIT_SATS.toString(),
  };
}

export function assembleProofCarrier({
  operation,
  payloadHex,
  outputs,
  fundingUtxos,
  carrierFundingUtxo,
  carrierSigningPubKeyHex,
  feeRateSatVb,
  statusView,
  revealInputs = [],
  revealFromCommitChange = false,
  carrierWitnessEstimate,
}) {
  requireStatus(statusView);
  if (!Array.isArray(outputs) || !outputs.length)
    throw new TypeError(`${operation} requires the exact proof-bound outputs`);
  if (!Array.isArray(fundingUtxos) || !Array.isArray(revealInputs))
    throw new TypeError(`${operation} funding inputs must be arrays`);
  if (typeof revealFromCommitChange !== "boolean") {
    throw new TypeError(`${operation} revealFromCommitChange must be a boolean`);
  }
  if (revealFromCommitChange && fundingUtxos.length !== 0) {
    throw Object.assign(new TypeError(`${operation} commit change requires empty fundingUtxos`), {
      code: "COMMIT_CHANGE_WITH_FUNDING",
    });
  }
  if (!carrierFundingUtxo) throw new TypeError(`${operation} requires carrierFundingUtxo`);
  if (!Number.isSafeInteger(feeRateSatVb) || feeRateSatVb <= 0)
    throw new RangeError("feeRateSatVb must be a positive integer");
  const normalizedFunding = fundingUtxos.map((row, i) =>
    normalizeFundingUtxo(row, `${operation} fundingUtxos[${i}]`, operation),
  );
  const carrierFunding = normalizeFundingUtxo(carrierFundingUtxo, `${operation} carrierFundingUtxo`, operation);
  const carrier = payloadCarrier(payloadHex, carrierSigningPubKeyHex);
  const carrierValue = MARKET_CARRIER_COMMIT_SATS;
  const changeScript = carrierFunding.witnessUtxo.scriptHex;
  const commitPlan = planProofCarrierCommit({
    carrierFundingUtxo: carrierFunding,
    feeRateSatVb,
    network: statusView.config.protocol.network,
  });
  const commit = planFunding({
    fundingUtxos: [carrierFunding],
    outputs: [
      {
        scriptHex: bytesHex(carrier.script),
        amountSats: carrierValue.toString(),
      },
    ],
    changeScriptHex: changeScript,
    feeRateSatVb,
    network: statusView.config.protocol.network,
  });
  const commitTx = Transaction.fromPSBT(Uint8Array.from(globalThis.atob(commit.psbt), (char) => char.charCodeAt(0)));
  if (commit.changeSats !== commitPlan.commitChangeSats || commit.feeSats !== commitPlan.commitFeeSats) {
    throw new Error(`${operation} commit plan differs from its fixed-length carrier construction`);
  }
  const changeInput = revealFromCommitChange
    ? commitChangeInput(commit, commitTx, `${operation} commit`, operation)
    : null;
  if (revealFromCommitChange && !changeInput) {
    throw Object.assign(new RangeError(`${operation} commit has no spendable change for reveal`), {
      code: "COMMIT_CHANGE_UNAVAILABLE",
    });
  }
  const carrierInput = carrierRevealInput({
    commitTxid: commitTx.id,
    carrier,
    estimatedWitnessBytes: carrierWitnessEstimate ?? carrierWitnessBytes(carrier, payloadHex),
  });
  const completeRevealInputs = [
    ...revealInputs,
    ...normalizedFunding,
    ...(changeInput ? [changeInput] : []),
    carrierInput,
  ];
  const revealOutputs = outputs.map((row, i) => ({
    scriptHex: String(row.scriptHex).toLowerCase(),
    amountSats: String(row.amountSats ?? row.sats),
  }));
  const reveal = buildPlannedPsbt({
    inputs: completeRevealInputs,
    outputs: revealOutputs,
    feeRateSatVb,
    network: statusView.config.protocol.network,
  });
  const minimumFee = feeSatsForVsize(feeRateSatVb, reveal.estimatedVsize);
  if (BigInt(reveal.feeSats) < minimumFee)
    throw new RangeError(`${operation} exact proof-bound outputs leave insufficient network fee`);
  // With revealFromCommitChange the reveal spends the whole commit change, so proof-bound outputs that undercount
  // the change would burn the rest as fee. The fee may exceed the estimate by at most the estimate itself (or the dust
  // threshold, if larger). Wallet-funded reveals keep their previous behavior.
  const excessFee = BigInt(reveal.feeSats) - minimumFee;
  const allowedExcessFee = minimumFee > MARKET_DUST_THRESHOLD_SATS ? minimumFee : MARKET_DUST_THRESHOLD_SATS;
  if (revealFromCommitChange && excessFee > allowedExcessFee) {
    throw Object.assign(new RangeError(`${operation} reveal overpays ${excessFee} sats above estimated fee`), {
      code: "REVEAL_FEE_EXCEEDS_ESTIMATE",
    });
  }
  const decoded = ["VOUCHER_BUY", "STAKE", "UNSTAKE"].includes(operation)
    ? decodeZsatPayloadBrowser(hexBytes(payloadHex))
    : null;
  if (decoded && (decoded.type !== operation || decoded.hbody == null))
    throw new Error(`${operation} payload decoder did not reproduce the operation`);
  // payloadCarrier embeds the bytes in the tapscript leaf for native PSBT finalization.
  return {
    ...reveal,
    operation,
    payloadHex,
    payload: decoded,
    outputs: revealOutputs,
    commitPsbt: commit.psbt,
    revealPsbt: reveal.psbt,
    psbts: [commit.psbt, reveal.psbt],
    signingPlan: draftSigningPlan({ psbts: [commit.psbt, reveal.psbt] }, walletNetworkSetting()),
    commitVsize: commit.estimatedVsize,
    commitFeeSats: commit.feeSats,
    networkFeeSats: (BigInt(commit.feeSats) + BigInt(reveal.feeSats)).toString(),
  };
}

/** Assemble STAKE from public intent and a browser-generated proof. All output values
 * are supplied as part of the proof statement and are never silently changed here. */

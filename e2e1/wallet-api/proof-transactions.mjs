import { BN254_SCALAR_MODULUS } from "../../packages/zsat-core/src/params/consensus.mjs";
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
import { quoteMintPayment, unitPriceAtShare } from "../src/mint-pricing.mjs";
import { assertSingleKindRecipientNote, RECIPIENT_OUTPUT_INDEX } from "../src/transfer-recipient-policy.mjs";
import { poseidonHash } from "../../packages/zsat-core/src/rules/note-primitives.mjs";
import { computeNoteCommitment } from "../../packages/zsat-core/src/rules/note-commitment.mjs";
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
  evaluatePayoutScriptRole,
  minimumStakeAtomicForStatus,
} from "./shared.mjs";
import { buildPsbt, buildAnchorPresignPsbt, estimatePsbtVsize } from "./psbt.mjs";
import { createPrivateRelaySubmitDraft } from "./relay-draft.mjs";
import { assembleProofCarrier } from "./proof-carrier.mjs";
import { verifyNodeUnstake } from "../src/node-signature-verification.mjs";
import {
  assertPayloadHeaderRuleVersion,
  withPayloadHeaderRuleVersion,
  withAgreement,
  withStatusRuleVersion,
} from "./payload-rule-guard.mjs";
export function prepareStake({ stake, outputs }) {
  if (!stake || !Array.isArray(outputs) || !outputs.length)
    throw new TypeError("STAKE prepare requires public intent and the exact output vector");
  const payload = createStakePayloadBrowser({ ...stake, outputs });
  return {
    operation: "STAKE_PREPARE",
    payload,
    payloadHex: payload.payloadHex,
    hbody: payload.hbody,
    noteRoot: String(stake.noteRoot),
    stakeAtomic: String(stake.stakeAtomic),
    outputs,
  };
}
// Header rule version from statusView.ruleVersion (payload-rule-guard.mjs).
export async function buildStake(args) {
  return withStatusRuleVersion(args?.statusView, "STAKE", () => buildStakeUnchecked(args));
}

async function buildStakeUnchecked({
  stake,
  stakeProof,
  outputs,
  fundingUtxos,
  revealFromCommitChange = false,
  carrierFundingUtxo,
  carrierSigningPubKeyHex,
  feeRateSatVb,
  statusView,
}) {
  // W4: the key is only used after the whole status view, keys included, matched the protocol.
  checkedProtocol(statusView);
  const key =
    statusView?.proofKeys?.stake ?? statusView?.config?.proof_keys?.stake ?? statusView?.config?.stake_verification_key;
  if (!key) throw new TypeError("statusView trusted STAKE verification key is required");
  if (!(stakeProof?.proof instanceof Uint8Array))
    throw new TypeError("STAKE formal proof input must be fixed-width binary");
  if (!stake || !stakeProof?.proof || !Array.isArray(stakeProof.publicSignals))
    throw new TypeError("STAKE requires public intent and a locally generated proof result");
  const payoutRole = evaluatePayoutScriptRole({ statusView, scriptHex: stake.nodePayoutScriptHex, role: "stake" });
  if (!payoutRole.ok) throw Object.assign(new Error(payoutRole.reason), { code: payoutRole.code });
  const payload = createStakePayloadBrowser({ ...stake, stakeProof, outputs });
  const decoded = decodeZsatPayloadBrowser(hexBytes(payload.payloadHex));
  if (
    decoded.type !== "STAKE" ||
    decoded.hbody !== payload.hbody ||
    String(decoded.stakeAtomic) !== String(stake.stakeAtomic)
  )
    throw new Error("STAKE decoder did not reproduce the supplied intent");
  const minimumStake = minimumStakeAtomicForStatus(statusView);
  if (BigInt(stake.stakeAtomic) < minimumStake)
    throw new RangeError("STAKE amount is below NODE_STAKE_MIN in statusView");
  const p2aScript = checkedProtocol(statusView).destinations.p2aScriptHex;
  const p2aAmount = String(statusView.config.market.p2a_marker_sats ?? statusView.config.mint?.p2a_marker_sats ?? 240);
  if (
    !outputs.length ||
    String(outputs[0].scriptHex).toLowerCase() !== p2aScript.toLowerCase() ||
    String(outputs[0].amountSats ?? outputs[0].sats) !== p2aAmount
  ) {
    throw new Error("STAKE outputs must begin with the status-derived P2A marker");
  }
  const signals = stakeProof.publicSignals.map(String);
  const field = BN254_SCALAR_MODULUS;
  if (
    signals.length !== 12 ||
    BigInt(signals[4]) !== BigInt(payload.hbody) ** 2n % field ||
    BigInt(signals[5]) !== BigInt(stake.noteRoot) ||
    BigInt(signals[6]) !== 0n ||
    BigInt(signals[7]) !== BigInt(stake.stakeAtomic) ||
    BigInt(signals[8]) !== 0n ||
    BigInt(signals[9]) !== 1n ||
    BigInt(signals[10]) !== BigInt(stake.stakeAtomic) ||
    BigInt(signals[11]) !== BigInt(payload.hbody) ||
    !(stakeProof.proof instanceof Uint8Array) ||
    !(await verifyGroth16(key, signals, decodeGroth16Proof(stakeProof.proof)))
  )
    throw new Error("STAKE proof is invalid or does not bind the encoded statement");
  return assembleProofCarrier({
    operation: "STAKE",
    payloadHex: payload.payloadHex,
    outputs,
    fundingUtxos,
    revealFromCommitChange,
    carrierFundingUtxo,
    carrierSigningPubKeyHex,
    feeRateSatVb,
    statusView,
  });
}

/** Assemble a node DIGEST transaction from its signed state checkpoint. */
export function buildDigest({
  stakeTxid,
  height,
  stateRoot,
  sig,
  apiUrl = undefined,
  running_version = 1,
  signal = {},
  outputs,
  fundingUtxos,
  carrierFundingUtxo,
  carrierSigningPubKeyHex,
  feeRateSatVb,
  statusView,
}) {
  const selectedApiUrl = apiUrl ?? statusView?.publicApiUrl ?? "";
  const payload = createDigestPayloadBrowser({
    stakeTxid,
    height,
    stateRoot,
    sig,
    digestVersion: 4,
    apiUrl: selectedApiUrl,
    running_version,
    signal,
    outputs,
  });
  const decoded = decodeZsatPayloadBrowser(hexBytes(payload.payloadHex));
  if (
    decoded.type !== "DIGEST" ||
    decoded.digestVersion !== 4 ||
    decoded.apiUrl !== selectedApiUrl ||
    decoded.hbody !== payload.hbody ||
    decoded.stakeTxid !== stakeTxid.toLowerCase() ||
    decoded.height !== height ||
    decoded.running_version !== running_version ||
    decoded.signal.V !== payload.signal.V ||
    decoded.signal.H !== payload.signal.H ||
    decoded.signal.rule_hash !== payload.signal.rule_hash ||
    decoded.state_root !== stateRoot.toLowerCase()
  ) {
    throw new Error("DIGEST decoder did not reproduce the signed checkpoint");
  }
  return assembleProofCarrier({
    operation: "DIGEST",
    payloadHex: payload.payloadHex,
    outputs,
    fundingUtxos,
    carrierFundingUtxo,
    carrierSigningPubKeyHex,
    feeRateSatVb,
    statusView,
  });
}

/** Assemble a node UNSTAKE request, binding the stake id and transaction outputs. */
// Header rule version from statusView.ruleVersion (payload-rule-guard.mjs).
export function buildUnstake(args) {
  return withStatusRuleVersion(args?.statusView, "UNSTAKE", () => buildUnstakeUnchecked(args));
}

function buildUnstakeUnchecked({
  stakeTxid,
  sig,
  outputs,
  fundingUtxos,
  revealFromCommitChange = false,
  carrierFundingUtxo,
  carrierSigningPubKeyHex,
  feeRateSatVb,
  statusView,
}) {
  const payload = createUnstakePayloadBrowser({ stakeTxid, sig, outputs });
  const stakes = statusView?.nodes?.stakes ?? [];
  const stakeTxidLower = String(stakeTxid).toLowerCase();
  const stake =
    stakes instanceof Map
      ? (stakes.get(stakeTxidLower) ??
        [...stakes.values()].find(
          (candidate) => String(candidate.stakeTxid ?? candidate.txid).toLowerCase() === stakeTxidLower,
        ))
      : stakes.find((candidate) => String(candidate.stakeTxid ?? candidate.txid).toLowerCase() === stakeTxidLower);
  if (!verifyNodeUnstake(stakeTxid, sig, stake?.nodeSignPk)) {
    const error = new Error("UNSTAKE node signature is invalid");
    error.code = "NODE_UNSTAKE_SIGNATURE_INVALID";
    throw error;
  }
  const decoded = decodeZsatPayloadBrowser(hexBytes(payload.payloadHex));
  if (
    decoded.type !== "UNSTAKE" ||
    decoded.stakeTxid !== stakeTxid.toLowerCase() ||
    decoded.sig !== sig.toLowerCase() ||
    decoded.hbody !== payload.hbody
  ) {
    throw new Error("UNSTAKE decoder did not reproduce the signed stake request");
  }
  return assembleProofCarrier({
    operation: "UNSTAKE",
    payloadHex: payload.payloadHex,
    outputs,
    fundingUtxos,
    revealFromCommitChange,
    carrierFundingUtxo,
    carrierSigningPubKeyHex,
    feeRateSatVb,
    statusView,
  });
}

/** Build a proof-backed private TRANSFER. The prover's public payload and exact output
 * vector are revalidated before any PSBT is returned. */
export function prepareTransfer({ proofResult, outputs }) {
  if (!proofResult?.payloadHex || !Array.isArray(outputs))
    throw new TypeError("TRANSFER prepare requires the local proof result and exact output vector");
  const raw = fromHex(proofResult.payloadHex, "TRANSFER proof payload");
  let statement;
  try {
    statement = decodeZsatPayloadBrowser(raw);
  } catch {
    throw new TypeError("TRANSFER proof result payload is malformed or noncanonical");
  }
  if (
    !Array.isArray(proofResult.outputs) ||
    JSON.stringify(outputs) !== JSON.stringify(proofResult.outputs) ||
    transferHbody(outputs, statement.envelopeHex, statement.ciphertextsHex, statement.relayNodePayoutScriptHex) !==
      String(statement.hbody)
  ) {
    throw new Error("TRANSFER prepare output vector does not match the proof-bound hbody");
  }
  return {
    operation: "TRANSFER_PREPARE",
    statement,
    outputs,
    hbody: String(statement.hbody),
    root: String(statement.root),
  };
}

async function assertNoteMatchesCommitment(note, commitment) {
  if (!note || typeof note !== "object") throw new TypeError("TRANSFER recipient note is missing");
  let recomputed;
  try {
    recomputed = await computeNoteCommitment(
      { assetId: "0", value: note.valueAtomic, credits: note.credits, rho: note.rho, s: note.s },
      note.ownerPk,
      poseidonHash,
    );
  } catch {
    throw new TypeError("TRANSFER recipient note fields are malformed");
  }
  if (recomputed !== String(commitment))
    throw new Error("TRANSFER recipient note does not match the proof's first output commitment");
}

// Header rule version from statusView; TRANSFER is refused in the quiet period or off CURRENT (payload-rule-guard.mjs).
export async function buildTransfer(args) {
  return withStatusRuleVersion(withAgreement(args), "TRANSFER", () => buildTransferUnchecked(args));
}

async function buildTransferUnchecked({
  proofResult,
  outputs,
  fundingUtxos,
  revealFromCommitChange = false,
  carrierFundingUtxo,
  carrierSigningPubKeyHex,
  feeRateSatVb,
  statusView,
  recipientCredits = null,
  relayQuote = null,
  feeMode,
  nowMs,
}) {
  requireStatus(statusView);
  if (!proofResult?.payloadHex) throw new TypeError("TRANSFER requires a locally generated proof result");
  const recipientOutputIndex = proofResult.recipientOutputIndex ?? null;
  if (recipientOutputIndex !== null && recipientOutputIndex !== RECIPIENT_OUTPUT_INDEX)
    throw new TypeError("TRANSFER recipient output index is not the recipient slot");
  const sendsToRecipient = recipientOutputIndex !== null || recipientCredits !== null;
  if (recipientCredits !== null) {
    if (
      !Number.isSafeInteger(recipientCredits) ||
      !Array.isArray(proofResult.creditsOut) ||
      String(proofResult.creditsOut[0]) !== String(recipientCredits)
    ) {
      throw new Error("TRANSFER recipientCredits must match the browser-generated first output note");
    }
    const totalIn = (proofResult.creditsIn ?? []).reduce((sum, value) => sum + BigInt(value), 0n);
    const totalOut = (proofResult.creditsOut ?? []).reduce((sum, value) => sum + BigInt(value), 0n);
    if (totalIn !== totalOut + BigInt(proofResult.creditsSpent ?? 0))
      throw new Error("TRANSFER credits are not conserved across proof outputs");
  }
  // The proof result was encoded before this build: give it the header rule version of this build (Fable review
  // round 2, N1). The header is outside hbody and the proof statement.
  let payloadHex;
  try {
    payloadHex = withPayloadHeaderRuleVersion(proofResult.payloadHex, statusView?.ruleVersion);
  } catch {
    throw new TypeError("TRANSFER proof result payload is malformed or noncanonical");
  }
  assertPayloadHeaderRuleVersion(payloadHex, statusView.ruleVersion, "TRANSFER");
  const raw = fromHex(payloadHex, "TRANSFER proof payload");
  let statement;
  try {
    statement = decodeZsatPayloadBrowser(raw);
  } catch {
    throw new TypeError("TRANSFER proof result payload is malformed or noncanonical");
  }
  checkedProtocol(statusView);
  const derivedSignals = [
    ...(statement.nullifiers ?? []),
    ...(statement.outputCommitments ?? []),
    (BigInt(statement.hbody) ** 2n % BN254_SCALAR_MODULUS).toString(),
    String(statement.root),
    "0",
    "0",
    String(statement.creditsSpent),
    "0",
    "0",
    String(statement.hbody),
  ];
  const signals = (proofResult.publicSignals ?? derivedSignals).map(String);
  const field = BN254_SCALAR_MODULUS;
  if (
    !Array.isArray(statement.ciphertextsHex) ||
    statement.ciphertextsHex.length !== 2 ||
    statement.ciphertextsHex.some((hex) => fromHex(hex, "TRANSFER ciphertext").length !== 176) ||
    statement.nullifiers?.length !== 2 ||
    statement.outputCommitments?.length !== 2 ||
    (proofResult.publicSignals && JSON.stringify(derivedSignals.map(String)) !== JSON.stringify(signals)) ||
    transferHbody(outputs, statement.envelopeHex, statement.ciphertextsHex, statement.relayNodePayoutScriptHex) !==
      String(statement.hbody)
  ) {
    throw new Error("TRANSFER payload hbody, ciphertext, or public-signal encoding is inconsistent");
  }
  const key =
    statusView?.proofKeys?.transfer ??
    statusView?.config?.proof_keys?.transfer ??
    statusView?.config?.transfer_verification_key;
  if (!key) throw new TypeError("statusView trusted TRANSFER verification key is required");
  if (
    statement.type !== "TRANSFER" ||
    statement.version !== 1 ||
    signals.length !== 12 ||
    String(statement.hbody) !== String(proofResult.hbody) ||
    BigInt(signals[4]) !== BigInt(statement.hbody) ** 2n % field ||
    BigInt(signals[5]) !== BigInt(statement.root) ||
    BigInt(signals[6]) !== 0n ||
    BigInt(signals[7]) !== 0n ||
    BigInt(signals[8]) !== BigInt(statement.creditsSpent) ||
    BigInt(signals[9]) !== 0n ||
    BigInt(signals[10]) !== 0n ||
    BigInt(signals[11]) !== BigInt(statement.hbody) ||
    !(await verifyGroth16(key, signals, decodeGroth16Proof(statement.proof)))
  ) {
    throw new Error("TRANSFER proof is invalid or does not bind its public statement");
  }
  if (sendsToRecipient) {
    // The rule is checked on the recipient note's own fields, bound to the proof's first output commitment.
    const recipientNote = proofResult.outputNotes?.[RECIPIENT_OUTPUT_INDEX];
    await assertNoteMatchesCommitment(recipientNote, statement.outputCommitments[RECIPIENT_OUTPUT_INDEX]);
    assertSingleKindRecipientNote(recipientNote.valueAtomic, recipientNote.credits);
  }
  if (
    !Array.isArray(outputs) ||
    !Array.isArray(proofResult.outputs) ||
    JSON.stringify(outputs) !== JSON.stringify(proofResult.outputs)
  ) {
    throw new Error("TRANSFER outputs differ from the outputs used by the local proof");
  }
  const p2aScript = checkedProtocol(statusView).destinations.p2aScriptHex;
  const p2aAmount = String(
    statusView.config.transfer?.anchor_sats ??
      statusView.config.market.p2a_marker_sats ??
      statusView.config.mint?.p2a_marker_sats ??
      240,
  );
  if (
    !outputs.length ||
    String(outputs[0].scriptHex).toLowerCase() !== p2aScript.toLowerCase() ||
    String(outputs[0].sats ?? outputs[0].amountSats) !== p2aAmount
  ) {
    throw new Error("TRANSFER outputs must begin with the status-derived P2A marker");
  }
  if (relayQuote) {
    if (fundingUtxos?.length || carrierFundingUtxo || revealFromCommitChange) {
      throw new TypeError("node-funded TRANSFER drafts must not include wallet BTC inputs");
    }
    const relayDraft = createPrivateRelaySubmitDraft({
      quote: relayQuote,
      payload: statement,
      payloadHex,
      outputs,
      creditsSpent: statement.creditsSpent,
      commitVsize: relayQuote.commit?.vsize,
      revealVsize: relayQuote.reveal?.vsize,
      nowMs,
    });
    return {
      ...relayDraft,
      // The exact /relay/submit body; the other fields describe the TRANSFER for the confirmation screen.
      relayDraft,
      operation: "TRANSFER_RELAY_DRAFT",
      // The node funds and signs every input of a relayed transaction; the wallet signs nothing.
      signingPlan: [],
      networkFeeSats: (BigInt(relayQuote.commit.feeSats) + BigInt(relayQuote.reveal.feeSats)).toString(),
      requiredVouchers: relayQuote.requiredVouchers,
      downgraded: false,
    };
  }
  if (BigInt(statement.creditsSpent) > 0n) {
    throw new TypeError("voucher-funded full-private TRANSFER requires a node relay quote");
  }
  if (!relayQuote && feeMode !== "self") {
    const error = new TypeError("semi-private TRANSFER requires explicit feeMode: self");
    error.code = "SELF_FEE_MODE_REQUIRED";
    throw error;
  }
  return assembleProofCarrier({
    operation: "TRANSFER",
    payloadHex,
    outputs,
    fundingUtxos,
    revealFromCommitChange,
    carrierFundingUtxo,
    carrierSigningPubKeyHex,
    feeRateSatVb,
    statusView,
  });
}

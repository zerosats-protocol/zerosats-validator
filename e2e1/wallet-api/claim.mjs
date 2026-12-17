import {
  BN254_SCALAR_MODULUS,
  MAX_CLAIM_OWNERS,
  MARKET_CARRIER_COMMIT_SATS,
  MARKET_DUST_THRESHOLD_SATS,
  MINT_REFERRAL_MODES,
  getMintStartHeight,
  mintEconomicsFor,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { isMintClosedAtHeight } from "../../packages/zsat-core/src/rules/mint-height.mjs";
import { assertMintStarted } from "../../packages/zsat-core/src/rules/mint-claim.mjs";
import { protocolScriptSet } from "../../packages/zsat-core/src/rules/protocol-destinations.mjs";
import { bytesHex } from "../src/market-payload-browser.mjs";
import { computeClaimPayloadHashBrowser, encodeClaimPayloadBrowser } from "../src/claim-payload-browser.mjs";
import { decodeZsatPayloadBrowser } from "../src/market-payload-browser.mjs";
import { decodeGroth16Proof, validateGroth16PublicInputs, verifyGroth16 } from "../src/groth16-proof-binary.mjs";

import {
  requireStatus,
  payloadCarrier,
  claimConfig,
  normalizeFundingUtxo,
  statusViewReferrer,
  checkedProtocol,
  evaluatePayoutScriptRole,
  statusViewHeight,
} from "./shared.mjs";
import { assertIssuedBuyerKeyIndex, consumeIssuedBuyerKeyIndex } from "../src/buyer-index-wallet.mjs";
import { isAllowedPayoutScriptHex } from "../../packages/zsat-core/src/encoding/script-validation.mjs";
import { deriveClaimNote } from "../../packages/zsat-core/src/rules/claim-verifier.mjs";
import { referrerPayoutSeq } from "../../packages/zsat-core/src/rules/referrer-payout-seq.mjs";
import { claimOwnerSignalsMatch } from "../../packages/zsat-core/src/rules/claim-owner-signals.mjs";
import { buildClaimCarrierTransactions } from "./claim-transactions.mjs";
import { changeSignerFields, isSegwitScript } from "./funding.mjs";
import { Transaction } from "@scure/btc-signer";
import { draftSigningPlan } from "../src/describe-psbt-browser.mjs";
import { walletNetworkSetting } from "./wallet-network.mjs";
import { withStatusRuleVersion } from "./payload-rule-guard.mjs";
function validateClaimIntent({
  recordIds,
  recipient,
  carrierFundingUtxo,
  carrierSigningPubKeyHex,
  feeRateSatVb,
  statusView,
  referrerPayoutScriptHex,
  confirmedPayoutSeq,
  registrationOwnerId,
}) {
  if (registrationOwnerId !== null && Array.isArray(recordIds) && recordIds.length > 0)
    throw new TypeError("registrationOwnerId cannot be combined with CLAIM record IDs");
  const config = claimConfig(statusView);
  const protocol = checkedProtocol(statusView);
  const market = requireStatus(statusView);
  if (
    !Array.isArray(recordIds) ||
    (recordIds.length < 1 && registrationOwnerId === null) ||
    recordIds.length > 50 ||
    new Set(recordIds.map(String)).size !== recordIds.length
  )
    throw new RangeError("CLAIM must select 1 to 50 unique record IDs");
  const registrationOnly = recordIds.length === 0 && registrationOwnerId !== null;
  if (!registrationOnly && (!recipient || recipient.buyerKeyIndex === undefined))
    throw new TypeError("CLAIM recipient needs ownerPk and buyerKeyIndex");
  const buyerKeyIndex = registrationOnly ? "0" : assertIssuedBuyerKeyIndex(recipient.buyerKeyIndex);
  let recipientPk;
  try {
    recipientPk = registrationOnly ? 0n : BigInt(recipient.ownerPk);
  } catch {
    throw new TypeError("recipient.ownerPk must be a canonical field element");
  }
  if (recipientPk < 0n || recipientPk >= BN254_SCALAR_MODULUS)
    throw new RangeError("recipient.ownerPk must be a canonical field element");
  if (!carrierFundingUtxo) throw new TypeError("CLAIM requires a carrier funding UTXO");
  if (!Number.isSafeInteger(feeRateSatVb) || feeRateSatVb <= 0)
    throw new RangeError("feeRateSatVb must be a positive integer");
  const height = statusViewHeight(statusView, "check the mint close height");
  const closeHeight = statusView.mint?.closeHeight ?? statusView.mint?.endHeight;
  // "btc-10pct": a referrer registers its payout script during the MINT, from the mint start, once it has minted
  // (M-7), and never a protocol script; consensus refuses the CLAIM otherwise. Records still wait for the close.
  const btcReferral = mintEconomicsFor(config).mode === MINT_REFERRAL_MODES.BTC_10PCT;
  if (btcReferral && registrationOnly) {
    assertMintStarted(height + 1, getMintStartHeight(config.protocol.network));
  } else if (!isMintClosedAtHeight(height, closeHeight))
    throw new Error("CLAIM is not available before the mint close height");
  const entitlementRows = statusView.mint?.entitlements ?? statusView.entitlements;
  if (!Array.isArray(entitlementRows)) throw new TypeError("statusView.mint.entitlements is required");
  const rows = recordIds.map((recordId) => {
    const row = entitlementRows.find((item) => String(item.recordId ?? item.id) === String(recordId));
    if (!row || row.claimed === true) throw new Error("CLAIM entitlement is missing or already claimed");
    return {
      recordId: String(recordId),
      ownerId: String(row.ownerId),
      valueAtomic: String(row.valueAtomic),
      credits: Number(row.credits),
    };
  });
  const owners =
    registrationOwnerId === null ? [...new Set(rows.map((row) => row.ownerId))] : [String(registrationOwnerId)];
  if (owners.length > MAX_CLAIM_OWNERS)
    throw new RangeError(`CLAIM may contain at most ${MAX_CLAIM_OWNERS} distinct owners`);
  if (referrerPayoutScriptHex !== undefined) {
    if (!isAllowedPayoutScriptHex(String(referrerPayoutScriptHex)))
      throw new TypeError("referrerPayoutScriptHex must be a standard Bitcoin script");
    if (owners.length !== 1) throw new RangeError("a referral payout script needs records of exactly one owner");
    // "btc-10pct": consensus refuses a new or changed script of an unqualified owner, or a protocol script, whether
    // the CLAIM only registers or also claims records (review 23 low).
    if (btcReferral) assertBtcPayoutRegistrationAllowed(statusView, config, owners[0], referrerPayoutScriptHex);
    assertPayoutChangeAllowed(statusView, owners[0], String(referrerPayoutScriptHex).toLowerCase());
    assertPayoutSeqConfirmed(statusView, owners[0], confirmedPayoutSeq);
  }
  const valueAtomic = rows.reduce((sum, row) => sum + BigInt(row.valueAtomic), 0n).toString();
  const credits = rows.reduce((sum, row) => sum + row.credits, 0);
  if (!Number.isSafeInteger(credits) || credits < 0) throw new RangeError("CLAIM aggregate credits are invalid");
  return {
    config,
    market,
    protocol,
    registrationOnly,
    buyerKeyIndex,
    recipientPk: recipientPk.toString(),
    carrierFundingUtxo,
    carrierSigningPubKeyHex,
    feeRateSatVb,
    rows,
    owners,
    valueAtomic,
    credits,
    referrerPayoutScriptHex,
    payoutSeq:
      referrerPayoutScriptHex === undefined
        ? null
        : referrerPayoutSeq(statusViewReferrer(statusView, owners[0])).toString(),
  };
}

// The payoutSeq a payout CLAIM binds into its proof must be the one three nodes agree on (readAgreedReferrerPayoutSeq):
// a CLAIM built from one wrong node's view is invalid on chain and costs the user its fee.
function assertPayoutSeqConfirmed(statusView, ownerId, confirmedPayoutSeq) {
  if (confirmedPayoutSeq === undefined || confirmedPayoutSeq === null) {
    throw Object.assign(new Error("confirm the referrer payoutSeq with readAgreedReferrerPayoutSeq first"), {
      code: "REFERRER_PAYOUT_SEQ_UNCONFIRMED",
    });
  }
  const viewPayoutSeq = referrerPayoutSeq(statusViewReferrer(statusView, ownerId)).toString();
  if (String(confirmedPayoutSeq) !== viewPayoutSeq) {
    throw Object.assign(new Error("the status view's payoutSeq differs from the one three nodes agree on"), {
      code: "REFERRER_PAYOUT_SEQ_MISMATCH",
    });
  }
}

function assertBtcPayoutRegistrationAllowed(statusView, config, ownerId, scriptHex) {
  const script = String(scriptHex).toLowerCase();
  const referrer = statusViewReferrer(statusView, ownerId);
  if (referrer?.payoutScriptHex === script) return;
  if (!referrer?.eligible) {
    throw Object.assign(new Error("mint at least one share before registering a referral payout script"), {
      code: "REFERRER_NOT_QUALIFIED",
    });
  }
  if (protocolScriptSet(config.protocol.network).has(script)) {
    throw new Error("a protocol script cannot be registered as a referral payout script");
  }
}

// R3: refuse locally what consensus would refuse, so the user is told before paying fees. The CLAIM confirms at
// the earliest in the block after statusView.height.
function assertPayoutChangeAllowed(statusView, ownerId, scriptHex) {
  const result = evaluatePayoutScriptRole({ statusView, scriptHex, role: "referrer", ownerId });
  if (!result.ok) throw Object.assign(new Error(result.reason), { code: result.code });
}

function makeClaimStatement({ rows, owners, recipientPk, buyerKeyIndex, referrerPayoutScriptHex, payoutSeq }) {
  return {
    type: "CLAIM",
    version: 3,
    records: rows.map((row) => ({ recordId: row.recordId })),
    ticket: { ownerPk: recipientPk, buyerKeyIndex },
    fees: { feeSats: 0, feeOutputIndex: 1 },
    ...(referrerPayoutScriptHex === undefined
      ? {}
      : {
          referrerPayoutScriptHex: String(referrerPayoutScriptHex).toLowerCase(),
          payoutSeq,
        }),
    proofs: owners.map((ownerId) => ({ ownerId, proof: { proof: new Uint8Array(256) } })),
  };
}

function estimateClaimPayload({ payload, validated }) {
  const funding = normalizeFundingUtxo(validated.carrierFundingUtxo, "carrierFundingUtxo");
  const carrierValueSats = MARKET_CARRIER_COMMIT_SATS.toString();
  const p2aScriptHex = validated.protocol.destinations.p2aScriptHex;
  const p2aValueSats = String(validated.market.p2a_marker_sats ?? validated.config.mint.p2a_marker_sats ?? 240);
  let payloadBytes;
  let carrier;
  let transactionEstimate;
  for (let attempt = 0; attempt < 3; attempt++) {
    payloadBytes = encodeClaimPayloadBrowser(payload);
    carrier = payloadCarrier(bytesHex(payloadBytes), validated.carrierSigningPubKeyHex);
    transactionEstimate = buildClaimCarrierTransactions({
      carrier,
      funding,
      carrierValueSats,
      p2aScriptHex,
      p2aValueSats,
      feeRateSatVb: validated.feeRateSatVb,
      dustThresholdSats: MARKET_DUST_THRESHOLD_SATS,
      includePsbt: false,
    });
    const estimatedFeeSats = Number(transactionEstimate.revealFeeSats);
    if (!Number.isSafeInteger(estimatedFeeSats)) throw new RangeError("CLAIM estimated fee exceeds safe integer range");
    if (payload.fees.feeSats === estimatedFeeSats) break;
    payload.fees.feeSats = estimatedFeeSats;
  }
  if (payload.fees.feeSats !== Number(transactionEstimate.revealFeeSats))
    throw new Error("CLAIM fee estimate did not converge with the serialized payload size");
  payloadBytes = encodeClaimPayloadBrowser(payload);
  carrier = payloadCarrier(bytesHex(payloadBytes), validated.carrierSigningPubKeyHex);
  transactionEstimate = buildClaimCarrierTransactions({
    carrier,
    funding,
    carrierValueSats,
    p2aScriptHex,
    p2aValueSats,
    feeRateSatVb: validated.feeRateSatVb,
    dustThresholdSats: MARKET_DUST_THRESHOLD_SATS,
    includePsbt: false,
  });
  return { funding, carrierValueSats, p2aScriptHex, p2aValueSats, payloadBytes, carrier, transactionEstimate };
}

async function prepareClaimInternal(args) {
  const validated = validateClaimIntent({ ...args, registrationOwnerId: args.registrationOwnerId ?? null });
  const payload = makeClaimStatement({
    rows: validated.rows,
    owners: validated.owners,
    recipientPk: validated.recipientPk,
    buyerKeyIndex: validated.buyerKeyIndex,
    referrerPayoutScriptHex: validated.referrerPayoutScriptHex,
    payoutSeq: validated.payoutSeq,
  });
  const estimated = estimateClaimPayload({ payload, validated });
  return {
    ...validated,
    payload,
    claimPayloadHash: computeClaimPayloadHashBrowser(payload, { network: validated.config.protocol?.network }),
    estimatedPayloadBytes: estimated.payloadBytes.length,
    estimatedVsize: estimated.transactionEstimate.revealVsize,
    estimatedFeeSats: estimated.transactionEstimate.revealFeeSats,
    estimatedCommitFeeSats: estimated.transactionEstimate.commitFeeSats,
    estimated,
  };
}

export async function prepareClaim(args) {
  const prepared = await prepareClaimInternal(args);
  return {
    operation: "CLAIM",
    // Values fixed by the selected records; nothing here depends on the reveal txid.
    owners: prepared.owners,
    valueAtomic: prepared.valueAtomic,
    credits: prepared.credits,
    claimPayloadHash: prepared.claimPayloadHash,
    estimatedPayloadBytes: prepared.estimatedPayloadBytes,
    estimatedVsize: prepared.estimatedVsize,
    estimatedFeeSats: prepared.estimatedFeeSats,
    estimatedCommitFeeSats: prepared.estimatedCommitFeeSats,
  };
}
// Header rule version from statusView.ruleVersion (payload-rule-guard.mjs).
export async function buildClaim(args) {
  return withStatusRuleVersion(args?.statusView, "CLAIM", () => buildClaimUnchecked(args), {
    openInPhaseOne: args?.recordIds?.length === 0,
  });
}

async function buildClaimUnchecked(args) {
  const prepared = await prepareClaimInternal(args);
  if (args.recordIds.length > 0) consumeIssuedBuyerKeyIndex(args.recipient.buyerKeyIndex);
  const proofResults = args.proofResults;
  if (!Array.isArray(proofResults))
    throw new TypeError("CLAIM proofResults must contain locally generated owner proofs");
  const byOwner = new Map(proofResults.map((row) => [String(row.ownerId), row.proof]));
  if (byOwner.size !== prepared.owners.length || prepared.owners.some((owner) => !byOwner.has(owner)))
    throw new Error("CLAIM requires exactly one proof result per selected owner");
  const verificationKey =
    args.statusView.proofKeys?.claimOwner ??
    args.statusView.config.claim_owner_verification_key ??
    args.statusView.config.proof_keys?.claim_owner;
  if (!verificationKey)
    throw new TypeError("statusView trusted CLAIM verification key is required to validate proof results");
  const proofs = [];
  for (const ownerId of prepared.owners) {
    const item = proofResults.find((row) => String(row.ownerId) === ownerId),
      proofPackage = byOwner.get(ownerId);
    const signals = proofPackage?.publicSignals?.map(String);
    if (Array.isArray(signals)) validateGroth16PublicInputs(signals);
    if (
      !proofPackage?.proof ||
      !claimOwnerSignalsMatch(signals, { ownerId, claimPayloadHash: prepared.claimPayloadHash })
    )
      throw new Error(`CLAIM proof does not bind owner ${ownerId} to the constructed statement`);
    if (
      !(proofPackage.proof instanceof Uint8Array) ||
      !(await verifyGroth16(verificationKey, signals, decodeGroth16Proof(proofPackage.proof)))
    )
      throw new Error(`CLAIM owner proof is invalid for ${ownerId}`);
    proofs.push({ ownerId, proof: proofPackage });
  }
  const payload = { ...prepared.payload, proofs };
  const actualEstimate = estimateClaimPayload({ payload, validated: prepared });
  const network = prepared.config.protocol?.network;
  const claimPayloadHash = computeClaimPayloadHashBrowser(payload, { network });
  if (claimPayloadHash !== prepared.claimPayloadHash)
    throw new Error("CLAIM proof statement changed after inserting owner proofs");
  const payloadBytes = actualEstimate.payloadBytes;
  const decoded = decodeZsatPayloadBrowser(payloadBytes);
  if (computeClaimPayloadHashBrowser(decoded, { network }) !== claimPayloadHash)
    throw new Error("CLAIM decoder did not reproduce the owner proof statement");
  const carrier = actualEstimate.carrier;
  const transactions = buildClaimCarrierTransactions({
    carrier,
    funding: actualEstimate.funding,
    carrierValueSats: actualEstimate.carrierValueSats,
    p2aScriptHex: actualEstimate.p2aScriptHex,
    p2aValueSats: actualEstimate.p2aValueSats,
    feeRateSatVb: prepared.feeRateSatVb,
    dustThresholdSats: MARKET_DUST_THRESHOLD_SATS,
    includePsbt: true,
  });
  const note =
    prepared.rows.length === 0
      ? null
      : await deriveClaimNote({
          txid: transactions.revealTxid,
          sequence: 0,
          row: {
            valueAtomic: prepared.valueAtomic,
            credits: prepared.credits,
            oneTimeOwnerPk: prepared.recipientPk,
          },
          config: prepared.config,
        });
  return {
    operation: "CLAIM",
    payloadHex: bytesHex(payloadBytes),
    carrierLeafScriptHex: bytesHex(carrier.leaves[0].script),
    payload: decoded,
    claimPayloadHash,
    estimatedPayloadBytes: payloadBytes.length,
    txid: transactions.revealTxid,
    commitment: note?.commitment ?? "0",
    valueAtomic: prepared.valueAtomic,
    credits: prepared.credits,
    commitPsbt: transactions.commitPsbt,
    revealPsbt: transactions.revealPsbt,
    psbts: [transactions.commitPsbt, transactions.revealPsbt],
    signingPlan: draftSigningPlan(
      { psbts: [transactions.commitPsbt, transactions.revealPsbt] },
      walletNetworkSetting(),
    ),
    estimatedVsize: transactions.revealVsize,
    feeSats: transactions.revealFeeSats,
    commitFeeSats: transactions.commitFeeSats,
  };
}

// Header rule version from statusView.ruleVersion (payload-rule-guard.mjs).
export async function buildReferrerRegistration(args) {
  return withStatusRuleVersion(args?.statusView, "CLAIM", () => buildReferrerRegistrationUnchecked(args), {
    openInPhaseOne: true,
  });
}

async function buildReferrerRegistrationUnchecked(args) {
  if (!args.referrerPayoutScriptHex) throw new TypeError("referrerPayoutScriptHex is required");
  if (!args.registrationOwnerId) throw new TypeError("registrationOwnerId is required");
  return buildClaim({
    ...args,
    recordIds: [],
    recipient: undefined,
    registrationOwnerId: String(args.registrationOwnerId),
  });
}

// Most referrer registrations built as one chain: each commit spends the previous commit's change, so the deepest
// unconfirmed reveal has this many commits plus itself as ancestors, well under Bitcoin Core's limit of 25.
export const MAX_REFERRER_REGISTRATIONS_PER_BATCH = 8;

function referrerRegistrationIntents({ registrationOwnerIds, confirmedPayoutSeqs, ...intent }) {
  if (
    !Array.isArray(registrationOwnerIds) ||
    registrationOwnerIds.length < 1 ||
    registrationOwnerIds.length > MAX_REFERRER_REGISTRATIONS_PER_BATCH
  ) {
    throw Object.assign(
      new RangeError(`registrationOwnerIds must list 1 to ${MAX_REFERRER_REGISTRATIONS_PER_BATCH} owners`),
      { code: "REFERRER_REGISTRATION_BATCH_SIZE" },
    );
  }
  const ownerIds = registrationOwnerIds.map(String);
  if (ownerIds.some((ownerId) => ownerId.length === 0) || new Set(ownerIds).size !== ownerIds.length) {
    throw new TypeError("registrationOwnerIds must be distinct, non-empty owner IDs");
  }
  if (!confirmedPayoutSeqs || typeof confirmedPayoutSeqs !== "object") {
    throw new TypeError("confirmedPayoutSeqs must map each owner ID to its confirmed payoutSeq");
  }
  return ownerIds.map((ownerId) => ({
    ...intent,
    recordIds: [],
    recipient: undefined,
    registrationOwnerId: ownerId,
    confirmedPayoutSeq: confirmedPayoutSeqs[ownerId],
  }));
}

/**
 * Prepares one zero-record registration CLAIM per owner, all paying to referrerPayoutScriptHex, and returns each
 * owner's claimPayloadHash for its claim_owner proof. Every owner's checks (payout role, grace period, payoutSeq) run
 * here; the hash does not depend on which UTXO funds the CLAIM, so it stays valid when buildReferrerRegistrations
 * chains the funding.
 */
export async function prepareReferrerRegistrations(args) {
  const prepared = [];
  for (const intent of referrerRegistrationIntents(args)) {
    prepared.push({ ownerId: intent.registrationOwnerId, ...(await prepareClaim(intent)) });
  }
  // Each registration's commit takes the carrier and its fee from the chain; the last commit's change must not be dust.
  const requiredSats =
    prepared.reduce((sum, row) => sum + MARKET_CARRIER_COMMIT_SATS + BigInt(String(row.estimatedCommitFeeSats)), 0n) +
    MARKET_DUST_THRESHOLD_SATS;
  const fundingSats = BigInt(
    normalizeFundingUtxo(args.carrierFundingUtxo, "carrierFundingUtxo").witnessUtxo.amountSats,
  );
  if (fundingSats < requiredSats) {
    throw Object.assign(
      new RangeError(`referrer registrations need ${requiredSats} sats of funding, have ${fundingSats}`),
      { code: "INSUFFICIENT_REGISTRATION_FUNDS" },
    );
  }
  return prepared;
}

/**
 * Builds the registrations as one chain the wallet signs in one step: the first commit spends carrierFundingUtxo and
 * each later commit spends the previous commit's change (output 1). proofResults holds one { ownerId, proof } per
 * owner. Every owner is checked before any registration is built, and a failure builds none of them. The funding
 * script must be SegWit so each commit's txid is fixed before signing.
 */
export async function buildReferrerRegistrations({ proofResults, ...args }) {
  const intents = referrerRegistrationIntents(args);
  if (!Array.isArray(proofResults)) throw new TypeError("proofResults must list one proof per owner");
  const funding = normalizeFundingUtxo(args.carrierFundingUtxo, "carrierFundingUtxo");
  if (!isSegwitScript(funding.witnessUtxo.scriptHex)) {
    throw Object.assign(new TypeError("referrer registration funding must be SegWit to chain its commits"), {
      code: "NON_SEGWIT_FUNDING_INPUT",
    });
  }
  const proofs = intents.map((intent) => {
    const proof = proofResults.find((row) => String(row?.ownerId) === intent.registrationOwnerId);
    if (!proof) throw new TypeError(`proofResults has no proof for owner ${intent.registrationOwnerId}`);
    return proof;
  });
  await prepareReferrerRegistrations(args);
  const drafts = [];
  let carrierFundingUtxo = args.carrierFundingUtxo;
  for (const [index, intent] of intents.entries()) {
    const draft = await buildReferrerRegistration({ ...intent, carrierFundingUtxo, proofResults: [proofs[index]] });
    drafts.push(draft);
    const commitTx = Transaction.fromPSBT(
      Uint8Array.from(globalThis.atob(draft.commitPsbt), (char) => char.charCodeAt(0)),
    );
    const change = commitTx.getOutput(1);
    // The change pays the funding script, so it keeps the funding input's signer metadata (e.g. tapInternalKey).
    carrierFundingUtxo = {
      txid: commitTx.id,
      index: 1,
      scriptHex: bytesHex(change.script),
      amountSats: change.amount.toString(),
      ...changeSignerFields(funding),
    };
  }
  const psbts = drafts.flatMap((draft) => draft.psbts);
  return {
    operation: "REFERRER_REGISTRATIONS",
    drafts,
    psbts,
    signingPlan: draftSigningPlan({ psbts }, walletNetworkSetting()),
  };
}

/** Assemble a LIST reveal transaction from lot intent and a locally generated proof.
 * Note secrets remain in the browser prover; only the proof and public ciphertexts enter. */

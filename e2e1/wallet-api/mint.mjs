import {
  BN254_SCALAR_MODULUS,
  MARKET_CARRIER_COMMIT_SATS,
  MAX_MINT_KEY_INDEX,
  MINT_KEY_SCAN_GAP_LIMIT,
  getMintStartHeight,
  assertSupportedNetwork,
  MINT_REFERRAL_MODES,
  mintEconomicsFor,
  mintReferralSats,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { resolveBtcMintReferral } from "../../packages/zsat-core/src/rules/mint-referral-btc.mjs";
export { MAX_MINT_KEY_INDEX, MINT_KEY_SCAN_GAP_LIMIT } from "../../packages/zsat-core/src/params/consensus.mjs";
import { decodeReferralCode } from "../../packages/zsat-core/src/encoding/address.mjs";
import { isMintClosedAfterHeight } from "../../packages/zsat-core/src/rules/mint-height.mjs";
import { assertMintStarted } from "../../packages/zsat-core/src/rules/mint-claim.mjs";
import { SigHash, Transaction, p2tr } from "@scure/btc-signer";
import { getPoseidon, txidHalves } from "../../packages/zsat-core/src/rules/note-primitives.mjs";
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
import { createMintPayloadV4Browser, createMintPayloadV5Browser } from "../src/mint-payload-browser.mjs";
import { getMintAtomicStageQuote } from "../src/mint-pricing.mjs";
import { ATOMIC_PER_SHARE } from "../../packages/zsat-core/src/params/consensus.mjs";
import {
  decodeGroth16Proof,
  encodeGroth16Proof,
  validateGroth16PublicInputs,
  verifyGroth16,
} from "../src/groth16-proof-binary.mjs";

import {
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
  checkedProtocol,
  statusViewHeight,
  requirePostMintStartCommit,
  referralBindingKeyFromScriptHex,
  statusViewReferrer,
} from "./shared.mjs";
import { buildAnchorPresignPsbt } from "./psbt.mjs";
import { mintReferralFacts } from "../src/wallet-preview-browser.mjs";
import { buildPlannedPsbt, commitChangeInput, fundingShortfallSats, planFunding } from "./funding.mjs";
import { deriveMintOneTimeKeyFromSeed } from "../src/market-settlement-browser.mjs";
import { draftSigningPlan } from "../src/describe-psbt-browser.mjs";
import { walletNetworkSetting } from "./wallet-network.mjs";
import { withAgreement, withStatusRuleVersion } from "./payload-rule-guard.mjs";

// MINT key indexes are sequential so recovery can scan them; this session's used indexes guard against reuse.
// usedMintKeyIndexes: indexes handed to signing (markMintKeyIndexSigning) or seen on chain (scanMintKeys); never
// reused in this session. draftMintKeyIndexes: index -> release token of a complete draft not yet handed to signing;
// the index stays taken until the draft is released (releaseUnsignedMintKeyIndex) or marked as handed to signing.
const usedMintKeyIndexes = new Set();
const draftMintKeyIndexes = new Map();
const mintKeyIndexError = (code, message) => Object.assign(new Error(message), { code });
function newMintKeyToken() {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
function assertMintKeyIndexFree(mintKeyIndex) {
  // Review 26 low-3: the code lets a caller tell this case apart without matching the text; the text is unchanged
  // because the website matched it before the code existed.
  if (usedMintKeyIndexes.has(mintKeyIndex)) {
    throw mintKeyIndexError("MINT_KEY_INDEX_USED", `mintKeyIndex ${mintKeyIndex} was already used`);
  }
  if (draftMintKeyIndexes.has(mintKeyIndex)) {
    throw mintKeyIndexError(
      "MINT_KEY_INDEX_DRAFTED",
      `mintKeyIndex ${mintKeyIndex} is held by an unsigned draft; release it (releaseUnsignedMintKeyIndex) first`,
    );
  }
}
function heldDraftMintKeyIndex({ mintKeyIndex, mintKeyToken } = {}, action) {
  if (usedMintKeyIndexes.has(mintKeyIndex)) {
    throw mintKeyIndexError(
      "MINT_KEY_INDEX_ALREADY_SIGNING",
      `mintKeyIndex ${mintKeyIndex} was handed to signing or seen on chain; it cannot be ${action}`,
    );
  }
  const token = draftMintKeyIndexes.get(mintKeyIndex);
  if (token === undefined || typeof mintKeyToken !== "string" || mintKeyToken !== token) {
    throw mintKeyIndexError(
      "MINT_KEY_INDEX_NOT_HELD",
      `mintKeyIndex ${mintKeyIndex} is not held by this draft (unknown index, released, or another draft's token)`,
    );
  }
}

/**
 * Gives back the key index of a MINT draft that was never handed to signing (the user stopped to confirm a referral
 * or new terms, or cancelled), so the rebuild can use the same index. Pass the draft itself, or
 * { mintKeyIndex, mintKeyToken } from it. Refused (MINT_KEY_INDEX_ALREADY_SIGNING) once the index was marked with
 * markMintKeyIndexSigning or seen on chain, and (MINT_KEY_INDEX_NOT_HELD) for an index this module never drafted, an
 * index already released, or a token from another draft.
 */
export function releaseUnsignedMintKeyIndex(draft) {
  heldDraftMintKeyIndex(draft, "released");
  draftMintKeyIndexes.delete(draft.mintKeyIndex);
}

/**
 * Marks a MINT draft's key index as handed to signing: call it right before the draft's PSBTs go to the signer.
 * From then on the index is never released or reused in this session, whether or not signing succeeds.
 */
export function markMintKeyIndexSigning(draft) {
  heldDraftMintKeyIndex(draft, "marked again");
  draftMintKeyIndexes.delete(draft.mintKeyIndex);
  usedMintKeyIndexes.add(draft.mintKeyIndex);
}
function decodeReferrerAddress(address, network) {
  const decoded = decodeReferralCode(address, network);
  return { ownerPk: decoded.ownerPk, viewPk: hexBytes(decoded.viewPkHex) };
}

// Review 23 M-1: the referrer output pays the script a status view names, so one lying node could take the
// referrer's 10%. A "btc-10pct" MINT is built only from referral facts the nodes asked agree on
// (readAgreedMintReferral); when they cannot be confirmed the builder refuses with a code the interface can retry on,
// never drops the referral silently.
function assertMintReferralConfirmed(statusView, confirmed, factsOptions) {
  if (!confirmed || typeof confirmed.facts !== "string") {
    throw Object.assign(new Error("confirm the MINT referral with readAgreedMintReferral first"), {
      code: "MINT_REFERRAL_UNCONFIRMED",
    });
  }
  if (confirmed.tradeable !== true) {
    throw Object.assign(new Error("too few nodes confirmed the MINT referral; retry"), {
      code: "MINT_REFERRAL_UNCONFIRMED",
    });
  }
  if (mintReferralFacts(statusView, factsOptions) !== confirmed.facts) {
    throw Object.assign(
      new Error("the status view's referrer entries or binding differ from what the nodes agree on; refresh and retry"),
      { code: "MINT_REFERRAL_MISMATCH" },
    );
  }
}

// The user's choice to mint without a referral (buildMint's withoutReferral). It may not be combined with anything that
// names a referrer, so it never drops one silently.
function assertWithoutReferral({ withoutReferral, referrerAddress, economics }) {
  const refuse = (code, message) => {
    throw Object.assign(new TypeError(message), { code });
  };
  if (typeof withoutReferral !== "boolean") {
    refuse("MINT_WITHOUT_REFERRAL_INVALID", "withoutReferral must be a boolean");
  }
  if (!withoutReferral) return;
  if (economics.mode !== MINT_REFERRAL_MODES.BTC_10PCT) {
    refuse("MINT_WITHOUT_REFERRAL_UNSUPPORTED", `withoutReferral is not available under ${economics.mode}`);
  }
  if (referrerAddress !== null) {
    refuse("MINT_WITHOUT_REFERRAL_CONFLICT", "withoutReferral cannot be combined with a referrerAddress");
  }
}

// Header rule version from statusView.ruleVersion; refused on an agreement that is not tradeable
// (payload-rule-guard.mjs).
export async function buildMint(args) {
  // Review 25 L-8: a draft that fails the check after the build (payload rule version) never reaches the caller with
  // its token, so its index is released here instead of staying held.
  let draft = null;
  try {
    return await withStatusRuleVersion(withAgreement(args), "MINT", async () => {
      draft = await buildMintUnchecked(args);
      return draft;
    });
  } catch (error) {
    if (draft) releaseFailedMintDraft(draft);
    throw error;
  }
}

// Review 26 low-2: gives back the index of a draft whose build failed after it was registered. The build's own error
// is what the caller must see, so a refused release (the index was seen on chain by a scan in the meantime, which
// already took it out of the drafts) is not thrown over it. Exported for its test only; not part of the wallet API.
export function releaseFailedMintDraft(draft) {
  try {
    releaseUnsignedMintKeyIndex(draft);
  } catch {
    // The index is no longer held by this draft (used or released); nothing is left to give back.
  }
}

async function buildMintUnchecked(options) {
  // Referrer secrets were replaced by referrerAddress; reject them rather than silently minting without a referral.
  if (Object.hasOwn(options ?? {}, "referrerSpendSecret") || Object.hasOwn(options ?? {}, "referrerViewSecret")) {
    throw new TypeError("buildMint takes referrerAddress; referrer secrets are no longer accepted");
  }
  return buildMintFromAddress(options);
}

async function buildMintFromAddress({
  requestedShares,
  fundingUtxos,
  carrierFundingUtxo,
  carrierSigningPubKeyHex,
  feeRateSatVb,
  statusView,
  walletSeedHex,
  mintKeyIndex,
  referrerAddress = null,
  useNextStageBuffer = false,
  // "btc-10pct": readAgreedMintReferral's result for this payer and referral code (review 23 M-1).
  confirmedMintReferral = null,
  // "btc-10pct": true pays the treasury the whole P and no referrer, also when the payer is bound to one. The status
  // view's referrers and bindings are then not read and need no confirmation: they cannot change this MINT, whose
  // treasury output alone makes it valid and allocated for P (rules v4 section 5.4).
  withoutReferral = false,
}) {
  const config = statusView?.config;
  if (!config?.mint || !config?.protocol)
    throw new TypeError("statusView.config mint/protocol parameters are required");
  assertSupportedNetwork(config.protocol.network);
  const currentHeight = statusViewHeight(statusView, "check the mint close height");
  const nextMintHeight = currentHeight + 1;
  const mintStartHeight = getMintStartHeight(config.protocol.network);
  assertMintStarted(nextMintHeight, mintStartHeight);
  const closeHeight = statusView.mint?.closeHeight;
  if (isMintClosedAfterHeight(currentHeight + 1, closeHeight)) {
    throw new RangeError("MINT is not available after the mint close height");
  }
  // "btc-10pct" (mainnet; regtest by configuration): the referrer is paid r sats by an output of this MINT and the
  // payload (body v5) names only its key. The original rule pays a referrer note encrypted to its view key.
  const economics = mintEconomicsFor(config);
  const btcReferral = economics.mode === MINT_REFERRAL_MODES.BTC_10PCT;
  assertWithoutReferral({ withoutReferral, referrerAddress, economics });
  // Nodes report the mode they replay with (status view mint.referralMode). Under "btc-10pct" it is required: a view
  // from a node on the original rule would price shares and the referral wrongly. A view without the field is only
  // accepted under the original rule (nodes before review 23 M-2 did not report it).
  const viewMode = statusView?.mint?.referralMode;
  if ((btcReferral || (viewMode !== undefined && viewMode !== null)) && viewMode !== economics.mode) {
    throw Object.assign(
      new Error(`statusView mint referral mode ${viewMode ?? "(none)"} differs from this network's ${economics.mode}`),
      { code: "MINT_REFERRAL_MODE_MISMATCH" },
    );
  }
  // The referrer is paid from its public ZSAT address; the payer never handles the referrer's secrets.
  const referrer =
    referrerAddress === null
      ? null
      : btcReferral
        ? { ownerPk: decodeReferralCode(referrerAddress, config.protocol.network).ownerPk }
        : decodeReferrerAddress(referrerAddress, config.protocol.network);
  if (!Array.isArray(fundingUtxos)) throw new TypeError("MINT fundingUtxos must be an array");
  if (!carrierFundingUtxo) throw new TypeError("MINT requires a separate carrier funding UTXO");
  requirePostMintStartCommit(statusView, "MINT_carrier");
  // W3/R4: MINT keys come from the wallet seed at a sequential index, so a seed scan (scanMintKeys) finds them again.
  if (!Number.isSafeInteger(mintKeyIndex) || mintKeyIndex < 0 || mintKeyIndex > MAX_MINT_KEY_INDEX) {
    throw new RangeError(`mintKeyIndex must be an integer from 0 to ${MAX_MINT_KEY_INDEX}`);
  }
  assertMintKeyIndexFree(mintKeyIndex);
  const { buyerSpendSecret, buyerPk } = await deriveMintOneTimeKeyFromSeed({
    seedHex: walletSeedHex,
    keyIndex: mintKeyIndex,
  });
  if (!Number.isSafeInteger(feeRateSatVb) || feeRateSatVb <= 0)
    throw new RangeError("feeRateSatVb must be a positive integer");
  const availableFunding = fundingUtxos.map((item, i) => normalizeFundingUtxo(item, `fundingUtxos[${i}]`));
  const carrierFunding = normalizeFundingUtxo(carrierFundingUtxo, "carrierFundingUtxo");
  const outpoints = [...availableFunding, carrierFunding].map((item) => `${item.txid.toLowerCase()}:${item.index}`);
  if (new Set(outpoints).size !== outpoints.length) throw new Error("MINT payment and carrier UTXOs must be distinct");
  const protocol = checkedProtocol(statusView);
  const p2a = {
    sats: Number(config.mint.p2a_marker_sats),
    scriptHex: protocol.destinations.p2aScriptHex,
  };
  // A share is 10,000 ZSAT under "btc-10pct", 9,000 under the original rule (mintEconomicsFor).
  const atomicPerShare = btcReferral ? economics.atomicPerShare : ATOMIC_PER_SHARE;
  const pricingConfig = btcReferral ? { ...config.mint, zsat_atomic_per_share: atomicPerShare } : config.mint;
  const mintPosition = statusView?.mint?.mintSoldAtomic;
  const legacyShares = statusView?.mint?.mintedShares ?? statusView?.mint?.soldShares ?? 0;
  const mintSoldAtomic = mintPosition === undefined ? BigInt(legacyShares) * atomicPerShare : BigInt(mintPosition);
  // bigint-division: mintedShares is only a floored display and payload compatibility value.
  const mintedShares = Number(mintSoldAtomic / atomicPerShare);
  const requestedMintAtomic = BigInt(requestedShares) * atomicPerShare;
  const stageQuote = config.mint.stage_unit_prices
    ? getMintAtomicStageQuote(requestedMintAtomic, mintSoldAtomic, pricingConfig)
    : null;
  const treasurySats = stageQuote?.currentPaymentSats ?? BigInt(requestedShares) * BigInt(config.mint.sats_per_share);
  const bufferedSats = stageQuote?.nextStagePaymentSats ?? treasurySats;
  const selectedTreasurySats = useNextStageBuffer ? bufferedSats : treasurySats;
  // "btc-10pct": P is the whole declared payment, buffer included. The treasury receives P - r and the referrer r,
  // both from this same P; without a payable referrer (or when r is below the dust minimum) the treasury takes P.
  const paymentSats = selectedTreasurySats;
  let mintReferral = null;
  let referrerOutput = null;
  let referralAcceptedScripts = new Set();
  if (withoutReferral) {
    mintReferral = {
      mode: economics.mode,
      paymentSats: paymentSats.toString(),
      referralSats: mintReferralSats(paymentSats).referralSats.toString(),
      referralPaidSats: "0",
      referrerPk: "0",
      referrerPayoutScriptHex: null,
      requestedReferrerPk: null,
      boundReferrerPk: null,
      ignoredReason: null,
      withoutReferral: true,
    };
  } else if (btcReferral) {
    const payerScriptHex = carrierFunding.witnessUtxo.scriptHex.toLowerCase();
    assertMintReferralConfirmed(statusView, confirmedMintReferral, {
      payerScriptHex,
      referrerPk: referrer?.ownerPk ?? null,
    });
    const payerBindingKey = referralBindingKeyFromScriptHex(payerScriptHex);
    const bindings = statusView.referralBindings;
    const bound = bindings instanceof Map ? bindings.get(payerBindingKey) : bindings?.[payerBindingKey];
    const resolution = resolveBtcMintReferral({
      referrerFor: (ownerPk) => statusViewReferrer(statusView, ownerPk),
      boundReferrerPk: bound ?? null,
      payloadReferrerPk: referrer?.ownerPk ?? null,
      buyerPk,
      payerBindingKey,
      payerScriptHex,
      height: nextMintHeight,
      network: config.protocol.network,
    });
    const { referralSats, effectiveReferralSats } = mintReferralSats(paymentSats);
    const paid = resolution.referral !== null && effectiveReferralSats > 0n;
    if (paid) {
      referrerOutput = { sats: Number(referralSats), scriptHex: resolution.referral.acceptedScripts[0] };
      referralAcceptedScripts = new Set(resolution.referral.acceptedScripts.map((script) => script.toLowerCase()));
    }
    mintReferral = {
      mode: economics.mode,
      paymentSats: paymentSats.toString(),
      referralSats: referralSats.toString(),
      referralPaidSats: paid ? referralSats.toString() : "0",
      referrerPk: paid ? resolution.referral.ownerPk : "0",
      referrerPayoutScriptHex: paid ? referrerOutput.scriptHex : null,
      requestedReferrerPk: referrer?.ownerPk ?? null,
      boundReferrerPk: bound ?? null,
      ignoredReason: paid ? null : (resolution.ignoredReason ?? (resolution.referral ? "BELOW_DUST" : null)),
    };
  }
  const treasury = {
    sats: Number(referrerOutput ? paymentSats - BigInt(referrerOutput.sats) : selectedTreasurySats),
    scriptHex: protocol.require("treasuryScriptHex"),
  };
  const voucher = {
    sats: Number(BigInt(config.mint.voucher_count_per_mint) * BigInt(config.mint.voucher_price_sats)),
    scriptHex: protocol.require("voucherPayoutScriptHex"),
  };
  if (
    !Number.isSafeInteger(treasury.sats) ||
    !Number.isSafeInteger(voucher.sats) ||
    (referrerOutput && !Number.isSafeInteger(referrerOutput.sats))
  )
    throw new RangeError("MINT direct payment is outside safe satoshi range");
  const carrierValue = MARKET_CARRIER_COMMIT_SATS;
  // A change output to one of the referrer's accepted scripts would be a second output paying the referrer, which
  // consensus reads as PAYOUT_OUTPUT_MISMATCH (review 23 low): change goes to a funding script that is not one of them.
  const changeScriptHex = [availableFunding[0]?.witnessUtxo.scriptHex, carrierFunding.witnessUtxo.scriptHex].find(
    (script) => script !== undefined && !referralAcceptedScripts.has(script.toLowerCase()),
  );
  if (changeScriptHex === undefined) {
    throw Object.assign(
      new Error("the MINT change would pay the referrer's payout script; fund from another address"),
      {
        code: "MINT_CHANGE_IS_REFERRER_SCRIPT",
      },
    );
  }
  const baseOutputs = referrerOutput ? [p2a, treasury, voucher, referrerOutput] : [p2a, treasury, voucher];
  let outputs = baseOutputs;
  let funding = availableFunding;
  let mint;
  let carrier;
  let carrierInput;
  let revealPlan;
  let commit;
  let commitTx;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    mint = btcReferral
      ? await createMintPayloadV5Browser({
          requestedShares,
          outputs,
          config,
          paymentSats,
          referrerPk: mintReferral.referrerPk,
          buyerSpendSecret,
        })
      : await createMintPayloadV4Browser({
          requestedShares,
          mintedShares,
          outputs,
          config,
          buyerSpendSecret,
          referrer,
        });
    carrier = payloadCarrier(mint.payloadHex, carrierSigningPubKeyHex);
    commit = planFunding({
      fundingUtxos: [carrierFunding],
      outputs: [{ scriptHex: bytesHex(carrier.script), amountSats: carrierValue.toString() }],
      changeScriptHex: carrierFunding.witnessUtxo.scriptHex,
      feeRateSatVb,
      network: config.protocol.network,
    });
    commitTx = Transaction.fromPSBT(Uint8Array.from(globalThis.atob(commit.psbt), (c) => c.charCodeAt(0)));
    const commitChange = commitChangeInput(commit, commitTx, "MINT commit");
    carrierInput = {
      txid: "00".repeat(32),
      index: 0,
      witnessUtxo: { scriptHex: bytesHex(carrier.script), amountSats: carrierValue.toString() },
      tapInternalKey: carrier.tapInternalKey,
      tapMerkleRoot: carrier.tapMerkleRoot,
      tapLeafScript: carrier.tapLeafScript,
      estimatedWitnessBytes: carrier.leaves[0].script.length + carrier.leaves[0].controlBlock.length + 75,
    };
    const revealOptions = {
      requiredInputs: [carrierInput],
      outputs: baseOutputs.map((row) => ({ scriptHex: row.scriptHex, amountSats: String(row.sats) })),
      changeScriptHex,
      feeRateSatVb,
      network: config.protocol.network,
    };
    try {
      if (availableFunding.length === 0) {
        throw Object.assign(new RangeError("no separate payment UTXOs are available"), {
          code: "INSUFFICIENT_FUNDS",
          shortfallSats: fundingShortfallSats({
            inputs: revealOptions.requiredInputs,
            outputs: revealOptions.outputs,
            changeScriptHex: revealOptions.changeScriptHex,
            feeRateSatVb,
          }),
        });
      }
      revealPlan = planFunding({ ...revealOptions, fundingUtxos: availableFunding });
    } catch (error) {
      if (error.code !== "INSUFFICIENT_FUNDS" || !commitChange) throw error;
      revealPlan = planFunding({ ...revealOptions, fundingUtxos: [...availableFunding, commitChange] });
    }
    funding = revealPlan.inputs.slice(1);
    const plannedOutputs = revealPlan.outputs.map((row) => {
      const sats = Number(row.amountSats);
      if (!Number.isSafeInteger(sats)) throw new RangeError("MINT output is outside the safe satoshi range");
      return { sats, scriptHex: row.scriptHex };
    });
    if (JSON.stringify(plannedOutputs) === JSON.stringify(outputs)) break;
    outputs = plannedOutputs;
    if (attempt === 2) throw new Error("MINT funding plan did not converge within three payload-size iterations");
  }
  const decodedPayload = decodeZsatPayloadBrowser(hexBytes(mint.payloadHex));
  const commitCarrierInput = {
    txid: "00".repeat(32),
    index: 0,
    witnessUtxo: {
      scriptHex: bytesHex(carrier.script),
      amountSats: carrierValue.toString(),
    },
    tapInternalKey: carrier.tapInternalKey,
    tapMerkleRoot: carrier.tapMerkleRoot,
    tapLeafScript: carrier.tapLeafScript,
    estimatedWitnessBytes: carrierInput.estimatedWitnessBytes,
  };
  commitCarrierInput.txid = commitTx.id;
  const reveal = buildPlannedPsbt({
    inputs: [...funding, commitCarrierInput],
    outputs: outputs.map((row) => ({
      scriptHex: row.scriptHex,
      amountSats: String(row.sats),
    })),
    feeRateSatVb,
    network: config.protocol.network,
  });
  const roundTrip = decodeZsatPayloadBrowser(hexBytes(mint.payloadHex));
  if (
    roundTrip.requestedShares !== requestedShares ||
    roundTrip.hbody !== mint.hbody ||
    reveal.feeSats !== revealPlan.feeSats ||
    (btcReferral &&
      (roundTrip.encodingVersion !== 5 ||
        roundTrip.paymentSats !== paymentSats.toString() ||
        String(roundTrip.referral?.referrerPk ?? "0") !== mintReferral.referrerPk))
  ) {
    throw new Error("MINT payload/fee decoder round-trip did not match intent");
  }
  // Recorded only once the draft is complete, so a failed attempt (for example short funding) can retry the index.
  // Held by this draft until it is released or handed to signing (releaseUnsignedMintKeyIndex,
  // markMintKeyIndexSigning), which need its mintKeyToken.
  // Review 25 L-1: checked again with no await before the registration, so of two builds of one index running at the
  // same time only one returns a draft.
  assertMintKeyIndexFree(mintKeyIndex);
  const mintKeyToken = newMintKeyToken();
  draftMintKeyIndexes.set(mintKeyIndex, mintKeyToken);
  return {
    ...reveal,
    operation: "MINT",
    mintKeyIndex,
    mintKeyToken,
    psbts: [commit.psbt, reveal.psbt],
    signingPlan: draftSigningPlan({ psbts: [commit.psbt, reveal.psbt] }, walletNetworkSetting()),
    commitPsbt: commit.psbt,
    revealPsbt: reveal.psbt,
    payloadHex: mint.payloadHex,
    payload: mint,
    decodedPayload: roundTrip,
    outputs,
    paymentChoices: {
      exactTreasurySats: treasurySats.toString(),
      nextStageBufferedTreasurySats: bufferedSats.toString(),
      selectedTreasurySats: selectedTreasurySats.toString(),
    },
    // "btc-10pct" only: P, r, and whether and why the referrer is (not) paid; null under the original rule.
    mintReferral,
    estimatedVsize: reveal.estimatedVsize,
    networkFeeSats: (BigInt(reveal.feeSats) + BigInt(commit.feeSats)).toString(),
    commitFeeSats: commit.feeSats,
  };
}

/**
 * Recovers the MINT keys a seed has used: derives indexes 0, 1, 2, … and stops after MINT_KEY_SCAN_GAP_LIMIT
 * consecutive indexes whose ownerPk never appears in a MINT. isMintOwnerPk(ownerPk) answers from the wallet's own
 * chain scan (MINT payloads carry buyerPk).
 */
export async function scanMintKeys({ walletSeedHex, isMintOwnerPk, gapLimit = MINT_KEY_SCAN_GAP_LIMIT }) {
  if (typeof isMintOwnerPk !== "function") throw new TypeError("isMintOwnerPk must be a function");
  const found = [];
  let unusedInARow = 0;
  for (let mintKeyIndex = 0; unusedInARow < gapLimit && mintKeyIndex <= MAX_MINT_KEY_INDEX; mintKeyIndex++) {
    const key = await deriveMintOneTimeKeyFromSeed({ seedHex: walletSeedHex, keyIndex: mintKeyIndex });
    if (await isMintOwnerPk(key.buyerPk)) {
      found.push({ mintKeyIndex, ...key });
      usedMintKeyIndexes.add(mintKeyIndex);
      draftMintKeyIndexes.delete(mintKeyIndex);
      unusedInARow = 0;
    } else {
      unusedInARow += 1;
    }
  }
  return { keys: found, nextMintKeyIndex: found.length === 0 ? 0 : found.at(-1).mintKeyIndex + 1 };
}

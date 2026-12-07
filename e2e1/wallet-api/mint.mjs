import {
  BN254_SCALAR_MODULUS,
  MARKET_CARRIER_COMMIT_SATS,
  MAX_MINT_KEY_INDEX,
  MINT_KEY_SCAN_GAP_LIMIT,
  getMintStartHeight,
  assertSupportedNetwork,
} from "../../packages/zsat-core/src/params/consensus.mjs";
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
import { createMintPayloadV4Browser } from "../src/mint-payload-browser.mjs";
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
} from "./shared.mjs";
import { buildAnchorPresignPsbt } from "./psbt.mjs";
import { buildPlannedPsbt, commitChangeInput, fundingShortfallSats, planFunding } from "./funding.mjs";
import { deriveMintOneTimeKeyFromSeed } from "../src/market-settlement-browser.mjs";
import { draftSigningPlan } from "../src/describe-psbt-browser.mjs";
import { walletNetworkSetting } from "./wallet-network.mjs";
import { withAgreement, withStatusRuleVersion } from "./payload-rule-guard.mjs";

// MINT key indexes are sequential so recovery can scan them; this session's used indexes guard against reuse.
const usedMintKeyIndexes = new Set();
function decodeReferrerAddress(address, network) {
  const decoded = decodeReferralCode(address, network);
  return { ownerPk: decoded.ownerPk, viewPk: hexBytes(decoded.viewPkHex) };
}

// Header rule version from statusView.ruleVersion; refused on an agreement that is not tradeable
// (payload-rule-guard.mjs).
export async function buildMint(args) {
  return withStatusRuleVersion(withAgreement(args), "MINT", () => buildMintUnchecked(args));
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
  // The referrer is paid from its public ZSAT address; the payer never handles the referrer's secrets.
  const referrer = referrerAddress === null ? null : decodeReferrerAddress(referrerAddress, config.protocol.network);
  if (!Array.isArray(fundingUtxos)) throw new TypeError("MINT fundingUtxos must be an array");
  if (!carrierFundingUtxo) throw new TypeError("MINT requires a separate carrier funding UTXO");
  requirePostMintStartCommit(statusView, "MINT_carrier");
  // W3/R4: MINT keys come from the wallet seed at a sequential index, so a seed scan (scanMintKeys) finds them again.
  if (!Number.isSafeInteger(mintKeyIndex) || mintKeyIndex < 0 || mintKeyIndex > MAX_MINT_KEY_INDEX) {
    throw new RangeError(`mintKeyIndex must be an integer from 0 to ${MAX_MINT_KEY_INDEX}`);
  }
  if (usedMintKeyIndexes.has(mintKeyIndex)) throw new Error(`mintKeyIndex ${mintKeyIndex} was already used`);
  const { buyerSpendSecret } = await deriveMintOneTimeKeyFromSeed({ seedHex: walletSeedHex, keyIndex: mintKeyIndex });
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
  const mintPosition = statusView?.mint?.mintSoldAtomic;
  const legacyShares = statusView?.mint?.mintedShares ?? statusView?.mint?.soldShares ?? 0;
  const mintSoldAtomic = mintPosition === undefined ? BigInt(legacyShares) * ATOMIC_PER_SHARE : BigInt(mintPosition);
  // bigint-division: mintedShares is only a floored display and payload compatibility value.
  const mintedShares = Number(mintSoldAtomic / ATOMIC_PER_SHARE);
  const requestedMintAtomic = BigInt(requestedShares) * ATOMIC_PER_SHARE;
  const stageQuote = config.mint.stage_unit_prices
    ? getMintAtomicStageQuote(requestedMintAtomic, mintSoldAtomic, config.mint)
    : null;
  const treasurySats = stageQuote?.currentPaymentSats ?? BigInt(requestedShares) * BigInt(config.mint.sats_per_share);
  const bufferedSats = stageQuote?.nextStagePaymentSats ?? treasurySats;
  const selectedTreasurySats = useNextStageBuffer ? bufferedSats : treasurySats;
  const treasury = {
    sats: Number(selectedTreasurySats),
    scriptHex: protocol.require("treasuryScriptHex"),
  };
  const voucher = {
    sats: Number(BigInt(config.mint.voucher_count_per_mint) * BigInt(config.mint.voucher_price_sats)),
    scriptHex: protocol.require("voucherPayoutScriptHex"),
  };
  if (!Number.isSafeInteger(treasury.sats) || !Number.isSafeInteger(voucher.sats))
    throw new RangeError("MINT direct payment is outside safe satoshi range");
  const carrierValue = MARKET_CARRIER_COMMIT_SATS;
  const changeScriptHex = availableFunding[0]?.witnessUtxo.scriptHex ?? carrierFunding.witnessUtxo.scriptHex;
  const baseOutputs = [p2a, treasury, voucher];
  let outputs = baseOutputs;
  let funding = availableFunding;
  let mint;
  let carrier;
  let carrierInput;
  let revealPlan;
  let commit;
  let commitTx;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    mint = await createMintPayloadV4Browser({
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
    reveal.feeSats !== revealPlan.feeSats
  ) {
    throw new Error("MINT payload/fee decoder round-trip did not match intent");
  }
  // Recorded only once the draft is complete, so a failed attempt (for example short funding) can retry the index.
  usedMintKeyIndexes.add(mintKeyIndex);
  return {
    ...reveal,
    operation: "MINT",
    mintKeyIndex,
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
      unusedInARow = 0;
    } else {
      unusedInARow += 1;
    }
  }
  return { keys: found, nextMintKeyIndex: found.length === 0 ? 0 : found.at(-1).mintKeyIndex + 1 };
}

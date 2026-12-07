import {
  MARKET_CARRIER_COMMIT_SATS,
  MAX_VOUCHERS_PER_BUY,
  P2A_MARKER_SCRIPT_HEX,
  VOUCHER_PRICE_SATS,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { getRandomBytes } from "../src/random-bytes.mjs";
import { Transaction } from "@scure/btc-signer";
import { isMintClosedAfterHeight } from "../../packages/zsat-core/src/rules/mint-height.mjs";
import { encryptNote, deriveViewPublicKey } from "../src/exp2/note-encryption.mjs";
import { deriveViewSecretFromSeed } from "../src/market-key-derivation-browser.mjs";
import { deriveVoucherBuyOneTimeKeyFromSeed } from "../src/market-settlement-browser.mjs";
import { createVoucherBuyPayloadBrowser, bytesHex, hexBytes } from "../src/market-payload-browser.mjs";
import { checkedProtocol, normalizeFundingUtxo, payloadCarrier, statusViewHeight } from "./shared.mjs";
import { assembleProofCarrier } from "./proof-carrier.mjs";
import { commitChangeInput, fundingShortfallSats, planFunding } from "./funding.mjs";
import { allocateViewKeyIndexes } from "./view-key-index.mjs";
import { withAgreement, withStatusRuleVersion } from "./payload-rule-guard.mjs";

const MAX_VOUCHER_KEY_INDEX = 2 ** 31 - 1;
export const VOUCHER_KEY_SCAN_GAP_LIMIT = 20;

// Header rule version from statusView.ruleVersion; refused on an agreement that is not tradeable
// (payload-rule-guard.mjs).
export async function buildVoucherBuy(args) {
  return withStatusRuleVersion(withAgreement(args), "VOUCHER_BUY", () => buildVoucherBuyUnchecked(args));
}

async function buildVoucherBuyUnchecked({
  fundingUtxos,
  carrierFundingUtxo,
  carrierSigningPubKeyHex,
  feeRateSatVb,
  statusView,
  walletSeedHex,
  voucherKeyIndex,
  usedVoucherKeyIndexes,
  viewKeyIndex,
  usedViewKeyIndexes,
  count = 5,
  payout = "cold",
}) {
  validateBuildInputs({ statusView, count, feeRateSatVb, fundingUtxos, carrierFundingUtxo, payout });
  const selectedVoucherKeyIndex = selectVoucherKeyIndex(voucherKeyIndex, usedVoucherKeyIndexes);
  const allocatedViewKeyIndex = allocateViewKeyIndexes(["voucher"], {
    requested: viewKeyIndex === undefined ? {} : { voucher: viewKeyIndex },
    usedViewKeyIndexes,
  }).voucher;
  const config = statusView.config;
  const protocol = checkedProtocol(statusView);
  const payoutScriptHex = protocol.require(payout === "cold" ? "voucherPayoutScriptHex" : "voucherHotPayoutScriptHex");
  const payoutSats = BigInt(count) * VOUCHER_PRICE_SATS;
  const funding = fundingUtxos.map((row, index) => normalizeFundingUtxo(row, `fundingUtxos[${index}]`));
  const carrierFunding = normalizeFundingUtxo(carrierFundingUtxo, "carrierFundingUtxo");
  ensureDistinctOutpoints([...funding, carrierFunding]);
  const key = await deriveVoucherBuyOneTimeKeyFromSeed({ seedHex: walletSeedHex, keyIndex: selectedVoucherKeyIndex });
  const viewSecret = hexBytes(deriveViewSecretFromSeed({ seedHex: walletSeedHex, keyIndex: allocatedViewKeyIndex }));
  const buyerViewPk = deriveViewPublicKey(viewSecret);
  const ephemeralSecret = getRandomBytes(32);
  const memoHash = getRandomBytes(32);
  const buyerCiphertext = encryptNote(
    buyerViewPk,
    // rho is 0 here: the note's rho is derived from the VOUCHER_BUY txid, which is unknown until it is signed.
    { assetId: config.protocol.asset_id, value: "0", credits: String(count), rho: "0", s: "0", memoHash },
    { ephemeralSecret, nonce: getRandomBytes(12) },
  );
  const fixedOutputs = [
    { sats: Number(config.mint.p2a_marker_sats), scriptHex: P2A_MARKER_SCRIPT_HEX },
    { sats: Number(payoutSats), scriptHex: payoutScriptHex },
  ];
  const changeScriptHex = funding[0]?.witnessUtxo.scriptHex ?? carrierFunding.witnessUtxo.scriptHex;
  const createPayload = (outputs) =>
    createVoucherBuyPayloadBrowser({
      count,
      paymentSats: payoutSats,
      paymentOutputIndex: 1,
      buyerPk: key.buyerPk,
      buyerViewPkHex: bytesHex(buyerViewPk),
      buyerCiphertextHex: bytesHex(buyerCiphertext),
      outputs: outputs.map((row) => ({ sats: BigInt(row.sats), scriptHex: row.scriptHex })),
    });
  const carrierValue = MARKET_CARRIER_COMMIT_SATS;
  let outputs = fixedOutputs;
  let selectedFunding = funding;
  let payload;
  let assembled;
  let carrierWitnessEstimate;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    payload = createPayload(outputs);
    const carrier = payloadCarrier(payload.payloadHex, carrierSigningPubKeyHex);
    const commit = planFunding({
      fundingUtxos: [carrierFunding],
      outputs: [{ scriptHex: bytesHex(carrier.script), amountSats: MARKET_CARRIER_COMMIT_SATS.toString() }],
      changeScriptHex: carrierFunding.witnessUtxo.scriptHex,
      feeRateSatVb,
      network: config.protocol.network,
    });
    const commitTx = Transaction.fromPSBT(Uint8Array.from(globalThis.atob(commit.psbt), (char) => char.charCodeAt(0)));
    const commitChange = commitChangeInput(commit, commitTx, "VOUCHER_BUY commit");
    const carrierInput = {
      txid: "00".repeat(32),
      index: 0,
      witnessUtxo: { scriptHex: bytesHex(carrier.script), amountSats: carrierValue.toString() },
      tapInternalKey: carrier.tapInternalKey,
      tapMerkleRoot: carrier.tapMerkleRoot,
      tapLeafScript: carrier.tapLeafScript,
      estimatedWitnessBytes: carrier.leaves[0].script.length + carrier.leaves[0].controlBlock.length + 75,
    };
    carrierWitnessEstimate = carrierInput.estimatedWitnessBytes;
    const fundingOptions = {
      requiredInputs: [carrierInput],
      outputs: fixedOutputs.map((row) => ({ scriptHex: row.scriptHex, amountSats: String(row.sats) })),
      changeScriptHex,
      feeRateSatVb,
      network: config.protocol.network,
    };
    let fundingPlan;
    try {
      if (funding.length === 0) {
        throw Object.assign(new RangeError("no separate payment UTXOs are available"), {
          code: "INSUFFICIENT_FUNDS",
          shortfallSats: fundingShortfallSats({
            inputs: fundingOptions.requiredInputs,
            outputs: fundingOptions.outputs,
            changeScriptHex: fundingOptions.changeScriptHex,
            feeRateSatVb,
          }),
        });
      }
      fundingPlan = planFunding({ ...fundingOptions, fundingUtxos: funding });
    } catch (error) {
      if (error.code !== "INSUFFICIENT_FUNDS" || !commitChange) throw error;
      fundingPlan = planFunding({ ...fundingOptions, fundingUtxos: [...funding, commitChange] });
    }
    selectedFunding = fundingPlan.inputs.slice(1);
    const plannedOutputs = fundingPlan.outputs.map((row) => {
      const sats = Number(row.amountSats);
      if (!Number.isSafeInteger(sats)) throw new RangeError("VOUCHER_BUY output exceeds the safe satoshi range");
      return { sats, scriptHex: row.scriptHex };
    });
    if (JSON.stringify(plannedOutputs) === JSON.stringify(outputs)) {
      assembled = assembleProofCarrier({
        operation: "VOUCHER_BUY",
        payloadHex: payload.payloadHex,
        outputs: outputs.map((row) => ({ ...row, amountSats: String(row.sats) })),
        fundingUtxos: selectedFunding,
        carrierFundingUtxo: carrierFunding,
        carrierSigningPubKeyHex,
        feeRateSatVb,
        statusView,
        carrierWitnessEstimate,
      });
      break;
    }
    outputs = plannedOutputs;
    if (attempt === 2) throw new Error("VOUCHER_BUY funding plan did not converge within three iterations");
  }
  if (!assembled) throw new Error("VOUCHER_BUY funding plan was not assembled");
  return {
    ...assembled,
    operation: "VOUCHER_BUY",
    voucherKeyIndex: selectedVoucherKeyIndex,
    viewKeyIndex: allocatedViewKeyIndex,
    payloadHex: payload.payloadHex,
    payload,
    outputs,
    voucherPaymentSats: payoutSats.toString(),
    buyerSpendSecret: key.buyerSpendSecret,
  };
}

export async function scanVoucherBuyKeys({ walletSeedHex, isVoucherOwnerPk, gapLimit = VOUCHER_KEY_SCAN_GAP_LIMIT }) {
  if (typeof isVoucherOwnerPk !== "function") throw new TypeError("isVoucherOwnerPk must be a function");
  if (!Number.isSafeInteger(gapLimit) || gapLimit < 1) throw new RangeError("gapLimit must be a positive integer");
  const keys = [];
  let unusedInARow = 0;
  for (let keyIndex = 0; unusedInARow < gapLimit && keyIndex <= MAX_VOUCHER_KEY_INDEX; keyIndex += 1) {
    const key = await deriveVoucherBuyOneTimeKeyFromSeed({ seedHex: walletSeedHex, keyIndex });
    if (await isVoucherOwnerPk(key.buyerPk)) {
      keys.push({ keyIndex, ...key });
      unusedInARow = 0;
    } else {
      unusedInARow += 1;
    }
  }
  return { keys, nextVoucherKeyIndex: keys.length === 0 ? 0 : keys.at(-1).keyIndex + 1 };
}

// The wallet's used voucher key indexes are required: guessing would reuse a key across purchases and link them.
// An index more than VOUCHER_KEY_SCAN_GAP_LIMIT past the highest used one would never be found by a seed scan.
function selectVoucherKeyIndex(requestedIndex, usedIndexes) {
  if (!Array.isArray(usedIndexes) || usedIndexes.some((index) => !Number.isSafeInteger(index) || index < 0)) {
    throw new TypeError("usedVoucherKeyIndexes (the wallet's used voucher key indexes) is required");
  }
  const used = new Set(usedIndexes);
  if (requestedIndex !== undefined) {
    // consensus-math-allow: compares key indexes, not amounts.
    const highestRecoverable = Math.max(-1, ...usedIndexes) + VOUCHER_KEY_SCAN_GAP_LIMIT;
    if (!Number.isSafeInteger(requestedIndex) || requestedIndex < 0 || requestedIndex > highestRecoverable) {
      throw new RangeError(`voucherKeyIndex must be at most ${highestRecoverable} so a seed scan can find it`);
    }
    if (used.has(requestedIndex)) throw new RangeError("voucherKeyIndex was already used");
    return requestedIndex;
  }
  for (let index = 0; index <= MAX_VOUCHER_KEY_INDEX; index += 1) {
    if (!used.has(index)) return index;
  }
  throw new RangeError("no unused voucher spend key index remains");
}

function validateBuildInputs({ statusView, count, feeRateSatVb, fundingUtxos, carrierFundingUtxo, payout }) {
  if (!statusView?.config?.mint || !statusView?.config?.protocol) {
    throw new TypeError("statusView.config mint/protocol is required");
  }
  if (payout !== "cold" && payout !== "hot") throw new TypeError("payout must be cold or hot");
  if (!Number.isSafeInteger(count) || count < 1 || count > MAX_VOUCHERS_PER_BUY) {
    throw new RangeError(`count must be between 1 and ${MAX_VOUCHERS_PER_BUY}`);
  }
  const closeHeight = statusView.mint?.closeHeight;
  const height = statusViewHeight(statusView, "check the mint close height");
  if (!isMintClosedAfterHeight(height, closeHeight)) {
    throw new TypeError("VOUCHER_BUY is available strictly after mint close");
  }
  if (!Number.isSafeInteger(feeRateSatVb) || feeRateSatVb < 1) throw new RangeError("feeRateSatVb must be positive");
  if (!Array.isArray(fundingUtxos)) throw new TypeError("fundingUtxos must be an array");
  if (!carrierFundingUtxo) throw new TypeError("carrierFundingUtxo is required");
}

function ensureDistinctOutpoints(inputs) {
  const outpoints = inputs.map((row) => `${row.txid.toLowerCase()}:${row.index}`);
  if (new Set(outpoints).size !== outpoints.length) throw new TypeError("voucher funding UTXOs must be distinct");
}
